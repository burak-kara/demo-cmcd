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

mod admission;
mod config;
mod json_lines;
mod record;
mod relay;
mod session;
mod sink;
#[cfg(test)]
mod test_support;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use clap::Parser;
use moqtail::model::control::constant::SUPPORTED_VERSIONS;
use moqtail::model::error::TerminationCode;
use moqtail::transport::connection::TransportConnection;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{Semaphore, oneshot, watch};
use tokio::task::{JoinError, JoinHandle};
use tokio::time::MissedTickBehavior;
use tracing::{debug, error, info, warn};
use tracing_subscriber::EnvFilter;
use wtransport::endpoint::{IncomingSessionFuture, SessionRequest};
use wtransport::quinn;

use crate::admission::{AddressPermit, Admission};
use crate::config::Cli;
use crate::session::Collector;
use crate::sink::Sink;

/// How long queued records may take to reach ClickHouse on shutdown.
const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

/// How often the certificate file is read, to serve a renewed certificate without a restart.
/// Let's Encrypt renews 30 days before expiry, so an hour is ample.
const CERTIFICATE_CHECK_INTERVAL: Duration = Duration::from_secs(3600);

/// Sessions refused for their `Origin` (`--allowed-origin`).
static FOREIGN_ORIGIN: LogThrottle = LogThrottle::new();

/// Connections refused for their address's limit (`--max-connections-per-address`).
static ADDRESS_LIMIT: LogThrottle = LogThrottle::new();

/// How long a connection may take to be admitted (`Admission::timeout`). A browser sends its
/// WebTransport request right after the handshake.
const ADMISSION_TIMEOUT: Duration = Duration::from_secs(10);

/// Shortest time between two lines of one [`LogThrottle`].
const LOG_INTERVAL: Duration = Duration::from_secs(10);

/// Rate-limits one warning, so that a stream of bad reports cannot flood the log while every
/// occurrence is still counted.
pub(crate) struct LogThrottle {
  /// Occurrences not yet logged, and when the last line was logged.
  state: Mutex<(u64, Option<Instant>)>,
}

impl LogThrottle {
  pub const fn new() -> Self {
    Self {
      state: Mutex::new((0, None)),
    }
  }

  /// Counts one occurrence. Returns the occurrences since the last line when this one
  /// should be logged: the first, then at most one per [`LOG_INTERVAL`].
  pub fn hit(&self) -> Option<u64> {
    self.hit_at(Instant::now())
  }

  fn hit_at(&self, now: Instant) -> Option<u64> {
    let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
    let (count, last) = &mut *state;
    *count += 1;
    if last.is_some_and(|at| now.duration_since(at) < LOG_INTERVAL) {
      return None;
    }
    *last = Some(now);
    Some(std::mem::take(count))
  }
}

