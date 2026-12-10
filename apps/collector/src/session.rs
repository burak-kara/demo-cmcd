// Copyright 2026 The MOQtail Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//! One MOQT connection that delivers CMCD tracks: a player's, whose catalog names this
//! collector as the `connectionUri` of a CMCD publish track (MSF-01 §5.2.36), or the
//! relay's (`relay.rs`), which pushes the tracks players published there. Either way a
//! track arrives as a PUBLISH; the collector accepts PUBLISH under its namespace prefix,
//! reads the objects, and refuses every other request.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use moqtail::model::common::reason_phrase::ReasonPhrase;
use moqtail::model::common::tuple::{Tuple, TupleField};
use moqtail::model::common::varint::BufVarIntExt;
use moqtail::model::control::control_message::ControlMessage;
use moqtail::model::control::publish::Publish;
use moqtail::model::control::request_error::RequestError;
use moqtail::model::control::request_ok::RequestOk;
use moqtail::model::control::setup::{Setup, SetupSender};
use moqtail::model::data::datagram::Datagram;
use moqtail::model::data::padding::PADDING_DATAGRAM_TYPE;
use moqtail::model::error::{RequestErrorCode, TerminationCode};
use moqtail::model::parameter::setup_option::SetupOption;
use moqtail::model::property::track_property::has_unsupported_mandatory;
use moqtail::transport::connection::{
  TransportConnection, TransportRecvStream, TransportSendStream,
};
use moqtail::transport::control_stream_handler::ControlStreamHandler;
use moqtail::transport::data_stream_handler::RecvDataStream;
use tokio::sync::{Notify, RwLock};
use tracing::{debug, info, warn};

use crate::LogThrottle;
use crate::record::{MAX_PAYLOAD_BYTES, Origin, RecordRow, Target, parse_payload};
use crate::sink::Sink;

/// How long a data stream waits for the PUBLISH that gives its track alias a name. The
/// PUBLISH travels on another stream, so the objects may arrive first.
const ALIAS_WAIT: Duration = Duration::from_millis(500);

/// How long a track stays known after its request stream ends: a relay sends PUBLISH_DONE
/// without waiting for the data streams still in flight, so objects may arrive after it.
const TRACK_LINGER: Duration = Duration::from_secs(5);

/// How many Request IDs of a connection are remembered to detect duplicates.
const REQUEST_ID_MEMORY: usize = 1024;

/// How long a session whose control stream failed may take to close on its own before the
/// collector closes it: a peer ending its session can reset the control stream first.
const CONTROL_CLOSE_GRACE: Duration = Duration::from_secs(1);

static OVERSIZED: LogThrottle = LogThrottle::new();
static NOT_JSON: LogThrottle = LogThrottle::new();
static REJECTED: LogThrottle = LogThrottle::new();

/// How many publications one connection may have.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicationLimit {
  /// PUBLISH requests accepted over the connection's lifetime: a player publishes a few
  /// tracks, so more is abuse.
  Lifetime(usize),
  /// Publications not yet ended: a relay connection lives as long as the relay and
  /// carries every viewer's track, one after another.
  Open(usize),
}

/// What every session shares.
pub struct Collector {
  /// Only tracks under this namespace prefix are accepted.
  pub prefix: Tuple,
  /// PUBLISH requests accepted per player connection, over its lifetime.
  pub max_publications: usize,
  pub sink: Sink,
}

/// A player's CMCD track on this connection, published by the player or pushed by the relay.
#[derive(Debug)]
struct Track {
  /// The full track name, as the PUBLISH gave it.
  track_namespace: Tuple,
  track_name: TupleField,
  /// The namespace and track name as stored.
  namespace: String,
  player: String,
  target: Target,
  /// Its request stream has ended: the track lingers for late objects, but its alias is
  /// free for the next PUBLISH.
  ended: AtomicBool,
}

impl Track {
  fn new(publish: &Publish, target: Target) -> Self {
    Self {
      track_namespace: publish.track_namespace.clone(),
      track_name: publish.track_name.clone(),
      namespace: publish
        .track_namespace
        .to_utf8_path()
        .trim_start_matches('/')
        .to_string(),
      player: String::from_utf8_lossy(publish.track_name.as_bytes()).into_owned(),
      target,
      ended: AtomicBool::new(false),
    }
  }

  fn is_open(&self) -> bool {
    !self.ended.load(Ordering::Relaxed)
  }

  /// Whether `publish` names this track.
  fn is_named_by(&self, publish: &Publish) -> bool {
    self.track_namespace == publish.track_namespace && self.track_name == publish.track_name
  }
}

