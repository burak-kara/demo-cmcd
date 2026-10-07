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

use std::net::{Ipv6Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use clap::Parser;
use moqtail::model::common::tuple::Tuple;
use moqtail::model::control::constant::SUPPORTED_VERSIONS;
use socket2::{Domain, Socket, Type};
use wtransport::Identity;
use wtransport::quinn::{self, TransportConfig};

/// Accepts the CMCD tracks that players publish to it and stores their records in
/// ClickHouse (draft-wilaw-moq-cmcd-event-timeline). A publisher points players here
/// with the `connectionUri` of its catalog's CMCD publish track (MSF-01 §5.2.36).
#[derive(Parser, Debug)]
#[command(version)]
pub struct Cli {
  /// UDP port for WebTransport and raw QUIC, on all interfaces
  #[arg(long, default_value_t = 4443)]
  pub port: u16,
  #[arg(long, default_value = "cert/cert.pem")]
  pub cert_file: String,
  #[arg(long, default_value = "cert/key.pem")]
  pub key_file: String,
  /// Only tracks under this namespace prefix are accepted, e.g. `cmcd`
  #[arg(long, default_value = "cmcd", value_parser = parse_namespace_prefix)]
  pub namespace_prefix: Tuple,
  /// ClickHouse HTTP interface, `http://` or `https://`. The password is read from
  /// `CMCD_CLICKHOUSE_PASSWORD`, so it never shows in the process list
  #[arg(long, default_value = "http://localhost:8123")]
  pub clickhouse_url: String,
  /// ClickHouse user, created by `deploy/clickhouse/users.sql`
  #[arg(long, default_value = "cmcd_writer")]
  pub clickhouse_user: String,
  /// Connections served at once; more are refused
  #[arg(long, default_value_t = 10_000)]
  pub max_connections: usize,
  /// PUBLISH requests accepted per player connection
  #[arg(long, default_value_t = 16, value_parser = clap::value_parser!(u64).range(1..=1024))]
  pub max_publications: u64,
  /// Relay to subscribe to (`moqt://host[:port]`): the CMCD tracks players publish there
  /// are stored too, as target `relay`. Without it, only players that connect here are
  /// stored
  #[arg(long, value_parser = parse_relay_url)]
  pub relay_url: Option<RelayUrl>,
  /// CMCD tracks the relay may push at once; each holds a request stream
  #[arg(long, default_value_t = 4096, value_parser = clap::value_parser!(u64).range(1..=65536))]
  pub relay_max_publications: u64,
}

/// A relay reached over raw QUIC, `moqt://host[:port][/path]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayUrl {
  /// The host name or IP address, without the brackets of an IPv6 address.
  pub host: String,
  pub port: u16,
  /// Path and query, sent in CLIENT_SETUP's PATH option; empty when the URL has none.
  pub path: String,
}

impl RelayUrl {
  /// `host:port`, as CLIENT_SETUP's AUTHORITY option carries it.
  pub fn authority(&self) -> String {
    if self.host.contains(':') {
      format!("[{}]:{}", self.host, self.port)
    } else {
      format!("{}:{}", self.host, self.port)
    }
  }
}

impl std::fmt::Display for RelayUrl {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(f, "moqt://{}{}", self.authority(), self.path)
  }
}

/// Parses `moqt://host[:port][/path]`. The collector dials raw QUIC only: a relay serves
/// it on the same port as WebTransport.
pub(crate) fn parse_relay_url(value: &str) -> Result<RelayUrl, String> {
  let rest = value
    .strip_prefix("moqt://")
    .ok_or("must start with moqt://")?;
  if rest.contains('#') {
    return Err("must not have a fragment".to_string());
  }
  let (authority, path) = rest.split_at(rest.find(['/', '?']).unwrap_or(rest.len()));
  let (host, port) = match authority.rsplit_once(':') {
    Some((host, port)) if !port.contains(']') => {
      let port = port.parse().map_err(|_| format!("invalid port {port:?}"))?;
      (host, port)
    }
    _ => (authority, 443),
  };
  let host = host.trim_start_matches('[').trim_end_matches(']');
  if host.is_empty() {
    return Err("must name a host".to_string());
  }
  Ok(RelayUrl {
    host: host.to_string(),
    port,
    path: path.to_string(),
  })
}

/// A namespace prefix must name at least one field: an empty one (`""`, `"/"`) would
/// accept every track.
fn parse_namespace_prefix(value: &str) -> Result<Tuple, String> {
  let prefix = Tuple::from_utf8_path(value);
  if prefix.fields.is_empty() {
    return Err("must name at least one namespace field, e.g. `cmcd`".to_string());
  }
  Ok(prefix)
}

/// How many unidirectional streams a peer with `publications` publications may have open at
/// once: up to two data streams per publication (a group's stream can still be open when the
/// next group's starts), its MOQT control stream, and over WebTransport the three HTTP/3 ones.
/// QUIC's default of 100 would let a relay carry the reports of only 99 viewers at a time.
pub fn uni_stream_limit(publications: u64) -> Result<quinn::VarInt> {
  Ok(quinn::VarInt::from_u64(
    publications.saturating_mul(2).saturating_add(4),
  )?)
}