#[tokio::main]
async fn main() -> Result<()> {
  let cli = Cli::parse();
  let logs = tracing_subscriber::fmt()
    .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()));
  // With --stdout, one thread writes every line, records and logs.
  let mut stdout = None;
  if cli.stdout {
    let (output, failure) =
      json_lines::Output::start(std::io::stdout()).context("starting the stdout thread")?;
    logs
      .event_format(json_lines::AppLines)
      .with_writer(output.clone())
      .init();
    stdout = Some((output, failure));
  } else {
    logs.init();
  }

  let (sink, rows) = Sink::new(sink::QUEUE_CAPACITY);
  let (stop_writer, shutdown) = oneshot::channel();
  let mut stdout_failure = None;
  let (writer, destination) = if let Some((output, failure)) = stdout {
    stdout_failure = Some(failure);
    let writer = tokio::spawn(json_lines::run_writer(output, rows, shutdown));
    (writer, "stdout as JSON lines".to_string())
  } else {
    let password = std::env::var("CMCD_CLICKHOUSE_PASSWORD").unwrap_or_default();
    let server = clickhouse::Client::default()
      .with_url(&cli.clickhouse_url)
      .with_user(&cli.clickhouse_user)
      .with_password(password);
    sink::apply_schema(&server)
      .await
      .with_context(|| format!("applying the schema on {}", cli.clickhouse_url))?;
    let writer = tokio::spawn(sink::run_writer(
      server.with_database(sink::DATABASE),
      rows,
      shutdown,
    ));
    (writer, cli.clickhouse_url.clone())
  };

  // The player route's endpoint and its loaded certificate; none when relay only.
  let mut listener = if cli.relay_only {
    None
  } else {
    Some(cli.endpoint().await.context("starting the QUIC endpoint")?)
  };
  let mut certificate_check = tokio::time::interval(CERTIFICATE_CHECK_INTERVAL);
  certificate_check.set_missed_tick_behavior(MissedTickBehavior::Delay);
  certificate_check.tick().await;
  let collector = Arc::new(Collector {
    prefix: cli.namespace_prefix.clone(),
    max_publications: cli.max_publications as usize,
    sink,
  });
  let (stop_relay, relay_stop) = watch::channel(());
  let mut relay = cli
    .relay_url
    .clone()
    .zip(cli.relay_name())
    .map(|(url, name)| {
      tokio::spawn(relay::run(
        url,
        name.into(),
        collector.clone(),
        cli.relay_max_publications as usize,
        relay_stop,
      ))
    });
  let connections = Arc::new(Semaphore::new(cli.max_connections));
  let admission = Admission::new(
    cli.allowed_origins.clone(),
    cli.max_connections_per_address as usize,
    ADMISSION_TIMEOUT,
  );
  let transports = if cli.allowed_origins.is_empty() {
    "WebTransport https://, raw QUIC moqt://".to_string()
  } else {
    format!(
      "WebTransport https:// from {}",
      cli.allowed_origins.join(", ")
    )
  };
  let mut sigterm = signal(SignalKind::terminate()).context("installing the SIGTERM handler")?;
  info!(
    "{} {}, namespace prefix {}, writing to {}{}",
    env!("CMCD_COLLECTOR_VERSION"),
    match listener {
      Some(_) => format!("listening on UDP port {} ({transports})", cli.port),
      None => "relay only, no listening port".to_string(),
    },
    cli.namespace_prefix.to_utf8_path(),
    destination,
    cli
      .relay_url
      .as_ref()
      .zip(cli.relay_name())
      .map(|(url, name)| format!(", subscribing to relay {url} (relay column {name:?})"))
      .unwrap_or_default(),
  );

  // Set when the relay task or the stdout thread ends on its own: both run until shutdown.
  let mut failure = None;
  loop {
    tokio::select! {
      _ = tokio::signal::ctrl_c() => break,
      _ = sigterm.recv() => break,
      _ = certificate_check.tick() => {
        if let Some((endpoint, certificate)) = &mut listener {
          cli.reload_certificate(endpoint, certificate).await;
        }
      }
      ended = relay_ended(relay.as_mut()) => {
        relay = None;
        let e = match ended {
          Ok(()) => anyhow::anyhow!("the relay subscription stopped"),
          Err(e) => anyhow::Error::new(e).context("the relay subscription failed"),
        };
        error!("{e:#}, exiting");
        failure = Some(e);
        break;
      }
      // The stdout thread reported the error on stderr; nothing can be logged any more.
      ended = stdout_failed(stdout_failure.as_mut()) => {
        failure = Some(match ended {
          Ok(e) => anyhow::Error::new(e).context("writing to stdout"),
          Err(_) => anyhow::anyhow!("the stdout thread stopped"),
        });
        break;
      }
      incoming = accept_next(listener.as_ref().map(|(endpoint, _)| endpoint)) => {
        let Some(incoming) = incoming else { break };
        let Ok(permit) = connections.clone().try_acquire_owned() else {
          warn!(remote = %incoming.remote_address(), "connection limit reached, refusing");
          incoming.refuse();
          continue;
        };
        let collector = collector.clone();
        let admission = admission.clone();
        tokio::spawn(async move {
          if let Err(e) = accept(incoming, collector, &admission).await {
            debug!("connection failed: {e:#}");
          }
          drop(permit);
        });
      }
    }
  }

  info!("shutting down");
  if let Some((endpoint, _)) = &listener {
    endpoint.close(0u32.into(), b"collector shutting down");
  }
  let _ = stop_relay.send(());
  if let Some(relay) = relay {
    let _ = relay.await;
  }
  let _ = stop_writer.send(());
  match tokio::time::timeout(SHUTDOWN_FLUSH_TIMEOUT, writer).await {
    Ok(Ok(())) => {}
    Ok(Err(e)) => error!("record writer failed, queued CMCD records dropped: {e}"),
    Err(_) => {
      warn!("queued CMCD records not written within {SHUTDOWN_FLUSH_TIMEOUT:?}, dropped")
    }
  }
  failure.map_or(Ok(()), Err)
}