/// The Request IDs a peer has used on one connection (draft-ietf-moq-transport-22 §6.4.2.1):
/// a client's are even, a server's odd, and none may repeat. Requests travel on separate
/// streams and may arrive out of order, so the last [`REQUEST_ID_MEMORY`] IDs are kept, and
/// an ID older than all of them is refused like a duplicate: the peer would have had to
/// send that many newer requests before it.
#[derive(Debug)]
struct RequestIds {
  /// The low bit of every ID from this peer.
  parity: u64,
  seen: BTreeSet<u64>,
  /// The largest ID forgotten so far.
  floor: Option<u64>,
}

impl RequestIds {
  fn new(peer_is_server: bool) -> Self {
    Self {
      parity: u64::from(peer_is_server),
      seen: BTreeSet::new(),
      floor: None,
    }
  }

  /// Records `id`, or fails with INVALID_REQUEST_ID if the peer may not use it.
  fn use_id(&mut self, id: u64) -> Result<(), TerminationCode> {
    if id & 1 != self.parity || self.floor.is_some_and(|floor| id <= floor) || !self.seen.insert(id)
    {
      return Err(TerminationCode::InvalidRequestID);
    }
    if self.seen.len() > REQUEST_ID_MEMORY {
      self.floor = self.seen.pop_first();
    }
    Ok(())
  }
}

/// The Request ID of a message that begins a request stream.
fn request_id(message: &ControlMessage) -> Option<u64> {
  match message {
    ControlMessage::Publish(m) => Some(m.request_id),
    ControlMessage::Subscribe(m) => Some(m.request_id),
    ControlMessage::Fetch(m) => Some(m.request_id),
    ControlMessage::TrackStatus(m) => Some(m.request_id),
    ControlMessage::PublishNamespace(m) => Some(m.request_id),
    ControlMessage::SubscribeNamespace(m) => Some(m.request_id),
    ControlMessage::SubscribeTracks(m) => Some(m.request_id),
    _ => None,
  }
}

/// The tracks of one connection by their track alias.
struct Publications {
  /// The route of every track on this connection.
  target: Target,
  limit: PublicationLimit,
  tracks: Mutex<HashMap<u64, Arc<Track>>>,
  /// PUBLISH requests accepted so far, released ones included.
  accepted_total: AtomicUsize,
  /// Wakes data streams waiting for an alias.
  added: Notify,
  request_ids: Mutex<RequestIds>,
}

/// What to do with a PUBLISH.
#[derive(Debug, PartialEq)]
enum Verdict {
  Accept,
  Refuse(RequestErrorCode, &'static str),
  /// A protocol error: the session is closed.
  Close(TerminationCode),
}

/// What the connection already holds that a PUBLISH may conflict with.
#[derive(Debug, Default, Clone, Copy)]
struct Conflicts {
  /// An open publication has the same full track name.
  same_track: bool,
  /// An open publication of another track has the same Track Alias.
  same_alias: bool,
}

fn judge(
  publish: &Publish,
  prefix: &Tuple,
  accepted: usize,
  max_publications: usize,
  conflicts: Conflicts,
) -> Verdict {
  if conflicts.same_alias {
    // One alias for two tracks closes the session (draft-ietf-moq-transport-22 §3.1.3).
    return Verdict::Close(TerminationCode::DuplicateTrackAlias);
  }
  if conflicts.same_track {
    // A second subscription to a track is allowed (§3.1), but its records would be stored
    // twice: the collector keeps one per track (§9.8, UNINTERESTED).
    return Verdict::Refuse(
      RequestErrorCode::Uninterested,
      "this track is already published on this connection",
    );
  }
  if !publish.track_namespace.starts_with(prefix) {
    return Verdict::Refuse(
      RequestErrorCode::Unauthorized,
      "this collector accepts CMCD tracks only",
    );
  }
  if has_unsupported_mandatory(&publish.track_properties) {
    // draft-ietf-moq-transport-22 §3.7: none is understood here.
    return Verdict::Refuse(
      RequestErrorCode::UnsupportedExtension,
      "the track has a Mandatory Track Property this collector does not support",
    );
  }
  if accepted >= max_publications {
    return Verdict::Refuse(
      RequestErrorCode::ExcessiveLoad,
      "too many publications on this connection",
    );
  }
  Verdict::Accept
}

impl Publications {
  /// `peer_is_server`: whether the peer opened the connection as the server, as the relay
  /// does when the collector dials it, which decides its Request IDs' parity (§6.4.2.1).
  fn new(target: Target, limit: PublicationLimit, peer_is_server: bool) -> Self {
    Self {
      target,
      limit,
      tracks: Mutex::default(),
      accepted_total: AtomicUsize::new(0),
      added: Notify::new(),
      request_ids: Mutex::new(RequestIds::new(peer_is_server)),
    }
  }

  /// Records a Request ID of the peer, or fails with the code to close the session with.
  fn use_request_id(&self, id: u64) -> Result<(), TerminationCode> {
    self.request_ids.lock().unwrap().use_id(id)
  }

