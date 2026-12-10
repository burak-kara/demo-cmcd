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

//! Writes records to ClickHouse in batches, off the path that receives them.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use clickhouse::Client;
use clickhouse::inserter::Inserter;
use tokio::sync::{mpsc, oneshot};
use tracing::{error, info, warn};

use crate::LogThrottle;
use crate::record::RecordRow;

/// The database and table `schema.sql` creates.
pub const DATABASE: &str = "cmcd";
const TABLE: &str = "records";

const SCHEMA: &str = include_str!("../schema.sql");

/// Rows queued for the writer. When it falls behind, further rows are dropped.
pub const QUEUE_CAPACITY: usize = 8192;

/// A batch is sent once it holds this many rows, or once it is this old.
const BATCH_ROWS: u64 = 10_000;
const BATCH_PERIOD: Duration = Duration::from_secs(1);

static DROPPED: LogThrottle = LogThrottle::new();
static WRITE_FAILURES: LogThrottle = LogThrottle::new();
static WRITER_GONE: AtomicBool = AtomicBool::new(false);

/// The statements of `schema.sql`: comment lines dropped, each statement ending at a
/// line that ends with `;` (a `;` inside a line, as in a COMMENT string, does not end one).
fn schema_statements() -> Vec<String> {
  let mut statements = Vec::new();
  let mut current = String::new();
  for line in SCHEMA.lines() {
    if line.trim_start().starts_with("--") {
      continue;
    }
    match line.trim_end().strip_suffix(';') {
      Some(last) => {
        current.push_str(last);
        statements.push(std::mem::take(&mut current).trim().to_string());
      }
      None => {
        current.push_str(line);
        current.push('\n');
      }
    }
  }
  statements
}

/// Creates the database and table if they do not exist. `client` must not select a
/// database, since the first statement creates it.
pub async fn apply_schema(client: &Client) -> clickhouse::error::Result<()> {
  for statement in schema_statements() {
    client.query(&statement).execute().await?;
  }
  Ok(())
}

/// Hands rows to the writer task.
#[derive(Clone)]
pub struct Sink {
  rows: mpsc::Sender<RecordRow>,
}

impl Sink {
  pub fn new(capacity: usize) -> (Self, mpsc::Receiver<RecordRow>) {
    let (rows, rx) = mpsc::channel(capacity);
    (Self { rows }, rx)
  }

  /// Queues `row`. Never waits: when the writer is behind, the row is dropped, so a
  /// flood of reports cannot hold up the connections they arrive on.
  pub fn push(&self, row: RecordRow) {
    match self.rows.try_send(row) {
      Ok(()) => {}
      Err(mpsc::error::TrySendError::Full(_)) => {
        if let Some(dropped) = DROPPED.hit() {
          warn!(dropped, "record writer is behind, CMCD records dropped");
        }
      }
      Err(mpsc::error::TrySendError::Closed(_)) => {
        if !WRITER_GONE.swap(true, Ordering::Relaxed) {
          error!("record writer has stopped, CMCD records are no longer stored");
        }
      }
    }
  }
}