/// The stdout thread's failure. Without `--stdout`, never ready.
async fn stdout_failed(
  failure: Option<&mut oneshot::Receiver<std::io::Error>>,
) -> Result<std::io::Error, oneshot::error::RecvError> {
  match failure {
    Some(failure) => failure.await,
    None => std::future::pending().await,
  }
}

/// The relay task's end. Without a relay, never ready.
async fn relay_ended(relay: Option<&mut JoinHandle<()>>) -> Result<(), JoinError> {
  match relay {
    Some(relay) => relay.await,
    None => std::future::pending().await,
  }
}

/// The next incoming connection, `None` once the endpoint is closed. Without an endpoint
/// (relay only), never ready.
async fn accept_next(endpoint: Option<&quinn::Endpoint>) -> Option<quinn::Incoming> {
  match endpoint {
    Some(endpoint) => endpoint.accept().await,
    None => std::future::pending().await,
  }
}

/// Admits a connection (below), within the admission timeout, then serves it.
async fn accept(
  incoming: quinn::Incoming,
  collector: Arc<Collector>,
  admission: &Arc<Admission>,
) -> Result<()> {
  let timeout = admission.timeout();
  let (connection, _permit) = tokio::time::timeout(timeout, admit(incoming, admission))
    .await
    .map_err(|_| anyhow::anyhow!("not admitted within {timeout:?}"))??;
  session::serve(connection, collector).await;
  Ok(())
}

/// Demultiplexes a connection by its ALPN: `h3` is WebTransport, anything else a MOQT
/// version over raw QUIC (offered only without `--allowed-origin`, `config::alpn_protocols`).
/// Once the handshake is done, admits it under its address's limit.
async fn admit(
  incoming: quinn::Incoming,
  admission: &Arc<Admission>,
) -> Result<(TransportConnection, AddressPermit)> {
  let mut connecting = incoming.accept()?;
  let protocol = connecting
    .handshake_data()
    .await?
    .downcast::<quinn::crypto::rustls::HandshakeData>()
    .ok()
    .and_then(|data| data.protocol);
  match protocol.as_deref() {
    Some(b"h3") => {
      let request = IncomingSessionFuture::with_quic_connecting(connecting).await?;
      accept_webtransport(request, admission).await
    }
    Some(_) => {
      let connection = connecting.await?;
      let Some(permit) = admission.admit(connection.remote_address().ip()) else {
        refused_for_address(connection.remote_address());
        // Draft-22 §16.11.1 has no code for overload.
        let code = TerminationCode::InternalError.to_u32();
        connection.close(code.into(), b"too many connections from this address");
        anyhow::bail!("address limit reached");
      };
      Ok((TransportConnection::Quic(connection), permit))
    }
    None => anyhow::bail!("no ALPN protocol negotiated"),
  }
}

fn refused_for_address(remote: SocketAddr) {
  if let Some(count) = ADDRESS_LIMIT.hit() {
    warn!(%remote, count, "connection limit per address reached, refusing");
  }
}

/// Refuses a page of an origin not allowed (403), then a connection over its address's limit
/// (429), then picks the MOQT version from the client's `wt-available-protocols` header.
async fn accept_webtransport(
  request: SessionRequest,
  admission: &Arc<Admission>,
) -> Result<(TransportConnection, AddressPermit)> {
  if !admission.origin_allowed(request.origin()) {
    let origin = request.origin().unwrap_or("(none)").to_string();
    if let Some(count) = FOREIGN_ORIGIN.hit() {
      warn!(
        origin,
        remote = %request.remote_address(),
        count,
        "WebTransport session from an origin not allowed, refused"
      );
    }
    request.forbidden().await;
    anyhow::bail!("origin {origin} not allowed");
  }
  let Some(permit) = admission.admit(request.remote_address().ip()) else {
    refused_for_address(request.remote_address());
    request.too_many_requests().await;
    anyhow::bail!("address limit reached");
  };
  let offered: Vec<String> = request
    .headers()
    .get("wt-available-protocols")
    .map(|s| s.split(',').map(|p| p.trim().to_string()).collect())
    .unwrap_or_default();
  let Some(version) = select_version(&offered) else {
    request.forbidden().await;
    anyhow::bail!("no supported MOQT version offered: {offered:?}");
  };
  let headers = HashMap::from([("wt-protocol".to_string(), format!("\"{version}\""))]);
  let connection = request.accept_with_headers(headers).await?;
  Ok((TransportConnection::WebTransport(connection), permit))
}