  /// Judges `publish` and, if it is accepted, registers its track under its alias.
  fn admit(&self, publish: &Publish, collector: &Collector) -> Verdict {
    let mut tracks = self.tracks.lock().unwrap();
    let (counted, max) = match self.limit {
      PublicationLimit::Lifetime(max) => (self.accepted_total.load(Ordering::Relaxed), max),
      PublicationLimit::Open(max) => (tracks.values().filter(|t| t.is_open()).count(), max),
    };
    let conflicts = Conflicts {
      same_track: tracks
        .values()
        .any(|track| track.is_open() && track.is_named_by(publish)),
      // Concurrent subscriptions to one track may share an alias (§3.1.3).
      same_alias: tracks
        .get(&publish.track_alias)
        .is_some_and(|track| track.is_open() && !track.is_named_by(publish)),
    };
    let verdict = judge(publish, &collector.prefix, counted, max, conflicts);
    if verdict == Verdict::Accept {
      self.accepted_total.fetch_add(1, Ordering::Relaxed);
      let track = Track::new(publish, self.target.clone());
      tracks.insert(publish.track_alias, Arc::new(track));
      drop(tracks);
      self.added.notify_waiters();
    }
    verdict
  }

  /// Marks the track of `alias` ended: its alias is free from now on. Returns the track,
  /// to [`release`](Self::release) once its late objects have had time to arrive.
  fn end(&self, alias: u64) -> Option<Arc<Track>> {
    let track = self.get(alias)?;
    track.ended.store(true, Ordering::Relaxed);
    Some(track)
  }

  /// Forgets `track`, unless a new PUBLISH has taken its alias since it ended.
  fn release(&self, alias: u64, track: &Arc<Track>) {
    let mut tracks = self.tracks.lock().unwrap();
    if tracks.get(&alias).is_some_and(|t| Arc::ptr_eq(t, track)) {
      tracks.remove(&alias);
    }
  }

  fn get(&self, alias: u64) -> Option<Arc<Track>> {
    self.tracks.lock().unwrap().get(&alias).cloned()
  }

