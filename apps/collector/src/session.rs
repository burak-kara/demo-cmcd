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

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use moqtail::model::common::reason_phrase::ReasonPhrase;
use moqtail::model::common::tuple::Tuple;
use moqtail::model::control::constant::GroupOrder;
use moqtail::model::control::control_message::ControlMessage;
use moqtail::model::control::publish::Publish;
use moqtail::model::control::request_error::RequestError;
use moqtail::model::control::request_ok::RequestOk;
use moqtail::model::control::setup::{Setup, SetupSender};
use moqtail::model::data::datagram::Datagram;
use moqtail::model::error::{RequestErrorCode, TerminationCode};
use moqtail::model::parameter::message_parameter::MessageParameter;
use moqtail::model::parameter::setup_option::SetupOption;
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
  namespace: String,
  player: String,
  target: Target,
  /// Its request stream has ended: the track lingers for late objects, but its alias is
  /// free for the next PUBLISH.
  ended: AtomicBool,
}

impl Track {
  fn new(namespace: String, player: String, target: Target) -> Self {
    Self {
      namespace,
      player,
      target,
      ended: AtomicBool::new(false),
    }
  }

  fn is_open(&self) -> bool {
    !self.ended.load(Ordering::Relaxed)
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
}

/// What to do with a PUBLISH.
#[derive(Debug, PartialEq)]
enum Verdict {
  Accept,
  Refuse(RequestErrorCode, &'static str),
  /// A protocol error: the session is closed.
  Close(TerminationCode),
}

fn judge(
  namespace: &Tuple,
  prefix: &Tuple,
  accepted: usize,
  max_publications: usize,
  alias_in_use: bool,
) -> Verdict {
  if alias_in_use {
    // A Track Alias already in use closes the session (draft-ietf-moq-transport-18 §3.5).
    return Verdict::Close(TerminationCode::DuplicateTrackAlias);
  }
  if !namespace.starts_with(prefix) {
    return Verdict::Refuse(
      RequestErrorCode::Unauthorized,
      "this collector accepts CMCD tracks only",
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
  fn new(target: Target, limit: PublicationLimit) -> Self {
    Self {
      target,
      limit,
      tracks: Mutex::default(),
      accepted_total: AtomicUsize::new(0),
      added: Notify::new(),
    }
  }

  /// Judges `publish` and, if it is accepted, registers its track under its alias.
  fn admit(&self, publish: &Publish, collector: &Collector) -> Verdict {
    let mut tracks = self.tracks.lock().unwrap();
    let (counted, max) = match self.limit {
      PublicationLimit::Lifetime(max) => (self.accepted_total.load(Ordering::Relaxed), max),
      PublicationLimit::Open(max) => (tracks.values().filter(|t| t.is_open()).count(), max),
    };
    let verdict = judge(
      &publish.track_namespace,
      &collector.prefix,
      counted,
      max,
      tracks
        .get(&publish.track_alias)
        .is_some_and(|track| track.is_open()),
    );
    if verdict == Verdict::Accept {
      self.accepted_total.fetch_add(1, Ordering::Relaxed);
      let track = Track::new(
        publish
          .track_namespace
          .to_utf8_path()
          .trim_start_matches('/')
          .to_string(),
        String::from_utf8_lossy(publish.track_name.as_bytes()).into_owned(),
        self.target,
      );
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
  tokio::spawn(read_control(control));
  let limit = PublicationLimit::Lifetime(collector.max_publications);
  serve_publications(&connection, collector, Target::Collector, limit).await;
  info!(%remote, "player disconnected");
}

/// Accepts the PUBLISH requests and reads the objects of a set-up connection until it
/// closes. `target` is the route of every track on it.
pub async fn serve_publications(
  connection: &TransportConnection,
  collector: Arc<Collector>,
  target: Target,
  limit: PublicationLimit,
) {
  let publications = Arc::new(Publications::new(target, limit));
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
        Ok(bytes) => handle_datagram(bytes, &collector, &publications),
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

/// Reads the control stream until the peer closes it. Nothing a player or a relay may
/// send there needs an answer from a collector.
pub async fn read_control(mut control: ControlStreamHandler) {
  while let Ok(message) = control.next_message().await {
    debug!(message = ?message.get_type(), "control message ignored");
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
  info!(namespace, alias, "CMCD publication accepted");

  serve_publication(&mut stream, namespace, alias).await;
  if let Some(track) = publications.end(alias) {
    tokio::time::sleep(TRACK_LINGER).await;
    publications.release(alias, &track);
  }
}

/// Answers an accepted PUBLISH, then reads its request stream until the publisher
/// closes it after PUBLISH_DONE.
async fn serve_publication(stream: &mut ControlStreamHandler, namespace: &str, alias: u64) {
  // Forward = 1, or the player would send nothing.
  let ok = RequestOk::new(vec![
    MessageParameter::new_forward(true),
    MessageParameter::new_group_order(GroupOrder::Ascending),
  ]);
  if stream
    .send(&ControlMessage::RequestOk(Box::new(ok)))
    .await
    .is_err()
  {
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
      other => debug!(namespace, alias, message = ?other.get_type(), "ignored"),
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

fn handle_datagram(mut bytes: Bytes, collector: &Collector, publications: &Publications) {
  let datagram = match Datagram::deserialize(&mut bytes) {
    Ok(datagram) => datagram,
    Err(e) => {
      debug!("malformed datagram ignored: {e:?}");
      return;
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
    target: track.target,
  };
  for record in &parsed.records {
    debug!(namespace, player, group, ts = record.t, "CMCD record");
    sink.push(RecordRow::new(&origin, received_at, record));
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use moqtail::model::common::tuple::TupleField;

  fn judge_for(namespace: &str, accepted: usize, alias_in_use: bool) -> Verdict {
    judge(
      &Tuple::from_utf8_path(namespace),
      &Tuple::from_utf8_path("cmcd"),
      accepted,
      2,
      alias_in_use,
    )
  }

  #[test]
  fn accepts_tracks_under_the_prefix() {
    assert_eq!(judge_for("cmcd/moqtail/red-fox", 0, false), Verdict::Accept);
    assert_eq!(judge_for("cmcd", 1, false), Verdict::Accept);
  }

  #[test]
  fn refuses_tracks_outside_the_prefix() {
    for namespace in ["moqtail/red-fox", "cmcdx/a", ""] {
      assert!(
        matches!(
          judge_for(namespace, 0, false),
          Verdict::Refuse(RequestErrorCode::Unauthorized, _)
        ),
        "{namespace:?}"
      );
    }
  }

  #[test]
  fn refuses_publications_beyond_the_cap() {
    assert!(matches!(
      judge_for("cmcd/a", 2, false),
      Verdict::Refuse(RequestErrorCode::ExcessiveLoad, _)
    ));
  }

  #[test]
  fn closes_the_session_on_a_duplicate_alias() {
    assert_eq!(
      judge_for("cmcd/a", 0, true),
      Verdict::Close(TerminationCode::DuplicateTrackAlias)
    );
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
    Publish::new(
      alias,
      Tuple::from_utf8_path("cmcd/a"),
      TupleField::from_utf8(&format!("player-{alias}")),
      alias,
      vec![],
      vec![],
    )
  }

  fn is_refused(verdict: Verdict) -> bool {
    matches!(verdict, Verdict::Refuse(RequestErrorCode::ExcessiveLoad, _))
  }

  #[test]
  fn an_open_limit_counts_the_publications_not_yet_released() {
    let collector = collector();
    let publications = Publications::new(Target::Relay, PublicationLimit::Open(2));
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
    let publications = Publications::new(Target::Collector, PublicationLimit::Lifetime(2));
    publications.admit(&publish(1), &collector);
    publications.admit(&publish(2), &collector);
    let track = publications.end(1).unwrap();
    publications.release(1, &track);
    assert!(is_refused(publications.admit(&publish(3), &collector)));
  }

  #[test]
  fn a_released_alias_can_be_used_again() {
    let collector = collector();
    let publications = Publications::new(Target::Relay, PublicationLimit::Open(2));
    publications.admit(&publish(1), &collector);
    let track = publications.end(1).unwrap();
    publications.release(1, &track);
    assert!(publications.get(1).is_none());
    assert_eq!(publications.admit(&publish(1), &collector), Verdict::Accept);
    assert_eq!(
      publications.admit(&publish(1), &collector),
      Verdict::Close(TerminationCode::DuplicateTrackAlias)
    );
  }

  #[test]
  fn an_ended_publication_frees_its_alias_while_it_lingers() {
    let collector = collector();
    let publications = Publications::new(Target::Relay, PublicationLimit::Open(2));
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
    ));
    let waiting = {
      let publications = publications.clone();
      tokio::spawn(async move { publications.resolve(7).await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    publications.tracks.lock().unwrap().insert(
      7,
      Arc::new(Track::new(
        "cmcd/a".to_string(),
        "p".to_string(),
        Target::Collector,
      )),
    );
    publications.added.notify_waiters();
    assert_eq!(waiting.await.unwrap().unwrap().player, "p");
  }

  #[tokio::test]
  async fn gives_up_on_an_alias_no_publish_names() {
    let publications = Publications::new(Target::Collector, PublicationLimit::Open(2));
    assert!(publications.resolve(7).await.is_none());
  }

  #[tokio::test]
  async fn queues_the_records_of_an_object() {
    let (sink, mut rows) = Sink::new(8);
    let track = Track::new("cmcd/a".to_string(), "p".to_string(), Target::Relay);
    let payload = br#"[{"t":1,"data":{"v":2,"e":"t"}},{"t":2,"data":{"v":1}}]"#;
    ingest(&sink, &track, 3, Some(payload));
    ingest(&sink, &track, 4, Some(b"not json"));
    ingest(&sink, &track, 5, Some(&vec![b' '; MAX_PAYLOAD_BYTES + 1]));
    ingest(&sink, &track, 6, None);
    let row = rows.try_recv().unwrap();
    assert_eq!((row.group_id, row.ts, row.player.as_str()), (3, 1, "p"));
    assert_eq!(row.target, "relay");
    assert!(rows.try_recv().is_err());
  }
}