/// Writes queued rows to `records` in batches until `shutdown` fires or every `Sink` is
/// gone, then sends what is left. A batch that fails is lost and counted: records are
/// best-effort reports, and holding them would only move the backlog into memory.
pub async fn run_writer(
  client: Client,
  mut rows: mpsc::Receiver<RecordRow>,
  mut shutdown: oneshot::Receiver<()>,
) {
  // Rows carry `data` as a JSON string, which the `JSON` column parses. The client's own
  // row check is off: clickhouse 0.15 cannot check a `JSON(...)` column with type hints
  // and rejects every row. The server still checks each value against its type.
  let client = client
    .with_validation(false)
    .with_setting("input_format_binary_read_json_as_string", "1");
  let new_inserter = || {
    client
      .inserter::<RecordRow>(TABLE)
      .with_max_rows(BATCH_ROWS)
      .with_period(Some(BATCH_PERIOD))
  };
  let mut inserter = new_inserter();
  // Rows written into the current batch and not yet sent.
  let mut unsent: u64 = 0;
  loop {
    let wait = inserter.time_left().unwrap_or(BATCH_PERIOD);
    let row = tokio::select! {
      _ = &mut shutdown => break,
      next = tokio::time::timeout(wait, rows.recv()) => match next {
        Ok(Some(row)) => Some(row),
        Ok(None) => break,
        // The batch is due: fall through to commit it.
        Err(_) => None,
      },
    };
    if let Err(e) = write(&mut inserter, row.as_ref(), &mut unsent).await {
      fail(&e, &mut unsent);
      inserter = new_inserter();
    }
  }

  // Sends what is queued, then ends the last batch.
  while let Ok(row) = rows.try_recv() {
    if let Err(e) = inserter.write(&row).await {
      fail(&e, &mut unsent);
      return;
    }
    unsent += 1;
  }
  match inserter.end().await {
    Ok(sent) => info!(rows = sent.rows, "ClickHouse writer stopped"),
    Err(e) => fail(&e, &mut unsent),
  }
}

/// Adds `row` to the batch, then sends the batch if it is full or due.
async fn write(
  inserter: &mut Inserter<RecordRow>,
  row: Option<&RecordRow>,
  unsent: &mut u64,
) -> clickhouse::error::Result<()> {
  if let Some(row) = row {
    inserter.write(row).await?;
    *unsent += 1;
  }
  let sent = inserter.commit().await?;
  if sent.transactions > 0 {
    *unsent = 0;
  }
  Ok(())
}

