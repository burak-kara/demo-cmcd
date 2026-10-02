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
//! (draft-ietf-moq-transport-18). A pushed PUBLISH is served like a player's.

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

use crate::config::RelayUrl;
use crate::record::Target;
use crate::session::{self, Collector, PublicationLimit};

/// How long connecting, SETUP and the SUBSCRIBE_TRACKS answer may take together.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Reconnection delays: the first, the longest, and how long a connection must have
/// lasted for the next delay to start over from the first.
const MIN_DELAY: Duration = Duration::from_secs(1);
const MAX_DELAY: Duration = Duration::from_secs(30);
const STABLE_FOR: Duration = Duration::from_secs(60);

/// Subscribes to the CMCD tracks on `url` and stores their records, reconnecting until
/// `stop` is sent to. Never returns an error: a relay that is down or restarting is retried.
pub async fn run(
  url: RelayUrl,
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
              connection.close(0, b"collector shutting down");
              return;
            }
            _ = session::serve_publications(&connection, collector.clone(), Target::Relay, limit) => {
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
/// it open, and every retry would leave one behind.
async fn subscribe(
  url: &RelayUrl,
  prefix: &Tuple,
  limit: usize,
) -> Result<(TransportConnection, ControlStreamHandler)> {
  let connection = connect(url, limit).await?;
  match setup_and_subscribe(&connection, url, prefix).await {
    Ok((control, request)) => {
      tokio::spawn(session::read_control(control));
      Ok((connection, request))
    }
    Err(e) => {
      connection.close(TerminationCode::NoError.to_u32(), b"subscription failed");
      Err(e)
    }
  }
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
    Ok(other) => bail!("SUBSCRIBE_TRACKS answered with {:?}", other.get_type()),
    Err(e) => bail!("SUBSCRIBE_TRACKS unanswered: {e:?}"),
  }
}

/// Reads the subscription's request stream until it ends, and says why.
async fn watch_subscription(mut request: ControlStreamHandler) -> String {
  loop {
    match request.next_message().await {
      Ok(ControlMessage::PublishBlocked(blocked)) => warn!(
        namespace = %blocked.track_namespace_suffix.to_utf8_path(),
        "the relay holds back a CMCD track: it may push no more at once"
      ),
      Ok(other) => debug!(message = ?other.get_type(), "subscription message ignored"),
      Err(e) => return format!("subscription stream ended: {e:?}"),
    }
  }
}

/// A raw QUIC connection to the relay. Its ALPN is the MOQT version, as the relay
/// expects of raw QUIC, and it accepts `limit` request streams: one per pushed PUBLISH.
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
    .map_err(|code| anyhow!("no SETUP from the relay: {code:?}"))?;
  server_setup
    .validate_incoming(SetupSender::Server, connection.kind())
    .map_err(|code| anyhow!("invalid SETUP from the relay: {code:?}"))?;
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
