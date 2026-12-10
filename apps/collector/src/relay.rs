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

//! The relay route. Players that publish their CMCD track on a relay never connect here;
//! the collector connects to the relay instead, and SUBSCRIBE_TRACKS asks it to push a
//! PUBLISH for every track under the namespace prefix, present and future
//! (draft-ietf-moq-transport-22). A pushed PUBLISH is served like a player's.

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use moqtail::model::common::tuple::Tuple;
use moqtail::model::control::constant::SUPPORTED_VERSIONS;
use moqtail::model::control::control_message::{ControlMessage, ControlMessageTrait};
use moqtail::model::control::setup::{Setup, SetupSender};
use moqtail::model::control::subscribe_tracks::SubscribeTracks;
use moqtail::model::error::TerminationCode;
use moqtail::model::parameter::setup_option::SetupOption;
use moqtail::transport::connection::TransportConnection;
use moqtail::transport::control_stream_handler::ControlStreamHandler;
use tokio::sync::watch;
use tracing::{debug, info, warn};
use wtransport::quinn::{self, TransportConfig};
use wtransport::tls;

use crate::config::{RelayUrl, uni_stream_limit};
use crate::record::Target;
use crate::session::{self, Collector, PublicationLimit};

/// How long connecting, SETUP and the SUBSCRIBE_TRACKS answer may take together.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Reconnection delays: the first, the longest, and how long a connection must have
/// lasted for the next delay to start over from the first.
const MIN_DELAY: Duration = Duration::from_secs(1);
const MAX_DELAY: Duration = Duration::from_secs(30);
const STABLE_FOR: Duration = Duration::from_secs(60);

/// Subscribes to the CMCD tracks on `url` and stores their records under the relay's
/// `name`, reconnecting until `stop` is sent to. Never returns an error: a relay that is down
/// or restarting is retried.
pub async fn run(
  url: RelayUrl,
  name: Arc<str>,
  collector: Arc<Collector>,
  limit: usize,
  mut stop: watch::Receiver<()>,
) {
  let mut delay = None;
  let mut failing = false;
  loop {
    let handshake =
      tokio::time::timeout(HANDSHAKE_TIMEOUT, subscribe(&url, &collector.prefix, limit));
    let connected_for = tokio::select! {
      _ = stop.changed() => return,
      handshake = handshake => match handshake.unwrap_or_else(|_| Err(anyhow!("timed out"))) {
        Ok((connection, subscription)) => {
          info!(relay = %url, prefix = %collector.prefix.to_utf8_path(), "subscribed to the CMCD tracks on the relay");
          failing = false;
          let since = Instant::now();
          let limit = PublicationLimit::Open(limit);
          let reason = tokio::select! {
            _ = stop.changed() => {
              connection.close(TerminationCode::NoError.to_u32(), b"collector shutting down");
              return;
            }
            // The collector dialed the relay: the relay is the server.
            _ = session::serve_publications(&connection, collector.clone(), Target::Relay(name.clone()), limit, true) => {
              "connection closed".to_string()
            }
            reason = watch_subscription(subscription) => {
              connection.close(TerminationCode::NoError.to_u32(), b"subscription ended");
              reason
            }
          };
          warn!(relay = %url, "relay subscription lost ({reason}), reconnecting");
          since.elapsed()
        }
        Err(e) => {
          if failing {
            debug!(relay = %url, "relay still unreachable: {e:#}");
          } else {
            warn!(relay = %url, "cannot subscribe on the relay, retrying until it answers: {e:#}");
            failing = true;
          }
          Duration::ZERO
        }
      },
    };
    let wait = next_delay(delay, connected_for);
    delay = Some(wait);
    tokio::select! {
      _ = stop.changed() => return,
      _ = tokio::time::sleep(wait) => {}
    }
  }
}

/// The delay before the next attempt: [`MIN_DELAY`] doubling up to [`MAX_DELAY`], from
/// [`MIN_DELAY`] again once a connection lasted [`STABLE_FOR`].
fn next_delay(previous: Option<Duration>, connected_for: Duration) -> Duration {
  match previous {
    Some(previous) if connected_for < STABLE_FOR => (previous * 2).min(MAX_DELAY),
    _ => MIN_DELAY,
  }
}

/// SUBSCRIBE_TRACKS for every track under `prefix`. The collector sends no other
/// request on the connection, so its request id is the client's first, 0.
fn subscribe_tracks(prefix: Tuple) -> ControlMessage {
  ControlMessage::SubscribeTracks(Box::new(SubscribeTracks::new(0, prefix, vec![])))
}

