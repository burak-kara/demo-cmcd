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

use std::process::Command;

fn main() {
  // HEAD's reflog changes on every commit, checkout and reset.
  if let Some(reflog) = git(&["rev-parse", "--git-path", "logs/HEAD"]) {
    println!("cargo:rerun-if-changed={reflog}");
  }
  println!("cargo:rerun-if-changed=build.rs");
  // Set where the source has no .git, as in the image build (apps/collector/Dockerfile).
  println!("cargo:rerun-if-env-changed=CMCD_COLLECTOR_COMMIT");
  let commit = std::env::var("CMCD_COLLECTOR_COMMIT")
    .ok()
    .filter(|commit| !commit.is_empty())
    .or_else(|| git(&["rev-parse", "--short", "HEAD"]))
    .unwrap_or_else(|| "unknown".to_string());
  let version = env!("CARGO_PKG_VERSION");
  println!("cargo:rustc-env=CMCD_COLLECTOR_VERSION=cmcd-collector/{version}+{commit}");
}

/// Output of a successful git command, trimmed.
fn git(args: &[&str]) -> Option<String> {
  let output = Command::new("git").args(args).output().ok()?;
  if !output.status.success() {
    return None;
  }
  String::from_utf8(output.stdout)
    .ok()
    .map(|s| s.trim().to_string())
}
