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
  /// ClickHouse HTTP interface. The password is read from `CMCD_CLICKHOUSE_PASSWORD`,
  /// so it never shows in the process list
  #[arg(long, default_value = "http://localhost:8123")]
  pub clickhouse_url: String,
  #[arg(long, default_value = "default")]
  pub clickhouse_user: String,
  /// Connections served at once; more are refused
  #[arg(long, default_value_t = 10_000)]
  pub max_connections: usize,
  /// PUBLISH requests accepted per connection
  #[arg(long, default_value_t = 16, value_parser = clap::value_parser!(u64).range(1..=1024))]
  pub max_publications: u64,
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
  fn rejects_an_empty_prefix() {
    for prefix in ["", "/"] {
      let cli = Cli::try_parse_from(["cmcd-collector", "--namespace-prefix", prefix]);
      assert!(cli.is_err(), "prefix {prefix:?} must be rejected");
    }
    let cli = Cli::try_parse_from(["cmcd-collector"]).unwrap();
    assert_eq!(cli.namespace_prefix, Tuple::from_utf8_path("cmcd"));
  }
}