impl Cli {
  /// A QUIC endpoint for both transports on one port: ALPN `h3` is WebTransport, a MOQT
  /// version string is raw QUIC (as the relay does).
  pub async fn endpoint(&self) -> Result<quinn::Endpoint> {
    let identity = Identity::load_pemfiles(&self.cert_file, &self.key_file).await?;
    let mut tls_config = wtransport::tls::server::build_default_tls_config(identity);
    for version in SUPPORTED_VERSIONS.replace(' ', "").split(',') {
      tls_config.alpn_protocols.push(version.as_bytes().to_vec());
    }
    let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls_config)?;

    let mut transport = TransportConfig::default();
    transport.keep_alive_interval(Some(Duration::from_secs(3)));
    transport.max_idle_timeout(Some(Duration::from_secs(10).try_into()?));
    // One request stream per publication; nothing else is accepted anyway.
    transport.max_concurrent_bidi_streams(quinn::VarInt::from_u64(self.max_publications)?);
    transport.max_concurrent_uni_streams(uni_stream_limit(self.max_publications)?);
    let mut server_config = quinn::ServerConfig::with_crypto(Arc::new(crypto));
    server_config.transport_config(Arc::new(transport));

    let runtime =
      quinn::default_runtime().ok_or_else(|| anyhow::anyhow!("no async runtime for QUIC"))?;
    Ok(quinn::Endpoint::new(
      quinn::EndpointConfig::default(),
      Some(server_config),
      bind_dual_stack(self.port)?,
      runtime,
    )?)
  }
}

/// Binds `[::]:port` with IPv4 mapped in, which the OS default does not guarantee.
fn bind_dual_stack(port: u16) -> Result<UdpSocket> {
  let socket = Socket::new(Domain::IPV6, Type::DGRAM, None)?;
  socket.set_only_v6(false)?;
  let addr: SocketAddr = (Ipv6Addr::UNSPECIFIED, port).into();
  socket.bind(&addr.into())?;
  socket.set_nonblocking(true)?;
  Ok(socket.into())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn allows_two_data_streams_per_publication_and_the_control_streams() {
    assert_eq!(uni_stream_limit(4096).unwrap().into_inner(), 8196);
    assert_eq!(uni_stream_limit(0).unwrap().into_inner(), 4);
  }

  #[test]
  fn logs_in_as_a_user_that_users_sql_creates() {
    const USERS: &str = include_str!("../../../deploy/clickhouse/users.sql");
    let cli = Cli::try_parse_from(["cmcd-collector"]).unwrap();
    let created = format!("CREATE USER IF NOT EXISTS {} ", cli.clickhouse_user);
    assert!(
      USERS.contains(&created),
      "users.sql does not create {}",
      cli.clickhouse_user
    );
  }

  #[test]
  fn rejects_an_empty_prefix() {
    for prefix in ["", "/"] {
      let cli = Cli::try_parse_from(["cmcd-collector", "--namespace-prefix", prefix]);
      assert!(cli.is_err(), "prefix {prefix:?} must be rejected");
    }
    let cli = Cli::try_parse_from(["cmcd-collector"]).unwrap();
    assert_eq!(cli.namespace_prefix, Tuple::from_utf8_path("cmcd"));
  }

  fn relay(url: &str) -> Result<RelayUrl, String> {
    parse_relay_url(url)
  }

  #[test]
  fn parses_a_relay_url() {
    let url = relay("moqt://localhost:4433").unwrap();
    assert_eq!(
      (url.host.as_str(), url.port, url.path.as_str()),
      ("localhost", 4433, "")
    );
    assert_eq!(url.authority(), "localhost:4433");
    assert_eq!(url.to_string(), "moqt://localhost:4433");
  }

  #[test]
  fn a_relay_url_defaults_to_port_443_and_keeps_its_path() {
    let url = relay("moqt://relay.example/live?x=1").unwrap();
    assert_eq!(
      (url.host.as_str(), url.port, url.path.as_str()),
      ("relay.example", 443, "/live?x=1")
    );
  }

  #[test]
  fn a_relay_url_may_name_an_ipv6_host() {
    let url = relay("moqt://[::1]:4433").unwrap();
    assert_eq!((url.host.as_str(), url.port), ("::1", 4433));
    assert_eq!(url.authority(), "[::1]:4433");
  }

  #[test]
  fn rejects_relay_urls_it_cannot_dial() {
    for url in [
      "https://relay.example",
      "moqt://",
      "moqt://relay.example:port",
      "moqt://relay.example#x",
    ] {
      assert!(relay(url).is_err(), "{url:?} must be rejected");
    }
  }

  #[test]
  fn dials_no_relay_unless_asked() {
    let cli = Cli::try_parse_from(["cmcd-collector"]).unwrap();
    assert_eq!((cli.relay_url, cli.relay_max_publications), (None, 4096));
    let cli =
      Cli::try_parse_from(["cmcd-collector", "--relay-url", "moqt://localhost:4433"]).unwrap();
    assert_eq!(cli.relay_url.unwrap().port, 4433);
    for max in ["0", "65537"] {
      let cli = Cli::try_parse_from(["cmcd-collector", "--relay-max-publications", max]);
      assert!(
        cli.is_err(),
        "--relay-max-publications {max} must be rejected"
      );
    }
  }
}
