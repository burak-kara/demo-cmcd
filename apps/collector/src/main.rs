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

mod config;
mod record;
mod relay;
mod session;
mod sink;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use clap::Parser;
use moqtail::model::control::constant::SUPPORTED_VERSIONS;
use moqtail::transport::connection::TransportConnection;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{Semaphore, oneshot, watch};
use tokio::time::MissedTickBehavior;
use tracing::{debug, error, info, warn};
use tracing_subscriber::EnvFilter;
use wtransport::endpoint::{IncomingSessionFuture, SessionRequest};
use wtransport::quinn;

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
  tracing_subscriber::fmt()
    .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
    .init();
  let cli = Cli::parse();

  let password = std::env::var("CMCD_CLICKHOUSE_PASSWORD").unwrap_or_default();
  let server = clickhouse::Client::default()
    .with_url(&cli.clickhouse_url)
    .with_user(&cli.clickhouse_user)
    .with_password(password);
  sink::apply_schema(&server)
    .await
    .with_context(|| format!("applying the schema on {}", cli.clickhouse_url))?;
  let (sink, rows) = Sink::new(sink::QUEUE_CAPACITY);
  let (stop_writer, shutdown) = oneshot::channel();
  let writer = tokio::spawn(sink::run_writer(
    server.with_database(sink::DATABASE),
    rows,
    shutdown,
  ));

  let (endpoint, mut certificate) = cli.endpoint().await.context("starting the QUIC endpoint")?;
  let mut certificate_check = tokio::time::interval(CERTIFICATE_CHECK_INTERVAL);
  certificate_check.set_missed_tick_behavior(MissedTickBehavior::Delay);
  certificate_check.tick().await;
  let collector = Arc::new(Collector {
    prefix: cli.namespace_prefix.clone(),
    max_publications: cli.max_publications as usize,
    sink,
  });
  let (stop_relay, relay_stop) = watch::channel(());
  let relay = cli.relay_url.clone().map(|url| {
    tokio::spawn(relay::run(
      url,
      collector.clone(),
      cli.relay_max_publications as usize,
      relay_stop,
    ))
  });
  let connections = Arc::new(Semaphore::new(cli.max_connections));
  let allowed_origins: Arc<[String]> = cli.allowed_origins.clone().into();
  let transports = if allowed_origins.is_empty() {
    "WebTransport https://, raw QUIC moqt://".to_string()
  } else {
    format!("WebTransport https:// from {}", allowed_origins.join(", "))
  };
  let mut sigterm = signal(SignalKind::terminate()).context("installing the SIGTERM handler")?;
  info!(
    "{} listening on UDP port {} ({transports}), namespace prefix {}, storing in {}{}",
    env!("CMCD_COLLECTOR_VERSION"),
    cli.port,
    cli.namespace_prefix.to_utf8_path(),
    cli.clickhouse_url,
    cli
      .relay_url
      .as_ref()
      .map(|url| format!(", subscribing to relay {url}"))
      .unwrap_or_default(),
  );

  loop {
    tokio::select! {
      _ = tokio::signal::ctrl_c() => break,
      _ = sigterm.recv() => break,
      _ = certificate_check.tick() => cli.reload_certificate(&endpoint, &mut certificate).await,
      incoming = endpoint.accept() => {
        let Some(incoming) = incoming else { break };
        let Ok(permit) = connections.clone().try_acquire_owned() else {
          warn!(remote = %incoming.remote_address(), "connection limit reached, refusing");
          incoming.refuse();
          continue;
        };
        let collector = collector.clone();
        let allowed_origins = allowed_origins.clone();
        tokio::spawn(async move {
          if let Err(e) = accept(incoming, collector, &allowed_origins).await {
            debug!("connection failed: {e:#}");
          }
          drop(permit);
        });
      }
    }
  }

  info!("shutting down");
  endpoint.close(0u32.into(), b"collector shutting down");
  let _ = stop_relay.send(());
  if let Some(relay) = relay {
    let _ = relay.await;
  }
  let _ = stop_writer.send(());
  match tokio::time::timeout(SHUTDOWN_FLUSH_TIMEOUT, writer).await {
    Ok(Ok(())) => {}
    Ok(Err(e)) => error!("ClickHouse writer failed, queued CMCD records dropped: {e}"),
    Err(_) => {
      warn!("queued CMCD records not written within {SHUTDOWN_FLUSH_TIMEOUT:?}, dropped")
    }
  }
  Ok(())
}