fn fail(e: &clickhouse::error::Error, unsent: &mut u64) {
  let lost = std::mem::take(unsent);
  if let Some(failures) = WRITE_FAILURES.hit() {
    error!(
      failures,
      lost, "failed to write CMCD records to ClickHouse: {e}"
    );
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::record::{Origin, Target, parse_payload};

  fn row(group: u64) -> RecordRow {
    let origin = Origin {
      namespace: "cmcd/a".to_string(),
      player: "p".to_string(),
      group,
      target: Target::Relay("relay-1.example:443".into()),
    };
    let parsed =
      parse_payload(br#"{"t":1,"data":{"v":2,"e":"t","bl":"(4100;v 900;a)","ltc":812}}"#).unwrap();
    // Now, not a fixed instant: the table's TTL drops rows older than 30 days.
    let now = std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .unwrap()
      .as_millis() as i64;
    RecordRow::new(&origin, now, &parsed.records[0])
  }

  #[test]
  fn splits_the_schema_into_its_statements() {
    let statements = schema_statements();
    assert_eq!(statements.len(), 4);
    assert_eq!(statements[0], "CREATE DATABASE IF NOT EXISTS cmcd");
    assert!(statements[1].starts_with("CREATE TABLE IF NOT EXISTS cmcd.records ("));
    assert!(statements[1].contains("data JSON("));
    assert!(statements[1].ends_with("INTERVAL 30 DAY"));
    // Tables created before the target column get it, older rows read `collector`.
    assert_eq!(
      statements[2],
      "ALTER TABLE cmcd.records ADD COLUMN IF NOT EXISTS target LowCardinality(String) \
       DEFAULT 'collector' AFTER group_id"
    );
    // Then the relay column: older relay rows read an empty relay.
    assert_eq!(
      statements[3],
      "ALTER TABLE cmcd.records ADD COLUMN IF NOT EXISTS relay LowCardinality(String) \
       DEFAULT '' AFTER target"
    );
    // `Client::query` binds `?`, so the schema must not contain one.
    assert!(!SCHEMA.contains('?'));
  }

  #[tokio::test]
  async fn push_never_waits_for_a_full_writer() {
    let (sink, mut rx) = Sink::new(1);
    sink.push(row(1));
    // The queue is full: this one is dropped at once instead of waiting.
    tokio::time::timeout(Duration::from_millis(100), async { sink.push(row(2)) })
      .await
      .unwrap();
    assert_eq!(rx.recv().await.unwrap().group_id, 1);
    assert!(rx.try_recv().is_err());
  }

  /// `https://` needs the client's TLS feature (`Cargo.toml`): without it, the client refuses the
  /// URL before connecting ("scheme is not http"); with it, it tries to connect.
  #[tokio::test]
  async fn connects_to_an_https_url() {
    let error = Client::default()
      .with_url("https://127.0.0.1:1")
      .query("SELECT 1")
      .execute()
      .await
      .unwrap_err();
    let mut causes = Vec::new();
    let mut cause: Option<&dyn std::error::Error> = Some(&error);
    while let Some(e) = cause {
      causes.push(e.to_string());
      cause = e.source();
    }
    assert!(
      causes.iter().any(|c| c.contains("tcp connect error")),
      "{causes:?}"
    );
  }

  /// The privilege each `schema.sql` statement needs, granted to `cmcd_writer` in
  /// `deploy/clickhouse/users.sql`: a schema change that needs another grant fails here, not in
  /// production at the collector's start.
  #[test]
  fn grants_the_writer_what_the_schema_needs() {
    const USERS: &str = include_str!("../../../deploy/clickhouse/users.sql");
    let grant = USERS
      .lines()
      .find_map(|line| {
        line
          .strip_prefix("GRANT ")?
          .strip_suffix(" ON cmcd.* TO cmcd_writer;")
      })
      .expect("users.sql grants cmcd_writer privileges on cmcd.*");
    let granted: Vec<&str> = grant.split(", ").collect();
    for statement in schema_statements() {
      let needed = if statement.starts_with("CREATE DATABASE ") {
        "CREATE DATABASE"
      } else if statement.starts_with("CREATE TABLE ") {
        "CREATE TABLE"
      } else if statement.starts_with("ALTER TABLE ") && statement.contains(" ADD COLUMN ") {
        "ALTER ADD COLUMN"
      } else {
        panic!("name the privilege this statement needs: {statement}");
      };
      assert!(granted.contains(&needed), "cmcd_writer lacks {needed}");
    }
    assert!(granted.contains(&"INSERT"), "cmcd_writer lacks INSERT");
  }

  /// A client of the ClickHouse at `CMCD_CLICKHOUSE_URL`, as `user` with the password in the
  /// environment variable `password`. The server needs the users of `deploy/clickhouse/users.sql`;
  /// `apps/collector/README.md` (Development) has the command that runs these tests.
  fn server(user: &str, password: &str) -> Client {
    Client::default()
      .with_url(std::env::var("CMCD_CLICKHOUSE_URL").expect("CMCD_CLICKHOUSE_URL"))
      .with_user(user)
      .with_password(std::env::var(password).unwrap_or_default())
  }

  /// Round trip through a real ClickHouse: writes as `cmcd_writer`, as the collector does, and
  /// reads back as `default`.
  #[tokio::test]
  #[ignore = "needs a ClickHouse server"]
  async fn stores_rows_in_clickhouse() {
    let writer = server("cmcd_writer", "CMCD_CLICKHOUSE_PASSWORD");
    apply_schema(&writer).await.unwrap();
    let admin = server("default", "CMCD_CLICKHOUSE_ADMIN_PASSWORD").with_database(DATABASE);

    let player = format!("test-{}", std::process::id());
    let (sink, rx) = Sink::new(QUEUE_CAPACITY);
    let (stop, shutdown) = oneshot::channel();
    let writing = tokio::spawn(run_writer(writer.with_database(DATABASE), rx, shutdown));
    for group in 0..3 {
      let mut row = row(group);
      row.player = player.clone();
      sink.push(row);
    }
    // Let the writer take the rows before it is stopped.
    tokio::time::sleep(Duration::from_millis(200)).await;
    stop.send(()).unwrap();
    writing.await.unwrap();

    // Keys are typed sub-columns of `data`, and the shorthand columns read from them.
    type Stored = (
      u64,
      String,
      String,
      i64,
      Option<i64>,
      Option<i64>,
      Option<i64>,
    );
    let stored: Vec<Stored> = admin
      .query(
        "SELECT group_id, target, relay, data.bl['a'], data.ltc, bl, msd FROM records \
         WHERE player = ? ORDER BY group_id",
      )
      .bind(&player)
      .fetch_all()
      .await
      .unwrap();
    // The server may be a development stack with real records: leave none of the test's.
    admin
      .query("DELETE FROM records WHERE player = ?")
      .bind(&player)
      .execute()
      .await
      .unwrap();
    let expected: Vec<_> = (0..3)
      .map(|g| {
        let relay = "relay-1.example:443".to_string();
        (
          g,
          "relay".to_string(),
          relay,
          900,
          Some(812),
          Some(4100),
          None,
        )
      })
      .collect();
    assert_eq!(stored, expected);
  }

  /// Grafana's user reads, and sets `max_execution_time` up to its profile's MAX: the ClickHouse
  /// plugin sends its query timeout plus 4 s (64 by default). It changes nothing, and its queries
  /// together have a memory cap (`users.sql`, anonymous viewers). The writer cannot read.
  #[tokio::test]
  #[ignore = "needs a ClickHouse server"]
  async fn limits_each_user_to_its_task() {
    let writer = server("cmcd_writer", "CMCD_CLICKHOUSE_PASSWORD");
    apply_schema(&writer).await.unwrap();
    let writer = writer.with_database(DATABASE);
    let grafana = server("cmcd_grafana", "CMCD_GRAFANA_PASSWORD").with_database(DATABASE);
    let refused = |result: clickhouse::error::Result<()>, code: &str| match result {
      Err(e) => assert!(e.to_string().contains(code), "{e}"),
      Ok(()) => panic!("expected {code}"),
    };

    grafana
      .query("SELECT count() FROM records")
      .with_setting("max_execution_time", "64")
      .fetch_one::<u64>()
      .await
      .unwrap();
    let user_memory = grafana
      .query("SELECT getSetting('max_memory_usage_for_user')")
      .fetch_one::<u64>()
      .await
      .unwrap();
    assert_eq!(user_memory, 6_000_000_000);
    refused(
      grafana
        .query("SELECT 1")
        .with_setting("max_execution_time", "121")
        .execute()
        .await,
      "(SETTING_CONSTRAINT_VIOLATION)",
    );
    for statement in [
      "INSERT INTO records (sid) VALUES ('x')",
      "ALTER TABLE records ADD COLUMN IF NOT EXISTS probe UInt8",
      "DROP TABLE records",
    ] {
      refused(grafana.query(statement).execute().await, "(ACCESS_DENIED)");
    }
    refused(
      writer.query("SELECT count() FROM records").execute().await,
      "(ACCESS_DENIED)",
    );

    // Vector inserts into the table, and does nothing else.
    let vector = server("cmcd_vector", "CMCD_VECTOR_PASSWORD").with_database(DATABASE);
    let probe = format!("vector-probe-{}", std::process::id());
    vector
      .query(&format!("INSERT INTO records (player) VALUES ('{probe}')"))
      .execute()
      .await
      .unwrap();
    for statement in [
      "SELECT count() FROM records",
      "ALTER TABLE records ADD COLUMN IF NOT EXISTS probe UInt8",
      "CREATE TABLE probe (x UInt8) ENGINE = Memory",
      "DROP TABLE records",
    ] {
      refused(vector.query(statement).execute().await, "(ACCESS_DENIED)");
    }
    server("default", "CMCD_CLICKHOUSE_ADMIN_PASSWORD")
      .with_database(DATABASE)
      .query("DELETE FROM records WHERE player = ?")
      .bind(&probe)
      .execute()
      .await
      .unwrap();
  }
}
