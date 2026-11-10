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

//! Certificates, collector endpoints and raw-QUIC clients for the tests.

use std::net::Ipv4Addr;
use std::sync::Arc;

use clap::Parser;
use moqtail::model::control::constant::SUPPORTED_VERSIONS;
use wtransport::endpoint::ConnectOptions;
use wtransport::error::ConnectingError;
use wtransport::quinn;
use wtransport::tls::Sha256Digest;
use wtransport::tls::rustls;
use wtransport::tls::rustls::pki_types::CertificateDer;
use wtransport::{ClientConfig, Connection, Endpoint, Identity};

use crate::config::Cli;

/// A directory of its own for one test's certificate files, removed when dropped.
pub struct CertificateFiles(pub std::path::PathBuf);

impl CertificateFiles {
  pub fn new(name: &str) -> Self {
    let dir = std::env::temp_dir().join(format!("cmcd-collector-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Self(dir)
  }

  /// Stores the certificate of `cert` and the key of `key`.
  pub async fn store(&self, cert: &Identity, key: &Identity) {
    cert
      .certificate_chain()
      .store_pemfile(self.0.join("cert.pem"))
      .await
      .unwrap();
    key
      .private_key()
      .store_secret_pemfile(self.0.join("key.pem"))
      .await
      .unwrap();
  }

  /// A `Cli` that reads these files, on a port the OS picks, with `args` added.
  pub fn cli_with(&self, args: &[&str]) -> Cli {
    let cert = self.0.join("cert.pem");
    let key = self.0.join("key.pem");
    let base = [
      "cmcd-collector",
      "--port",
      "0",
      "--cert-file",
      cert.to_str().unwrap(),
      "--key-file",
      key.to_str().unwrap(),
    ];
    Cli::try_parse_from(base.iter().chain(args)).unwrap()
  }

  pub fn cli(&self) -> Cli {
    self.cli_with(&[])
  }
}

impl Drop for CertificateFiles {
  fn drop(&mut self) {
    let _ = std::fs::remove_dir_all(&self.0);
  }
}

pub fn identity() -> Identity {
  Identity::self_signed(["localhost"]).unwrap()
}

/// A raw-QUIC connection (ALPN: the MOQT versions) to `localhost:port`, which serves
/// `identity`'s certificate.
pub async fn raw_quic_connect(
  port: u16,
  identity: &Identity,
) -> Result<quinn::Connection, quinn::ConnectionError> {
  let versions: Vec<Vec<u8>> = SUPPORTED_VERSIONS
    .split(',')
    .map(|version| version.trim().as_bytes().to_vec())
    .collect();
  quic_connect(port, identity, versions).await
}

/// A QUIC connection with ALPN `protocols` to `localhost:port`, which serves `identity`'s
/// certificate. It sends nothing after the handshake.
pub async fn quic_connect(
  port: u16,
  identity: &Identity,
  protocols: Vec<Vec<u8>>,
) -> Result<quinn::Connection, quinn::ConnectionError> {
  let mut roots = rustls::RootCertStore::empty();
  roots
    .add(CertificateDer::from(
      identity.certificate_chain().as_slice()[0].der().to_vec(),
    ))
    .unwrap();
  let mut tls =
    rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
      .with_protocol_versions(&[&rustls::version::TLS13])
      .unwrap()
      .with_root_certificates(roots)
      .with_no_client_auth();
  tls.alpn_protocols = protocols;
  let crypto = quinn::crypto::rustls::QuicClientConfig::try_from(tls).unwrap();
  let client = quinn::Endpoint::client((Ipv4Addr::UNSPECIFIED, 0).into()).unwrap();
  client
    .connect_with(
      quinn::ClientConfig::new(Arc::new(crypto)),
      (Ipv4Addr::LOCALHOST, port).into(),
      "localhost",
    )
    .unwrap()
    .await
}

/// A WebTransport session to `https://localhost:port/`, which serves the certificate of `hash`,
/// offering the first MOQT version, with `origin` as its `Origin` header (none when `None`).
pub async fn webtransport_connect(
  port: u16,
  hash: &Sha256Digest,
  origin: Option<&str>,
) -> Result<Connection, ConnectingError> {
  let version = SUPPORTED_VERSIONS.split(',').next().unwrap().trim();
  let mut options = ConnectOptions::builder(format!("https://localhost:{port}/"))
    .add_header("wt-available-protocols", format!("\"{version}\""));
  if let Some(origin) = origin {
    options = options.add_header("origin", origin);
  }
  let client = Endpoint::client(
    ClientConfig::builder()
      .with_bind_default()
      .with_server_certificate_hashes([hash.clone()])
      .build(),
  )
  .unwrap();
  client.connect(options.build()).await
}