/// The first supported version the client offers. Offered protocols are quoted strings.
fn select_version(offered: &[impl AsRef<str>]) -> Option<&'static str> {
  SUPPORTED_VERSIONS
    .split(',')
    .map(str::trim)
    .find(|v| offered.iter().any(|p| p.as_ref() == format!("\"{v}\"")))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[tokio::test]
  async fn reports_how_the_relay_task_ended() {
    let mut finished = tokio::spawn(async {});
    assert!(relay_ended(Some(&mut finished)).await.is_ok());
    let mut panicked = tokio::spawn(async { panic!("relay task panic") });
    assert!(
      relay_ended(Some(&mut panicked))
        .await
        .unwrap_err()
        .is_panic()
    );
  }

  #[tokio::test]
  async fn without_a_relay_never_reports_an_end() {
    let waited = tokio::time::timeout(Duration::from_millis(50), relay_ended(None)).await;
    assert!(waited.is_err());
  }

  #[test]
  fn logs_at_most_once_per_interval_with_the_count_since() {
    let throttle = LogThrottle::new();
    let start = Instant::now();
    assert_eq!(throttle.hit_at(start), Some(1));
    for _ in 0..5 {
      assert_eq!(throttle.hit_at(start + Duration::from_secs(1)), None);
    }
    assert_eq!(throttle.hit_at(start + LOG_INTERVAL), Some(6));
    // A later incident is logged at once, however many came before.
    assert_eq!(throttle.hit_at(start + LOG_INTERVAL * 5), Some(1));
  }

  /// Opens a WebTransport session with `origin` (none when `None`) to a server that runs
  /// [`accept_webtransport`] with `allowed`. Returns whether the client got the session.
  async fn session_with_origin(allowed: &[&str], origin: Option<&str>) -> bool {
    use crate::test_support::webtransport_connect;
    use wtransport::{Endpoint, Identity, ServerConfig};

    let identity = Identity::self_signed(["localhost"]).unwrap();
    let hash = identity.certificate_chain().as_slice()[0].hash();
    let server = Endpoint::server(
      ServerConfig::builder()
        .with_bind_default(0)
        .with_identity(identity)
        .build(),
    )
    .unwrap();
    let port = server.local_addr().unwrap().port();
    let admission = Admission::new(
      allowed.iter().map(|a| a.to_string()).collect(),
      1,
      ADMISSION_TIMEOUT,
    );
    let serving = tokio::spawn(async move {
      let request = server.accept().await.await.unwrap();
      // Keeps an accepted session open until the client has seen it.
      let connection = accept_webtransport(request, &admission).await;
      tokio::time::sleep(Duration::from_millis(200)).await;
      connection.is_ok()
    });

    let connected = webtransport_connect(port, &hash, origin).await;
    let served = serving.await.unwrap();
    assert_eq!(
      connected.is_ok(),
      served,
      "client and server disagree: {connected:?}"
    );
    served
  }

  #[tokio::test]
  async fn refuses_a_session_from_an_origin_not_allowed() {
    let allowed = ["https://cmcd.example"];
    assert!(session_with_origin(&allowed, Some("https://cmcd.example")).await);
    assert!(!session_with_origin(&allowed, Some("https://other.example")).await);
    assert!(!session_with_origin(&allowed, None).await);
    assert!(session_with_origin(&[], Some("https://other.example")).await);
    assert!(session_with_origin(&[], None).await);
  }

  /// Whether `connection` stays open for a moment, or else the application code it was closed
  /// with.
  async fn stays_open(connection: &quinn::Connection) -> Result<(), Option<quinn::VarInt>> {
    match tokio::time::timeout(Duration::from_millis(300), connection.closed()).await {
      Err(_) => Ok(()),
      Ok(quinn::ConnectionError::ApplicationClosed(close)) => Err(Some(close.error_code)),
      Ok(_) => Err(None),
    }
  }

  #[tokio::test]
  async fn serves_at_most_the_limit_per_address_once_handshaken() {
    use crate::test_support::{CertificateFiles, identity, raw_quic_connect};

    let files = CertificateFiles::new("per-address");
    let identity = identity();
    files.store(&identity, &identity).await;
    let cli = files.cli_with(&["--max-connections-per-address", "2"]);
    let (endpoint, _) = cli.endpoint().await.unwrap();
    let port = endpoint.local_addr().unwrap().port();
    let (sink, _rows) = Sink::new(8);
    let collector = Arc::new(Collector {
      prefix: cli.namespace_prefix.clone(),
      max_publications: 16,
      sink,
    });
    let admission = Admission::new(
      vec![],
      cli.max_connections_per_address as usize,
      ADMISSION_TIMEOUT,
    );
    let serving = tokio::spawn(async move {
      while let Some(incoming) = endpoint.accept().await {
        let (collector, admission) = (collector.clone(), admission.clone());
        tokio::spawn(async move { accept(incoming, collector, &admission).await });
      }
    });

    let first = raw_quic_connect(port, &identity).await.unwrap();
    let second = raw_quic_connect(port, &identity).await.unwrap();
    let third = raw_quic_connect(port, &identity).await.unwrap();
    assert_eq!(stays_open(&first).await, Ok(()));
    assert_eq!(stays_open(&second).await, Ok(()));
    let internal_error = TerminationCode::InternalError.to_u32().into();
    assert_eq!(stays_open(&third).await, Err(Some(internal_error)));

    // A closed connection gives its share back.
    first.close(0u32.into(), b"done");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let fourth = raw_quic_connect(port, &identity).await.unwrap();
    assert_eq!(stays_open(&fourth).await, Ok(()));
    assert_eq!(stays_open(&second).await, Ok(()));
    serving.abort();
  }

  #[tokio::test]
  async fn answers_429_to_a_webtransport_session_over_the_limit() {
    use crate::test_support::{CertificateFiles, identity, webtransport_connect};
    use wtransport::error::ConnectingError;

    let files = CertificateFiles::new("per-address-wt");
    let identity = identity();
    files.store(&identity, &identity).await;
    let hash = identity.certificate_chain().as_slice()[0].hash();
    let cli = files.cli_with(&["--max-connections-per-address", "1"]);
    let (endpoint, _) = cli.endpoint().await.unwrap();
    let port = endpoint.local_addr().unwrap().port();
    let (sink, _rows) = Sink::new(8);
    let collector = Arc::new(Collector {
      prefix: cli.namespace_prefix.clone(),
      max_publications: 16,
      sink,
    });
    let admission = Admission::new(vec![], 1, ADMISSION_TIMEOUT);
    let serving = tokio::spawn(async move {
      while let Some(incoming) = endpoint.accept().await {
        let (collector, admission) = (collector.clone(), admission.clone());
        tokio::spawn(async move { accept(incoming, collector, &admission).await });
      }
    });

    let _first = webtransport_connect(port, &hash, None).await.unwrap();
    let second = webtransport_connect(port, &hash, None).await;
    assert!(
      matches!(second, Err(ConnectingError::SessionRejected)),
      "{second:?}"
    );
    serving.abort();
  }

  #[tokio::test]
  async fn closes_a_connection_that_sends_no_webtransport_request() {
    use crate::test_support::{CertificateFiles, identity, quic_connect};

    let files = CertificateFiles::new("stalled");
    let identity = identity();
    files.store(&identity, &identity).await;
    let cli = files.cli();
    let (endpoint, _) = cli.endpoint().await.unwrap();
    let port = endpoint.local_addr().unwrap().port();
    let (sink, _rows) = Sink::new(8);
    let collector = Arc::new(Collector {
      prefix: cli.namespace_prefix.clone(),
      max_publications: 16,
      sink,
    });
    let admission = Admission::new(vec![], 4, Duration::from_millis(300));
    let accepted = tokio::spawn(async move {
      let incoming = endpoint.accept().await.unwrap();
      accept(incoming, collector, &admission).await
    });

    // The handshake completes; then the client only acknowledges the keep-alives.
    let stalled = quic_connect(port, &identity, vec![b"h3".to_vec()])
      .await
      .unwrap();
    let error = tokio::time::timeout(Duration::from_secs(5), accepted)
      .await
      .expect("the collector gives up on the request")
      .unwrap()
      .unwrap_err();
    assert!(error.to_string().contains("not admitted within"), "{error}");
    tokio::time::timeout(Duration::from_secs(5), stalled.closed())
      .await
      .expect("the collector closes the connection");
  }

  #[test]
  fn selects_a_quoted_supported_version() {
    let supported = SUPPORTED_VERSIONS.split(',').next().unwrap().trim();
    let quoted = format!("\"{supported}\"");
    assert_eq!(select_version(&["\"moqt-0\"", &quoted]), Some(supported));
    assert_eq!(select_version(&[supported]), None);
    assert_eq!(select_version(&[""; 0]), None);
  }
}