/// Demultiplexes a connection by its ALPN: `h3` is WebTransport, anything else a MOQT
/// version over raw QUIC (offered only without `--allowed-origin`, `config::alpn_protocols`).
/// Then serves it.
async fn accept(
  incoming: quinn::Incoming,
  collector: Arc<Collector>,
  allowed_origins: &[String],
) -> Result<()> {
  let mut connecting = incoming.accept()?;
  let protocol = connecting
    .handshake_data()
    .await?
    .downcast::<quinn::crypto::rustls::HandshakeData>()
    .ok()
    .and_then(|data| data.protocol);
  let connection = match protocol.as_deref() {
    Some(b"h3") => {
      let request = IncomingSessionFuture::with_quic_connecting(connecting).await?;
      accept_webtransport(request, allowed_origins).await?
    }
    Some(_) => TransportConnection::Quic(connecting.await?),
    None => anyhow::bail!("no ALPN protocol negotiated"),
  };
  session::serve(connection, collector).await;
  Ok(())
}

/// Refuses a page of an origin not allowed (403), then picks the MOQT version from the
/// client's `wt-available-protocols` header.
async fn accept_webtransport(
  request: SessionRequest,
  allowed_origins: &[String],
) -> Result<TransportConnection> {
  if !origin_allowed(allowed_origins, request.origin()) {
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
  Ok(TransportConnection::WebTransport(
    request.accept_with_headers(headers).await?,
  ))
}

/// Every origin is allowed when none is listed; else only a listed one, and a request without
/// `Origin` (not from a browser) is refused.
fn origin_allowed(allowed: &[String], origin: Option<&str>) -> bool {
  allowed.is_empty() || origin.is_some_and(|origin| allowed.iter().any(|a| a == origin))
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

  #[test]
  fn allows_every_origin_unless_some_are_listed() {
    assert!(origin_allowed(&[], None));
    assert!(origin_allowed(&[], Some("https://other.example")));
    let allowed = ["https://cmcd.example".to_string()];
    assert!(origin_allowed(&allowed, Some("https://cmcd.example")));
    assert!(!origin_allowed(&allowed, Some("https://other.example")));
    assert!(!origin_allowed(
      &allowed,
      Some("https://cmcd.example.other.example")
    ));
    assert!(!origin_allowed(&allowed, None));
  }

  /// Opens a WebTransport session with `origin` (none when `None`) to a server that runs
  /// [`accept_webtransport`] with `allowed`. Returns whether the client got the session.
  async fn session_with_origin(allowed: &[&str], origin: Option<&str>) -> bool {
    use wtransport::{ClientConfig, Endpoint, Identity, ServerConfig, endpoint::ConnectOptions};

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
    let allowed: Vec<String> = allowed.iter().map(|a| a.to_string()).collect();
    let serving = tokio::spawn(async move {
      let request = server.accept().await.await.unwrap();
      // Keeps an accepted session open until the client has seen it.
      let connection = accept_webtransport(request, &allowed).await;
      tokio::time::sleep(Duration::from_millis(200)).await;
      connection.is_ok()
    });

    let version = SUPPORTED_VERSIONS.split(',').next().unwrap().trim();
    let mut options = ConnectOptions::builder(format!("https://localhost:{port}/"))
      .add_header("wt-available-protocols", format!("\"{version}\""));
    if let Some(origin) = origin {
      options = options.add_header("origin", origin);
    }
    let client = Endpoint::client(
      ClientConfig::builder()
        .with_bind_default()
        .with_server_certificate_hashes([hash])
        .build(),
    )
    .unwrap();
    let connected = client.connect(options.build()).await;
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

  #[test]
  fn selects_a_quoted_supported_version() {
    let supported = SUPPORTED_VERSIONS.split(',').next().unwrap().trim();
    let quoted = format!("\"{supported}\"");
    assert_eq!(select_version(&["\"moqt-0\"", &quoted]), Some(supported));
    assert_eq!(select_version(&[supported]), None);
    assert_eq!(select_version(&[""; 0]), None);
  }
}