/// Connects, exchanges SETUP and subscribes. Returns the connection and the
/// subscription's request stream, which must stay open for the subscription to live.
/// A connection that does not get that far is closed: its streams would otherwise keep
/// it open, and every retry would leave one behind. A protocol error closes it with its
/// code (a [`TerminationCode`] at the root of the error), anything else with NO_ERROR.
async fn subscribe(
  url: &RelayUrl,
  prefix: &Tuple,
  limit: usize,
) -> Result<(TransportConnection, ControlStreamHandler)> {
  let connection = connect(url, limit).await?;
  match setup_and_subscribe(&connection, url, prefix).await {
    Ok((control, request)) => {
      tokio::spawn(session::read_control(control, connection.clone()));
      Ok((connection, request))
    }
    Err(e) => {
      connection.close(close_code(&e).to_u32(), b"subscription failed");
      Err(e)
    }
  }
}

/// The code to close a failed attempt's connection with: the protocol error at the root of
/// `error`, or NO_ERROR when the attempt just failed. The library reports a stream reset, a
/// relay cancelling the request (§6.4.2.3), as INTERNAL_ERROR: that is no error of either side.
fn close_code(error: &anyhow::Error) -> TerminationCode {
  error
    .downcast_ref::<TerminationCode>()
    .copied()
    .filter(|code| *code != TerminationCode::InternalError)
    .unwrap_or(TerminationCode::NoError)
}

/// SETUP, then SUBSCRIBE_TRACKS for `prefix`. Returns the control stream and the
/// subscription's request stream once the relay accepts.
async fn setup_and_subscribe(
  connection: &TransportConnection,
  url: &RelayUrl,
  prefix: &Tuple,
) -> Result<(ControlStreamHandler, ControlStreamHandler)> {
  let control = setup(connection, url).await?;
  let (send, recv) = connection.open_bi().await?;
  let mut request = ControlStreamHandler::new(send, recv);
  request
    .send(&subscribe_tracks(prefix.clone()))
    .await
    .map_err(|e| anyhow!("sending SUBSCRIBE_TRACKS: {e:?}"))?;
  match request.next_message().await {
    Ok(ControlMessage::RequestOk(_)) => Ok((control, request)),
    Ok(ControlMessage::RequestError(e)) => bail!(
      "SUBSCRIBE_TRACKS refused: {:?} {:?}",
      e.error_code,
      e.reason_phrase
    ),
    // draft-ietf-moq-transport-22 §9.18.
    Ok(other) => Err(
      anyhow::Error::new(TerminationCode::ProtocolViolation).context(format!(
        "SUBSCRIBE_TRACKS answered with {:?}",
        other.get_type()
      )),
    ),
    Err(code) => Err(anyhow::Error::new(code).context("SUBSCRIBE_TRACKS unanswered")),
  }
}

/// Reads the subscription's request stream until it ends, and says why.
async fn watch_subscription(mut request: ControlStreamHandler) -> String {
  loop {
    match request.next_message().await {
      Ok(ControlMessage::PublishSkipped(skipped)) => warn!(
        namespace = %skipped.track_namespace_suffix.to_utf8_path(),
        "the relay holds back a CMCD track: it may push no more at once"
      ),
      Ok(other) => debug!(message = ?other.get_type(), "subscription message ignored"),
      Err(e) => return format!("subscription stream ended: {e:?}"),
    }
  }
}

/// A raw QUIC connection to the relay. Its ALPN is the MOQT version, as the relay
/// expects of raw QUIC, and it accepts `limit` request streams (one per pushed PUBLISH) and
/// the data streams of as many publications.
async fn connect(url: &RelayUrl, limit: usize) -> Result<TransportConnection> {
  let mut tls_config =
    tls::client::build_default_tls_config(Arc::new(tls::build_native_cert_store()), None);
  tls_config.alpn_protocols = SUPPORTED_VERSIONS
    .replace(' ', "")
    .split(',')
    .map(|version| version.as_bytes().to_vec())
    .collect();
  let crypto = quinn::crypto::rustls::QuicClientConfig::try_from(tls_config)?;

  let mut transport = TransportConfig::default();
  transport.keep_alive_interval(Some(Duration::from_secs(3)));
  transport.max_idle_timeout(Some(Duration::from_secs(10).try_into()?));
  transport.max_concurrent_bidi_streams(quinn::VarInt::from_u64(limit as u64)?);
  transport.max_concurrent_uni_streams(uni_stream_limit(limit as u64)?);
  let mut client_config = quinn::ClientConfig::new(Arc::new(crypto));
  client_config.transport_config(Arc::new(transport));

  let remote = tokio::net::lookup_host((url.host.as_str(), url.port))
    .await
    .with_context(|| format!("resolving {}", url.host))?
    .next()
    .ok_or_else(|| anyhow!("{} has no address", url.host))?;
  let local: SocketAddr = match remote {
    SocketAddr::V4(_) => (Ipv4Addr::UNSPECIFIED, 0).into(),
    SocketAddr::V6(_) => (Ipv6Addr::UNSPECIFIED, 0).into(),
  };
  let endpoint = quinn::Endpoint::client(local)?;
  let connection = endpoint
    .connect_with(client_config, remote, &url.host)?
    .await
    .with_context(|| format!("connecting to {remote}"))?;
  Ok(TransportConnection::Quic(connection))
}