  /// The track of `alias`, waiting up to [`ALIAS_WAIT`] for its PUBLISH.
  async fn resolve(&self, alias: u64) -> Option<Arc<Track>> {
    let deadline = tokio::time::Instant::now() + ALIAS_WAIT;
    loop {
      // Created before the lookup, so an insert in between still wakes it.
      let added = self.added.notified();
      if let Some(track) = self.get(alias) {
        return Some(track);
      }
      if tokio::time::timeout_at(deadline, added).await.is_err() {
        return None;
      }
    }
  }
}

/// Serves one player connection until it closes.
pub async fn serve(connection: TransportConnection, collector: Arc<Collector>) {
  let remote = connection.remote_address();
  let control = match setup(&connection).await {
    Ok(control) => control,
    Err(code) => {
      debug!(%remote, ?code, "session setup failed");
      close(&connection, code, "session setup failed");
      return;
    }
  };
  info!(%remote, transport = %connection.kind(), "player connected");
  tokio::spawn(read_control(control, connection.clone()));
  let limit = PublicationLimit::Lifetime(collector.max_publications);
  // Players connect to the collector: they are the clients.
  serve_publications(&connection, collector, Target::Collector, limit, false).await;
  info!(%remote, "player disconnected");
}

/// Accepts the PUBLISH requests and reads the objects of a set-up connection until it
/// closes. `target` is the route of every track on it; `peer_is_server` says which side the
/// peer is (see [`Publications::new`]).
pub async fn serve_publications(
  connection: &TransportConnection,
  collector: Arc<Collector>,
  target: Target,
  limit: PublicationLimit,
  peer_is_server: bool,
) {
  let publications = Arc::new(Publications::new(target, limit, peer_is_server));
  loop {
    tokio::select! {
      stream = connection.accept_bi() => match stream {
        Ok((send, recv)) => {
          tokio::spawn(handle_request(
            connection.clone(),
            send,
            recv,
            collector.clone(),
            publications.clone(),
          ));
        }
        Err(_) => break,
      },
      stream = connection.accept_uni() => match stream {
        Ok(recv) => {
          tokio::spawn(handle_data_stream(recv, collector.clone(), publications.clone()));
        }
        Err(_) => break,
      },
      datagram = connection.receive_datagram() => match datagram {
        Ok(bytes) => {
          if let Err(code) = handle_datagram(bytes, &collector, &publications) {
            warn!(remote = %connection.remote_address(), ?code, "malformed datagram closes the session");
            close(connection, code, "malformed datagram");
            break;
          }
        }
        Err(_) => break,
      },
    }
  }
}

/// Exchanges SETUP on the control streams, a pair of unidirectional streams.
async fn setup(connection: &TransportConnection) -> Result<ControlStreamHandler, TerminationCode> {
  let recv = connection
    .accept_uni()
    .await
    .map_err(|_| TerminationCode::NoError)?;
  let send = connection
    .open_uni()
    .await
    .map_err(|_| TerminationCode::InternalError)?;
  let mut control = ControlStreamHandler::new(send, recv);
  let client_setup = control.read_setup().await?;
  client_setup.validate_incoming(SetupSender::Client, connection.kind())?;
  let implementation =
    SetupOption::new_moqt_implementation(env!("CMCD_COLLECTOR_VERSION").to_string())
      .try_into()
      .map_err(|_| TerminationCode::InternalError)?;
  control.send_impl(&Setup::new(vec![implementation])).await?;
  Ok(control)
}

/// Reads the control stream for the life of `connection`. After SETUP only GOAWAY may come
/// on it (draft-ietf-moq-transport-22 §9, Table 5); anything else, a malformed message, or
/// the stream closing while the session lives (§6.3) closes the session.
pub async fn read_control(mut control: ControlStreamHandler, connection: TransportConnection) {
  loop {
    match control.next_message().await {
      Ok(ControlMessage::Goaway(_)) => debug!("GOAWAY ignored"),
      Ok(other) => {
        warn!(remote = %connection.remote_address(), message = ?other.get_type(), "unexpected message on the control stream");
        close(
          &connection,
          TerminationCode::ProtocolViolation,
          "unexpected message on the control stream",
        );
        return;
      }
      // The connection is gone.
      Err(TerminationCode::NoError) => return,
      Err(code) => {
        // A peer ending its session may reset the control stream first.
        if tokio::time::timeout(CONTROL_CLOSE_GRACE, connection.closed())
          .await
          .is_ok()
        {
          return;
        }
        // The library reports a reset as INTERNAL_ERROR; a control stream that ends while the
        // session lives is a PROTOCOL_VIOLATION (§6.3).
        let code = match code {
          TerminationCode::InternalError => TerminationCode::ProtocolViolation,
          other => other,
        };
        warn!(remote = %connection.remote_address(), ?code, "control stream failed");
        close(&connection, code, "control stream failed");
        return;
      }
    }
  }
}

fn close(connection: &TransportConnection, code: TerminationCode, reason: &str) {
  connection.close(code.to_u32(), reason.as_bytes());
}

async fn refuse(stream: &mut ControlStreamHandler, code: RequestErrorCode, reason: &str) {
  let reason = ReasonPhrase::try_new(reason.to_string()).expect("reason phrases are short");
  let error = RequestError::new(code, 0, reason);
  let _ = stream
    .send(&ControlMessage::RequestError(Box::new(error)))
    .await;
  stream.finish().await;
}

/// One request stream: a PUBLISH, answered with PUBLISH_OK or REQUEST_ERROR, then read
/// until the player closes it after PUBLISH_DONE.
async fn handle_request(
  connection: TransportConnection,
  send: TransportSendStream,
  recv: TransportRecvStream,
  collector: Arc<Collector>,
  publications: Arc<Publications>,
) {
  let mut stream = ControlStreamHandler::new(send, recv);
  let Ok(first) = stream.next_message().await else {
    return;
  };
  if !first.get_type().is_first() {
    close(
      &connection,
      TerminationCode::ProtocolViolation,
      "a request stream must begin with a request",
    );
    return;
  }
  if let Some(id) = request_id(&first)
    && let Err(code) = publications.use_request_id(id)
  {
    warn!(remote = %connection.remote_address(), id, "invalid Request ID closes the session");
    close(&connection, code, "invalid Request ID");
    return;
  }
  let ControlMessage::Publish(publish) = first else {
    refuse(
      &mut stream,
      RequestErrorCode::NotSupported,
      "this collector accepts PUBLISH only",
    )
    .await;
    return;
  };

  let path = publish.track_namespace.to_utf8_path();
  let namespace = path.trim_start_matches('/');
  let alias = publish.track_alias;
  match publications.admit(&publish, &collector) {
    Verdict::Accept => {}
    Verdict::Refuse(code, reason) => {
      info!(namespace, alias, ?code, "PUBLISH refused: {reason}");
      refuse(&mut stream, code, reason).await;
      return;
    }
    Verdict::Close(code) => {
      warn!(namespace, alias, ?code, "PUBLISH closes the session");
      close(&connection, code, "track alias already in use");
      return;
    }
  }
  info!(
    namespace,
    alias,
    request_id = publish.request_id,
    "CMCD publication accepted"
  );

  serve_publication(&mut stream, &connection, &publications, namespace, alias).await;
  if let Some(track) = publications.end(alias) {
    tokio::time::sleep(TRACK_LINGER).await;
    publications.release(alias, &track);
  }
}

/// The PUBLISH_OK (a REQUEST_OK) for an accepted PUBLISH. It carries no parameter: draft-22
/// allows only EXPIRES there (draft-ietf-moq-transport-22 §9.3), and a subscription parameter,
/// FORWARD or GROUP_ORDER, is a PROTOCOL_VIOLATION. FORWARD stays 1, the publisher's value.
fn publish_ok() -> ControlMessage {
  ControlMessage::RequestOk(Box::new(RequestOk::new(vec![])))
}

/// Answers an accepted PUBLISH, then reads its request stream until the publisher
/// closes it after PUBLISH_DONE.
async fn serve_publication(
  stream: &mut ControlStreamHandler,
  connection: &TransportConnection,
  publications: &Publications,
  namespace: &str,
  alias: u64,
) {
  if stream.send(&publish_ok()).await.is_err() {
    return;
  }

  while let Ok(message) = stream.next_message().await {
    match message {
      ControlMessage::PublishDone(done) => info!(
        namespace,
        alias,
        status = ?done.status_code,
        streams = done.stream_count,
        "CMCD publication ended"
      ),
      ControlMessage::RequestUpdate(update) => {
        // It consumes a Request ID (§6.4.2.1). The collector does not answer it yet.
        if let Err(code) = publications.use_request_id(update.request_id) {
          warn!(remote = %connection.remote_address(), id = update.request_id, "invalid Request ID closes the session");
          close(connection, code, "invalid Request ID");
          return;
        }
        debug!(namespace, alias, "REQUEST_UPDATE ignored");
      }
      ControlMessage::Goaway(_) => debug!(namespace, alias, "GOAWAY ignored"),
      other => {
        // No control message may be ignored (§9); none other belongs on this stream.
        warn!(namespace, alias, message = ?other.get_type(), "unexpected message on a PUBLISH stream");
        close(
          connection,
          TerminationCode::ProtocolViolation,
          "unexpected message on a PUBLISH stream",
        );
        return;
      }
    }
  }
  stream.finish().await;
}

/// One subgroup stream of a CMCD track: each object is an Event Timeline document.
async fn handle_data_stream(
  recv: TransportRecvStream,
  collector: Arc<Collector>,
  publications: Arc<Publications>,
) {
  // The collector never sends FETCH, so no fetch stream can be expected.
  let stream = RecvDataStream::new(recv, Arc::new(RwLock::new(BTreeMap::new())));
  let mut handler = &stream;
  let mut track: Option<Arc<Track>> = None;
  let mut unknown = false;
  loop {
    let (next, object) = handler.next_object().await;
    handler = next;
    let Some(object) = object else {
      return;
    };
    // Objects of an unknown alias are read and dropped until the stream ends: the stream's
    // reader keeps buffering whatever arrives, so leaving them unread would hold them all.
    if unknown {
      continue;
    }
    if track.is_none() {
      track = publications.resolve(object.track_alias).await;
    }
    let Some(track) = &track else {
      warn!(
        alias = object.track_alias,
        "data stream for a track alias no PUBLISH named, ignored"
      );
      unknown = true;
      continue;
    };
    ingest(
      &collector.sink,
      track,
      object.location.group,
      object.payload.as_deref(),
    );
  }
}

/// Stores a datagram's object. A padding datagram is discarded (draft-ietf-moq-transport-22
/// §11.5.2); a datagram that does not parse closes the session (§11).
fn handle_datagram(
  mut bytes: Bytes,
  collector: &Collector,
  publications: &Publications,
) -> Result<(), TerminationCode> {
  // The pinned library does not know the padding type.
  if bytes
    .clone()
    .get_vi()
    .is_ok_and(|kind| kind == PADDING_DATAGRAM_TYPE)
  {
    return Ok(());
  }
  let datagram = match Datagram::deserialize(&mut bytes) {
    Ok(datagram) => datagram,
    Err(e) => {
      debug!("malformed datagram: {e:?}");
      return Err(TerminationCode::ProtocolViolation);
    }
  };
  match publications.get(datagram.track_alias) {
    Some(track) => ingest(
      &collector.sink,
      &track,
      datagram.group_id,
      datagram.payload.as_deref(),
    ),
    None => debug!(
      alias = datagram.track_alias,
      "datagram for a track alias no PUBLISH named, ignored"
    ),
  }
  Ok(())
}

/// Parses one Event Timeline object and queues its records. Reports come from untrusted
/// players, so problems are counted and logged with backoff, never per record.
fn ingest(sink: &Sink, track: &Track, group: u64, payload: Option<&[u8]>) {
  // Status objects carry no payload.
  let Some(payload) = payload else {
    return;
  };
  let (namespace, player) = (&track.namespace, &track.player);
  if payload.len() > MAX_PAYLOAD_BYTES {
    if let Some(count) = OVERSIZED.hit() {
      warn!(
        namespace,
        player,
        group,
        size = payload.len(),
        count,
        "CMCD payload too large, ignored"
      );
    }
    return;
  }
  let parsed = match parse_payload(payload) {
    Ok(parsed) => parsed,
    Err(e) => {
      if let Some(count) = NOT_JSON.hit() {
        warn!(
          namespace,
          player, group, count, "CMCD payload is not JSON: {e}"
        );
      }
      return;
    }
  };
  if parsed.rejected > 0
    && let Some(count) = REJECTED.hit()
  {
    warn!(
      namespace,
      player,
      group,
      rejected = parsed.rejected,
      count,
      "CMCD records ignored (not an object, no valid index, no data, or v other than 2)"
    );
  }

  let received_at = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis() as i64)
    .unwrap_or_default();
  let origin = Origin {
    namespace: namespace.clone(),
    player: player.clone(),
    group,
    target: track.target.clone(),
  };
  for record in &parsed.records {
    debug!(namespace, player, group, ts = record.t, "CMCD record");
    sink.push(RecordRow::new(&origin, received_at, record));
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use moqtail::model::common::pair::KeyValuePair;
  use moqtail::model::common::varint::BufMutVarIntExt;
  use moqtail::model::property::track_property::TrackProperty;

  /// The relay target, as the relay route names it.
  fn relay() -> Target {
    Target::Relay("relay.example:443".into())
  }

  fn publish_in(
    namespace: &str,
    name: &str,
    alias: u64,
    properties: Vec<TrackProperty>,
  ) -> Publish {
    Publish::new(
      alias,
      Tuple::from_utf8_path(namespace),
      TupleField::from_utf8(name),
      alias,
      vec![],
      properties,
    )
  }

  fn judge_for(namespace: &str, accepted: usize, conflicts: Conflicts) -> Verdict {
    judge(
      &publish_in(namespace, "p", 1, vec![]),
      &Tuple::from_utf8_path("cmcd"),
      accepted,
      2,
      conflicts,
    )
  }

  #[test]
  fn accepts_tracks_under_the_prefix() {
    let none = Conflicts::default();
    assert_eq!(judge_for("cmcd/moqtail/red-fox", 0, none), Verdict::Accept);
    assert_eq!(judge_for("cmcd", 1, none), Verdict::Accept);
  }

  #[test]
  fn refuses_tracks_outside_the_prefix() {
    for namespace in ["moqtail/red-fox", "cmcdx/a", ""] {
      assert!(
        matches!(
          judge_for(namespace, 0, Conflicts::default()),
          Verdict::Refuse(RequestErrorCode::Unauthorized, _)
        ),
        "{namespace:?}"
      );
    }
  }

  #[test]
  fn refuses_publications_beyond_the_cap() {
    assert!(matches!(
      judge_for("cmcd/a", 2, Conflicts::default()),
      Verdict::Refuse(RequestErrorCode::ExcessiveLoad, _)
    ));
  }

  #[test]
  fn closes_the_session_on_a_duplicate_alias() {
    let conflicts = Conflicts {
      same_alias: true,
      ..Conflicts::default()
    };
    assert_eq!(
      judge_for("cmcd/a", 0, conflicts),
      Verdict::Close(TerminationCode::DuplicateTrackAlias)
    );
  }

  #[test]
  fn the_publish_ok_carries_no_parameter_and_a_draft_22_peer_accepts_it() {
    let ControlMessage::RequestOk(ok) = publish_ok() else {
      panic!("PUBLISH_OK is a REQUEST_OK");
    };
    // §9.3: only EXPIRES may ride a PUBLISH_OK.
    assert!(ok.parameters.is_empty());
    let mut bytes = publish_ok().serialize().unwrap();
    assert_eq!(
      ControlMessage::deserialize(&mut bytes).unwrap(),
      publish_ok()
    );
  }

  #[test]
  fn refuses_a_second_publication_of_a_track() {
    let conflicts = Conflicts {
      same_track: true,
      ..Conflicts::default()
    };
    assert!(matches!(
      judge_for("cmcd/a", 0, conflicts),
      Verdict::Refuse(RequestErrorCode::Uninterested, _)
    ));
  }

  #[test]
  fn an_alias_of_another_track_closes_the_session_before_a_second_publication_is_refused() {
    let conflicts = Conflicts {
      same_track: true,
      same_alias: true,
    };
    assert_eq!(
      judge_for("cmcd/a", 0, conflicts),
      Verdict::Close(TerminationCode::DuplicateTrackAlias)
    );
  }

  #[test]
  fn refuses_a_track_with_a_mandatory_property() {
    let mandatory = TrackProperty::UnknownMandatory {
      kvp: KeyValuePair::try_new_varint(0x4000, 1).unwrap(),
    };
    let optional = TrackProperty::Unknown {
      kvp: KeyValuePair::try_new_varint(0x3000, 1).unwrap(),
    };
    let verdict = |properties| {
      judge(
        &publish_in("cmcd/a", "p", 1, properties),
        &Tuple::from_utf8_path("cmcd"),
        0,
        2,
        Conflicts::default(),
      )
    };
    assert!(matches!(
      verdict(vec![mandatory]),
      Verdict::Refuse(RequestErrorCode::UnsupportedExtension, _)
    ));
    assert_eq!(verdict(vec![optional]), Verdict::Accept);
  }

  #[test]
  fn request_ids_have_the_peers_parity() {
    let mut from_client = RequestIds::new(false);
    assert_eq!(from_client.use_id(0), Ok(()));
    assert_eq!(
      from_client.use_id(1),
      Err(TerminationCode::InvalidRequestID)
    );
    let mut from_server = RequestIds::new(true);
    assert_eq!(from_server.use_id(1), Ok(()));
    assert_eq!(
      from_server.use_id(4),
      Err(TerminationCode::InvalidRequestID)
    );
  }

  #[test]
  fn request_ids_may_arrive_out_of_order_but_never_twice() {
    let mut ids = RequestIds::new(true);
    // The pinned relay numbers requests across all its sessions: one session sees gaps.
    for id in [7, 3, 41] {
      assert_eq!(ids.use_id(id), Ok(()), "{id}");
    }
    assert_eq!(ids.use_id(3), Err(TerminationCode::InvalidRequestID));
  }

  #[test]
  fn request_ids_older_than_the_memory_are_refused() {
    let mut ids = RequestIds::new(false);
    let ids_used = (0..=REQUEST_ID_MEMORY as u64).map(|n| 2 + 2 * n);
    for id in ids_used {
      assert_eq!(ids.use_id(id), Ok(()));
    }
    // 2 was forgotten: it, and the never-seen 0 below it, are refused.
    assert_eq!(ids.use_id(2), Err(TerminationCode::InvalidRequestID));
    assert_eq!(ids.use_id(0), Err(TerminationCode::InvalidRequestID));
    assert_eq!(ids.seen.len(), REQUEST_ID_MEMORY);
  }

  fn collector() -> Collector {
    let (sink, _rows) = Sink::new(1);
    Collector {
      prefix: Tuple::from_utf8_path("cmcd"),
      max_publications: 2,
      sink,
    }
  }

  fn publish(alias: u64) -> Publish {
    publish_in("cmcd/a", &format!("player-{alias}"), alias, vec![])
  }

  fn is_refused(verdict: Verdict) -> bool {
    matches!(verdict, Verdict::Refuse(RequestErrorCode::ExcessiveLoad, _))
  }

  #[test]
  fn an_open_limit_counts_the_publications_not_yet_released() {
    let collector = collector();
    let publications = Publications::new(relay(), PublicationLimit::Open(2), true);
    assert_eq!(publications.admit(&publish(1), &collector), Verdict::Accept);
    assert_eq!(publications.admit(&publish(2), &collector), Verdict::Accept);
    assert!(is_refused(publications.admit(&publish(3), &collector)));
    let track = publications.end(1).unwrap();
    publications.release(1, &track);
    assert_eq!(publications.admit(&publish(3), &collector), Verdict::Accept);
  }

  #[test]
  fn a_lifetime_limit_counts_released_publications_too() {
    let collector = collector();
    let publications = Publications::new(Target::Collector, PublicationLimit::Lifetime(2), false);
    publications.admit(&publish(1), &collector);
    publications.admit(&publish(2), &collector);
    let track = publications.end(1).unwrap();
    publications.release(1, &track);
    assert!(is_refused(publications.admit(&publish(3), &collector)));
  }

  #[test]
  fn a_released_alias_can_be_used_again() {
    let collector = collector();
    let publications = Publications::new(relay(), PublicationLimit::Open(2), true);
    publications.admit(&publish(1), &collector);
    let track = publications.end(1).unwrap();
    publications.release(1, &track);
    assert!(publications.get(1).is_none());
    assert_eq!(publications.admit(&publish(1), &collector), Verdict::Accept);
    // Another track under the alias in use.
    assert_eq!(
      publications.admit(&publish_in("cmcd/a", "other", 1, vec![]), &collector),
      Verdict::Close(TerminationCode::DuplicateTrackAlias)
    );
  }

  #[test]
  fn a_track_published_twice_is_refused_until_the_first_ends() {
    let collector = collector();
    let publications = Publications::new(relay(), PublicationLimit::Open(4), true);
    let first = publish_in("cmcd/a", "p", 1, vec![]);
    let again = publish_in("cmcd/a", "p", 2, vec![]);
    assert_eq!(publications.admit(&first, &collector), Verdict::Accept);
    assert!(matches!(
      publications.admit(&again, &collector),
      Verdict::Refuse(RequestErrorCode::Uninterested, _)
    ));
    publications.end(1).unwrap();
    assert_eq!(publications.admit(&again, &collector), Verdict::Accept);
  }

  #[test]
  fn a_second_publication_of_a_track_under_its_alias_is_refused_not_closed() {
    // Concurrent subscriptions to one track may share an alias (draft-22 §3.1.3).
    let collector = collector();
    let publications = Publications::new(relay(), PublicationLimit::Open(4), true);
    let first = publish_in("cmcd/a", "p", 1, vec![]);
    assert_eq!(publications.admit(&first, &collector), Verdict::Accept);
    assert!(matches!(
      publications.admit(&first, &collector),
      Verdict::Refuse(RequestErrorCode::Uninterested, _)
    ));
  }

  #[test]
  fn a_track_is_named_by_its_namespace_and_name() {
    let track = Track::new(&publish_in("cmcd/a", "p", 1, vec![]), relay());
    assert!(track.is_named_by(&publish_in("cmcd/a", "p", 2, vec![])));
    assert!(!track.is_named_by(&publish_in("cmcd/b", "p", 1, vec![])));
    assert!(!track.is_named_by(&publish_in("cmcd/a", "q", 1, vec![])));
  }

  #[test]
  fn a_malformed_datagram_is_a_protocol_violation() {
    let collector = collector();
    let publications = Publications::new(Target::Collector, PublicationLimit::Open(2), false);
    assert_eq!(
      handle_datagram(Bytes::from_static(&[0xff, 0xff]), &collector, &publications),
      Err(TerminationCode::ProtocolViolation)
    );
  }

  #[test]
  fn a_padding_datagram_is_discarded() {
    let collector = collector();
    let publications = Publications::new(Target::Collector, PublicationLimit::Open(2), false);
    let mut padding = bytes::BytesMut::new();
    padding.put_vi(PADDING_DATAGRAM_TYPE).unwrap();
    padding.extend_from_slice(&[0, 0, 0]);
    assert_eq!(
      handle_datagram(padding.freeze(), &collector, &publications),
      Ok(())
    );
  }

  #[test]
  fn the_relay_route_expects_odd_request_ids() {
    let relay = Publications::new(relay(), PublicationLimit::Open(2), true);
    assert_eq!(relay.use_request_id(1), Ok(()));
    assert_eq!(
      relay.use_request_id(0),
      Err(TerminationCode::InvalidRequestID)
    );
    let player = Publications::new(Target::Collector, PublicationLimit::Lifetime(2), false);
    assert_eq!(player.use_request_id(0), Ok(()));
    assert_eq!(
      player.use_request_id(0),
      Err(TerminationCode::InvalidRequestID)
    );
  }

  #[test]
  fn an_ended_publication_frees_its_alias_while_it_lingers() {
    let collector = collector();
    let publications = Publications::new(relay(), PublicationLimit::Open(2), true);
    publications.admit(&publish(1), &collector);
    let ended = publications.end(1).unwrap();
    // The relay pushes the track again under the same alias before the linger is over.
    assert_eq!(publications.admit(&publish(1), &collector), Verdict::Accept);
    // The first publication's linger ends: the second keeps the alias.
    publications.release(1, &ended);
    assert!(publications.get(1).is_some());
  }

  #[tokio::test]
  async fn a_data_stream_waits_for_its_publish() {
    let publications = Arc::new(Publications::new(
      Target::Collector,
      PublicationLimit::Open(2),
      false,
    ));
    let waiting = {
      let publications = publications.clone();
      tokio::spawn(async move { publications.resolve(7).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    publications.tracks.lock().unwrap().insert(
      7,
      Arc::new(Track::new(
        &publish_in("cmcd/a", "p", 7, vec![]),
        Target::Collector,
      )),
    );
    publications.added.notify_waiters();
    assert_eq!(waiting.await.unwrap().unwrap().player, "p");
  }

  #[tokio::test]
  async fn gives_up_on_an_alias_no_publish_names() {
    let publications = Publications::new(Target::Collector, PublicationLimit::Open(2), false);
    assert!(publications.resolve(7).await.is_none());
  }

  #[tokio::test]
  async fn queues_the_records_of_an_object() {
    let (sink, mut rows) = Sink::new(8);
    let track = Track::new(&publish_in("cmcd/a", "p", 1, vec![]), relay());
    let payload = br#"[{"t":1,"data":{"v":2,"e":"t"}},{"t":2,"data":{"v":1}}]"#;
    ingest(&sink, &track, 3, Some(payload));
    ingest(&sink, &track, 4, Some(b"not json"));
    ingest(&sink, &track, 5, Some(&vec![b' '; MAX_PAYLOAD_BYTES + 1]));
    ingest(&sink, &track, 6, None);
    let row = rows.try_recv().unwrap();
    assert_eq!((row.group_id, row.ts, row.player.as_str()), (3, 1, "p"));
    assert_eq!(row.target, "relay");
    assert_eq!(row.relay, "relay.example:443");
    assert!(rows.try_recv().is_err());
  }
}
