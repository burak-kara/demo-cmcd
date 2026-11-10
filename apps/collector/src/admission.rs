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

//! Which player connections the collector serves: the pages' origins (`--allowed-origin`) and
//! the connections from one address (`--max-connections-per-address`).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

pub struct Admission {
  /// Origins whose pages may connect over WebTransport; empty: every origin.
  allowed_origins: Vec<String>,
  max_per_address: usize,
  /// How long a connection may take from its first packet to its admission: the handshake, and
  /// over WebTransport the HTTP/3 request. The QUIC idle timeout does not end a client that
  /// only acknowledges the server's keep-alives, and such a client holds a slot of
  /// `--max-connections` before any permit counts it.
  timeout: Duration,
  /// Connections served now, per [`address_key`]. A key leaves the map with its last one.
  open: Mutex<HashMap<IpAddr, usize>>,
}

/// One connection's share of its address's limit, given back when dropped.
pub struct AddressPermit {
  admission: Arc<Admission>,
  key: IpAddr,
}

impl Admission {
  pub fn new(allowed_origins: Vec<String>, max_per_address: usize, timeout: Duration) -> Arc<Self> {
    Arc::new(Self {
      allowed_origins,
      max_per_address,
      timeout,
      open: Mutex::new(HashMap::new()),
    })
  }

  pub fn timeout(&self) -> Duration {
    self.timeout
  }

  /// Every origin is allowed when none is listed; else only a listed one, and a request
  /// without `Origin` (not from a browser) is refused.
  pub fn origin_allowed(&self, origin: Option<&str>) -> bool {
    self.allowed_origins.is_empty()
      || origin.is_some_and(|origin| self.allowed_origins.iter().any(|a| a == origin))
  }

  /// A permit for one more connection from `address`, unless its address already has
  /// `max_per_address`. Take it once the handshake is done, which proves the address: before,
  /// a spoofed source address could use up another address's share.
  pub fn admit(self: &Arc<Self>, address: IpAddr) -> Option<AddressPermit> {
    let key = address_key(address);
    let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
    let count = open.entry(key).or_insert(0);
    if *count >= self.max_per_address {
      return None;
    }
    *count += 1;
    Some(AddressPermit {
      admission: self.clone(),
      key,
    })
  }

  #[cfg(test)]
  fn open_addresses(&self) -> usize {
    self.open.lock().unwrap().len()
  }
}

impl Drop for AddressPermit {
  fn drop(&mut self) {
    let mut open = self
      .admission
      .open
      .lock()
      .unwrap_or_else(PoisonError::into_inner);
    if let Some(count) = open.get_mut(&self.key) {
      *count -= 1;
      if *count == 0 {
        open.remove(&self.key);
      }
    }
  }
}

/// The address a limit counts: an IPv4 address (also when the dual-stack socket gives it
/// IPv4-mapped), or an IPv6 address's /64, as one host usually holds a whole /64.
fn address_key(address: IpAddr) -> IpAddr {
  match address.to_canonical() {
    IpAddr::V6(v6) => {
      let prefix = u128::from(v6) & !u128::from(u64::MAX);
      IpAddr::V6(Ipv6Addr::from(prefix))
    }
    v4 => v4,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn ip(address: &str) -> IpAddr {
    address.parse().unwrap()
  }

  #[test]
  fn allows_every_origin_unless_some_are_listed() {
    let open = Admission::new(vec![], 1, Duration::ZERO);
    assert!(open.origin_allowed(None));
    assert!(open.origin_allowed(Some("https://other.example")));
    let listed = Admission::new(vec!["https://cmcd.example".to_string()], 1, Duration::ZERO);
    assert!(listed.origin_allowed(Some("https://cmcd.example")));
    assert!(!listed.origin_allowed(Some("https://other.example")));
    assert!(!listed.origin_allowed(Some("https://cmcd.example.other.example")));
    assert!(!listed.origin_allowed(None));
  }

  #[test]
  fn admits_up_to_the_limit_per_address_and_again_after_a_release() {
    let admission = Admission::new(vec![], 2, Duration::ZERO);
    let first = admission.admit(ip("192.0.2.1")).unwrap();
    let _second = admission.admit(ip("192.0.2.1")).unwrap();
    assert!(admission.admit(ip("192.0.2.1")).is_none());
    assert!(
      admission.admit(ip("192.0.2.2")).is_some(),
      "another address has its own share"
    );
    drop(first);
    assert!(admission.admit(ip("192.0.2.1")).is_some());
  }

  #[test]
  fn forgets_an_address_with_its_last_connection() {
    let admission = Admission::new(vec![], 2, Duration::ZERO);
    let permits: Vec<_> = (1..=3)
      .map(|n| admission.admit(ip(&format!("192.0.2.{n}"))).unwrap())
      .collect();
    assert_eq!(admission.open_addresses(), 3);
    drop(permits);
    assert_eq!(admission.open_addresses(), 0);
  }

  #[test]
  fn counts_ipv4_mapped_as_ipv4_and_ipv6_per_64() {
    let admission = Admission::new(vec![], 1, Duration::ZERO);
    let _v4 = admission.admit(ip("192.0.2.1")).unwrap();
    assert!(admission.admit(ip("::ffff:192.0.2.1")).is_none());
    let _v6 = admission.admit(ip("2001:db8:1:2::1")).unwrap();
    assert!(
      admission.admit(ip("2001:db8:1:2:ffff::9")).is_none(),
      "same /64"
    );
    assert!(
      admission.admit(ip("2001:db8:1:3::1")).is_some(),
      "another /64"
    );
  }
}