/// Sends CLIENT_SETUP and reads the relay's SETUP. Raw QUIC has no HTTP request to name
/// the relay, so AUTHORITY and PATH do.
async fn setup(connection: &TransportConnection, url: &RelayUrl) -> Result<ControlStreamHandler> {
  let options = [
    SetupOption::new_authority(url.authority()),
    SetupOption::new_path(url.path.clone()),
    SetupOption::new_moqt_implementation(env!("CMCD_COLLECTOR_VERSION").to_string()),
  ]
  .into_iter()
  .map(|option| option.try_into())
  .collect::<Result<Vec<_>, _>>()
  .map_err(|e| anyhow!("building CLIENT_SETUP: {e:?}"))?;
  let mut send = connection.open_uni().await?;
  let setup = Setup::new(options)
    .serialize()
    .map_err(|e| anyhow!("serializing CLIENT_SETUP: {e:?}"))?;
  send
    .write_all(&setup)
    .await
    .map_err(|e| anyhow!("sending CLIENT_SETUP: {e:?}"))?;
  let recv = connection.accept_uni().await?;
  let mut control = ControlStreamHandler::new(send, recv);
  let server_setup = control
    .read_setup()
    .await
    .map_err(|code| anyhow::Error::new(code).context("no SETUP from the relay"))?;
  server_setup
    .validate_incoming(SetupSender::Server, connection.kind())
    .map_err(|code| anyhow::Error::new(code).context("invalid SETUP from the relay"))?;
  Ok(control)
}

#[cfg(test)]
mod tests {
  use super::*;
  use bytes::Bytes;
  use moqtail::model::common::tuple::Tuple;
  use moqtail::model::control::control_message::ControlMessage;

  #[test]
  fn backs_off_from_one_second_doubling_to_thirty() {
    let brief = Duration::from_secs(1);
    let mut delays = vec![];
    let mut delay = None;
    for _ in 0..7 {
      let next = next_delay(delay, brief);
      delays.push(next.as_secs());
      delay = Some(next);
    }
    assert_eq!(delays, [1, 2, 4, 8, 16, 30, 30]);
  }

  #[test]
  fn starts_over_after_a_long_connection() {
    let delay = next_delay(Some(Duration::from_secs(30)), Duration::from_secs(60));
    assert_eq!(delay, Duration::from_secs(1));
  }

  #[test]
  fn closes_with_the_protocol_error_that_failed_the_attempt() {
    let violation = anyhow::Error::new(TerminationCode::ProtocolViolation).context("answered");
    assert_eq!(close_code(&violation), TerminationCode::ProtocolViolation);
    assert_eq!(close_code(&anyhow!("timed out")), TerminationCode::NoError);
    let reset = anyhow::Error::new(TerminationCode::InternalError).context("unanswered");
    assert_eq!(close_code(&reset), TerminationCode::NoError);
  }

  /// More open CMCD tracks than QUIC's default of 100 concurrent unidirectional streams
  /// reach the collector over its one relay connection. Needs a relay:
  /// `CMCD_TEST_RELAY_URL=moqt://127.0.0.1:4433 cargo test -p cmcd-collector -- --ignored relay_route`.
  #[tokio::test]
  #[ignore = "needs a relay"]
  async fn relay_route_carries_more_open_tracks_than_the_quic_default() {
    use crate::config::parse_relay_url;
    use crate::sink::Sink;
    use moqtail::model::common::location::Location;
    use moqtail::model::common::tuple::TupleField;
    use moqtail::model::control::publish::Publish;
    use moqtail::model::data::constant::{ObjectForwardingPreference, ObjectStatus};
    use moqtail::model::data::object::Object;
    use moqtail::model::data::subgroup_header::SubgroupHeader;
    use moqtail::transport::data_stream_handler::{HeaderInfo, SendDataStream};
    use std::collections::HashSet;
    use tokio::sync::Mutex;

    const TRACKS: u64 = 150;
    let url =
      parse_relay_url(&std::env::var("CMCD_TEST_RELAY_URL").expect("CMCD_TEST_RELAY_URL")).unwrap();
    let namespace = format!("cmcd/relay/load-{}", std::process::id());

    // The collector side, as `main` runs it.
    let (sink, mut rows) = Sink::new(4 * TRACKS as usize);
    let collector = Arc::new(Collector {
      prefix: Tuple::from_utf8_path("cmcd"),
      max_publications: 8,
      sink,
    });
    let (stop, stopped) = watch::channel(());
    let name = url.authority().into();
    let subscriber = tokio::spawn(run(url.clone(), name, collector, 4096, stopped));
    tokio::time::sleep(Duration::from_secs(2)).await;

    // Players reporting through the relay, 50 per connection: each track keeps its data
    // stream open, as a player does until its next report starts a new group.
    const PER_CONNECTION: u64 = 50;
    let mut connections = vec![];
    let mut held = vec![];
    let publishing = async {
      for i in 0..TRACKS {
        if i % PER_CONNECTION == 0 {
          let connection = connect(&url, 16).await.unwrap();
          let control = setup(&connection, &url).await.unwrap();
          connections.push((connection, control));
        }
        let connection = &connections.last().unwrap().0;
        let alias = i % PER_CONNECTION + 1;
        let (send, recv) = connection.open_bi().await.unwrap();
        let mut request = ControlStreamHandler::new(send, recv);
        let publish = Publish::new(
          2 * (i % PER_CONNECTION),
          Tuple::from_utf8_path(&namespace),
          TupleField::from_utf8(&format!("p{i}")),
          alias,
          vec![],
          vec![],
        );
        request
          .send(&ControlMessage::Publish(Box::new(publish)))
          .await
          .unwrap();
        let answer = request.next_message().await.unwrap();
        assert!(
          matches!(answer, ControlMessage::RequestOk(_)),
          "PUBLISH {i}: {:?}",
          answer.get_type()
        );

        let header = SubgroupHeader::new_with_explicit_id(alias, 0, 0, Some(0), false, false, true);
        let stream = Arc::new(Mutex::new(connection.open_uni().await.unwrap()));
        let mut data = SendDataStream::new(stream, HeaderInfo::Subgroup { header })
          .await
          .unwrap();
        let report = format!(r#"[{{"t":1,"data":{{"v":2,"e":"t","sid":"p{i}"}}}}]"#);
        let object = Object {
          track_alias: alias,
          location: Location::new(0, 0),
          publisher_priority: 0,
          forwarding_preference: ObjectForwardingPreference::Subgroup,
          subgroup_id: Some(0),
          status: ObjectStatus::Normal,
          properties: None,
          payload: Some(Bytes::from(report)),
        };
        data.send_object(&object, None).await.unwrap();
        held.push((request, data));
      }
    };
    tokio::time::timeout(Duration::from_secs(30), publishing)
      .await
      .expect("publishing the tracks timed out");

    let mut players = HashSet::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while players.len() < TRACKS as usize {
      match tokio::time::timeout_at(deadline, rows.recv()).await {
        Ok(Some(row)) => {
          players.insert(row.player);
        }
        _ => break,
      }
    }
    stop.send(()).unwrap();
    let _ = subscriber.await;
    for (connection, _) in &connections {
      connection.close(TerminationCode::NoError.to_u32(), b"done");
    }
    assert_eq!(
      players.len(),
      TRACKS as usize,
      "tracks whose report reached the collector"
    );
  }

  #[test]
  fn subscribes_to_the_tracks_under_the_prefix() {
    let prefix = Tuple::from_utf8_path("cmcd");
    let mut bytes: Bytes = subscribe_tracks(prefix.clone()).serialize().unwrap();
    let ControlMessage::SubscribeTracks(request) = ControlMessage::deserialize(&mut bytes).unwrap()
    else {
      panic!("not a SUBSCRIBE_TRACKS");
    };
    assert_eq!(
      (request.request_id, request.track_namespace_prefix),
      (0, prefix)
    );
  }
}
