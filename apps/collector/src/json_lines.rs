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

//! The stdout sink: records and logs as JSON lines, for a log shipper (such as Vector) that
//! reads the container's output and routes each line by its `type`:
//!
//! - `cmcd`: one record, the columns of `cmcd.records` (`schema.sql`) with `data` as an
//!   object and the times in ms since the Unix epoch, as ClickHouse reads them into
//!   `DateTime64(3)` from `JSONEachRow`;
//! - `app`: one log line of the collector.
//!
//! One thread owns stdout and writes every line whole, so lines never mix, and a reader
//! that stalls blocks that thread only: the record queue then drops records, as it does
//! when ClickHouse is slow, and log lines are dropped and counted. Warnings and errors are
//! kept aside instead, up to [`KEPT_CAPACITY`]: they carry counts, such as the CMCD records
//! dropped, that a count of dropped lines would lose. A failed write ends the thread, and the
//! collector exits.

use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::io::{self, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use serde::Serialize;
use serde_json::Value;
use serde_json::value::RawValue;
use tokio::sync::{mpsc, oneshot};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Metadata, Subscriber, error, info};
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::fmt::format::Writer;
use tracing_subscriber::fmt::time::{FormatTime, SystemTime};
use tracing_subscriber::fmt::{FmtContext, FormatEvent, FormatFields};
use tracing_subscriber::registry::LookupSpan;

use crate::record::RecordRow;

/// Lines waiting for the stdout thread.
pub const LINE_CAPACITY: usize = 8192;

/// Warning and error lines kept aside while the line queue is full. The collector's
/// warnings that repeat are logged at most once per 10 s each, so a long stall fits.
pub const KEPT_CAPACITY: usize = 64;

/// What the stdout thread receives.
enum Line {
  /// A whole line, its line ending included.
  Text(Vec<u8>),
  /// Flush, then answer: every line sent before has been written.
  Flush(oneshot::Sender<()>),
  /// Nothing to write: a line was kept aside (see [`Overflow`]).
  Wake,
}

/// What the stdout thread writes after each line: the lines kept aside, then the count of
/// the log lines dropped, both while the line queue was full.
#[derive(Default)]
struct Overflow {
  kept: Mutex<VecDeque<Vec<u8>>>,
  dropped_logs: AtomicU64,
}

impl Overflow {
  /// Keeps `line` unless [`KEPT_CAPACITY`] lines are kept already.
  fn keep(&self, line: Vec<u8>) -> bool {
    let mut kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
    if kept.len() >= KEPT_CAPACITY {
      return false;
    }
    kept.push_back(line);
    true
  }

  /// Writes the kept lines, then the count of dropped log lines, and forgets both.
  fn write(&self, write: &mut impl FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
    let kept = std::mem::take(&mut *self.kept.lock().unwrap_or_else(PoisonError::into_inner));
    for line in kept {
      write(&line)?;
    }
    match self.dropped_logs.swap(0, Ordering::Relaxed) {
      0 => Ok(()),
      dropped => write(&dropped_logs_line(dropped)),
    }
  }
}

/// The way to the stdout thread, for records and logs.
#[derive(Clone)]
pub struct Output {
  lines: mpsc::Sender<Line>,
  overflow: Arc<Overflow>,
}

impl Output {
  /// Starts the thread that writes the lines to `out`. The receiver gets the error of the
  /// first failed write, after which the thread writes nothing more.
  pub fn start(
    out: impl Write + Send + 'static,
  ) -> io::Result<(Self, oneshot::Receiver<io::Error>)> {
    let (output, lines) = Self::new(LINE_CAPACITY);
    let (failed, failure) = oneshot::channel();
    let overflow = output.overflow.clone();
    std::thread::Builder::new()
      .name("stdout".into())
      .spawn(move || write_lines(lines, out, &overflow, failed))?;
    Ok((output, failure))
  }

  fn new(capacity: usize) -> (Self, mpsc::Receiver<Line>) {
    let (lines, rx) = mpsc::channel(capacity);
    let output = Self {
      lines,
      overflow: Arc::default(),
    };
    (output, rx)
  }

  /// The writer of a log line at `level`. It never waits: a line that finds the queue full
  /// is kept aside if it is a warning or an error and there is room, else dropped and
  /// counted.
  fn log_writer(&self, level: Level) -> LogWriter<'_> {
    LogWriter {
      output: self,
      keep: level <= Level::WARN,
    }
  }
}

/// tracing's writer for the `app` lines.
impl<'a> MakeWriter<'a> for Output {
  type Writer = LogWriter<'a>;

  fn make_writer(&'a self) -> Self::Writer {
    self.log_writer(Level::INFO)
  }

  fn make_writer_for(&'a self, meta: &Metadata<'_>) -> Self::Writer {
    self.log_writer(*meta.level())
  }
}

/// Hands each log line to the stdout thread (see [`Output::log_writer`]). tracing writes an
/// event's line with one `write_all`, which this takes in one `write`.
pub struct LogWriter<'a> {
  output: &'a Output,
  /// Keep the line aside when the queue is full: a warning or an error.
  keep: bool,
}

impl Write for LogWriter<'_> {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    let overflow = &self.output.overflow;
    let dropped = match self.output.lines.try_send(Line::Text(buf.to_vec())) {
      Ok(()) => false,
      Err(mpsc::error::TrySendError::Full(Line::Text(line))) if self.keep => {
        let kept = overflow.keep(line);
        if kept {
          // The thread writes it after its next line. If it has emptied the queue since, it
          // waits for a line: send one.
          let _ = self.output.lines.try_send(Line::Wake);
        }
        !kept
      }
      Err(_) => true,
    };
    if dropped {
      overflow.dropped_logs.fetch_add(1, Ordering::Relaxed);
    }
    Ok(buf.len())
  }

  fn flush(&mut self) -> io::Result<()> {
    Ok(())
  }
}

/// The stdout thread: writes each line whole, and after each, the lines kept aside and the
/// count of log lines dropped meanwhile ([`Overflow`]). Ends at the first failed write, or
/// when every sender is gone.
fn write_lines(
  mut lines: mpsc::Receiver<Line>,
  mut out: impl Write,
  overflow: &Overflow,
  failed: oneshot::Sender<io::Error>,
) {
  let mut write = |bytes: &[u8]| out.write_all(bytes).and_then(|()| out.flush());
  while let Some(line) = lines.blocking_recv() {
    let written = match line {
      Line::Text(text) => write(&text),
      Line::Flush(done) => write(b"").map(|()| {
        let _ = done.send(());
      }),
      Line::Wake => Ok(()),
    }
    .and_then(|()| overflow.write(&mut write));
    if let Err(e) = written {
      // The logs go to stdout too: say it where it can still be read.
      eprintln!("stdout failed, the collector stops: {e}");
      let _ = failed.send(e);
      return;
    }
  }
}

/// The `app` line that reports `dropped` log lines.
fn dropped_logs_line(dropped: u64) -> Vec<u8> {
  let mut time = String::new();
  let _ = SystemTime.format_time(&mut Writer::new(&mut time));
  let line = AppLine {
    r#type: "app",
    time,
    level: "WARN",
    target: module_path!(),
    message: "stdout is behind, log lines dropped".to_string(),
    fields: BTreeMap::from([("dropped", dropped.into())]),
  };
  let mut line = serde_json::to_vec(&line).unwrap_or_default();
  line.push(b'\n');
  line
}

/// A `cmcd` line: the row's columns, `data` as the JSON object it holds.
#[derive(Serialize)]
struct CmcdLine<'a> {
  r#type: &'static str,
  received_at: i64,
  ts: i64,
  namespace: &'a str,
  player: &'a str,
  group_id: u64,
  target: &'a str,
  relay: &'a str,
  sid: &'a str,
  data: &'a RawValue,
}

/// The `cmcd` line of `row`, without its line ending.
pub fn cmcd_line(row: &RecordRow) -> serde_json::Result<String> {
  serde_json::to_string(&CmcdLine {
    r#type: "cmcd",
    received_at: row.received_at,
    ts: row.ts,
    namespace: &row.namespace,
    player: &row.player,
    group_id: row.group_id,
    target: row.target,
    relay: &row.relay,
    sid: &row.sid,
    data: serde_json::from_str(&row.data)?,
  })
}

/// Hands queued rows to the stdout thread, one `cmcd` line each, until `shutdown` fires or
/// every `Sink` is gone; then hands what is left, and waits until the thread has written it.
/// While the thread is behind, this waits, so the queue fills and drops rows.
pub async fn run_writer(
  output: Output,
  mut rows: mpsc::Receiver<RecordRow>,
  mut shutdown: oneshot::Receiver<()>,
) {
  let mut written: u64 = 0;
  loop {
    let row = tokio::select! {
      _ = &mut shutdown => break,
      row = rows.recv() => match row {
        Some(row) => row,
        None => break,
      },
    };
    if !send(&output, &row).await {
      return;
    }
    written += 1;
  }
  while let Ok(row) = rows.try_recv() {
    if !send(&output, &row).await {
      return;
    }
    written += 1;
  }
  let (done, flushed) = oneshot::channel();
  if output.lines.send(Line::Flush(done)).await.is_ok() && flushed.await.is_ok() {
    info!(rows = written, "stdout writer stopped");
  }
}

/// Sends the line of `row`; false once the stdout thread is gone. Serializing cannot fail
/// for a row from `RecordRow::new`, whose `data` is a serialized object; a failure is
/// logged and skips the row.
async fn send(output: &Output, row: &RecordRow) -> bool {
  let mut line = match cmcd_line(row) {
    Ok(line) => line.into_bytes(),
    Err(e) => {
      error!(namespace = row.namespace, "CMCD record not written: {e}");
      return true;
    }
  };
  line.push(b'\n');
  output.lines.send(Line::Text(line)).await.is_ok()
}

/// Formats each log event as an `app` line:
/// `{"type":"app","time":…,"level":…,"target":…,"message":…,"fields":{…}}`. `fields` holds
/// the event's other fields, absent when it has none. The collector opens no spans.
pub struct AppLines;

#[derive(Serialize)]
struct AppLine<'a> {
  r#type: &'static str,
  time: String,
  level: &'static str,
  target: &'a str,
  message: String,
  #[serde(skip_serializing_if = "BTreeMap::is_empty")]
  fields: BTreeMap<&'static str, Value>,
}

impl<S, N> FormatEvent<S, N> for AppLines
where
  S: Subscriber + for<'a> LookupSpan<'a>,
  N: for<'a> FormatFields<'a> + 'static,
{
  fn format_event(
    &self,
    _ctx: &FmtContext<'_, S, N>,
    mut writer: Writer<'_>,
    event: &Event<'_>,
  ) -> fmt::Result {
    let mut time = String::new();
    SystemTime.format_time(&mut Writer::new(&mut time))?;
    let mut fields = Fields::default();
    event.record(&mut fields);
    let line = AppLine {
      r#type: "app",
      time,
      level: event.metadata().level().as_str(),
      target: event.metadata().target(),
      message: fields.message,
      fields: fields.others,
    };
    let line = serde_json::to_string(&line).map_err(|_| fmt::Error)?;
    writeln!(writer, "{line}")
  }
}

/// An event's fields: its message, and the others by name.
#[derive(Default)]
struct Fields {
  message: String,
  others: BTreeMap<&'static str, Value>,
}

impl Fields {
  fn insert(&mut self, field: &Field, value: Value) {
    match (field.name(), value) {
      ("message", Value::String(message)) => self.message = message,
      (name, value) => {
        self.others.insert(name, value);
      }
    }
  }
}

impl Visit for Fields {
  fn record_str(&mut self, field: &Field, value: &str) {
    self.insert(field, value.into());
  }

  fn record_bool(&mut self, field: &Field, value: bool) {
    self.insert(field, value.into());
  }

  fn record_i64(&mut self, field: &Field, value: i64) {
    self.insert(field, value.into());
  }

  fn record_u64(&mut self, field: &Field, value: u64) {
    self.insert(field, value.into());
  }

  fn record_f64(&mut self, field: &Field, value: f64) {
    self.insert(field, value.into());
  }

  fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
    self.insert(field, format!("{value:?}").into());
  }
}

#[cfg(test)]
mod tests {
  use std::sync::{Arc, Mutex};

  use serde_json::json;
  use tracing::{info, warn};

  use super::*;
  use crate::record::{Origin, Target, parse_payload};

  fn row(target: Target) -> RecordRow {
    let origin = Origin {
      namespace: "cmcd/relay/moqtail/red-fox".to_string(),
      player: "p".to_string(),
      group: 7,
      target,
    };
    let parsed =
      parse_payload(br#"{"t":1762339200000,"data":{"v":2,"e":"t","sid":"\"s1\"","bl":"(4100;v 900;a)","ltc":812}}"#)
        .unwrap();
    RecordRow::new(&origin, 1_762_339_200_123, &parsed.records[0])
  }

  #[test]
  fn writes_a_record_as_the_columns_of_its_row() {
    let line: Value =
      serde_json::from_str(&cmcd_line(&row(Target::Relay("relay-1:443".into()))).unwrap()).unwrap();
    assert_eq!(
      line,
      json!({
        "type": "cmcd",
        "received_at": 1_762_339_200_123u64,
        "ts": 1_762_339_200_000u64,
        "namespace": "cmcd/relay/moqtail/red-fox",
        "player": "p",
        "group_id": 7,
        "target": "relay",
        "relay": "relay-1:443",
        "sid": "s1",
        "data": { "v": 2, "e": "t", "sid": "s1", "bl": { "v": 4100, "a": 900 }, "ltc": 812 },
      })
    );
  }

  /// The stored columns of `cmcd.records`, in order: `schema.sql`'s `CREATE TABLE`, without
  /// the ALIAS columns.
  fn stored_columns() -> Vec<String> {
    let schema = include_str!("../schema.sql");
    let table = schema
      .split("CREATE TABLE IF NOT EXISTS cmcd.records (\n")
      .nth(1)
      .unwrap();
    table
      .lines()
      .take_while(|line| *line != ")")
      .filter(|line| {
        line.starts_with("  ") && !line.starts_with("   ") && !line.starts_with("  --")
      })
      .filter(|line| !line.contains(" ALIAS "))
      .map(|line| line.split_whitespace().next().unwrap().to_string())
      .filter(|name| name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
      .collect()
  }

  #[test]
  fn writes_every_stored_column_of_the_table() {
    let line: Value = serde_json::from_str(&cmcd_line(&row(Target::Collector)).unwrap()).unwrap();
    let mut keys: Vec<_> = line.as_object().unwrap().keys().cloned().collect();
    keys.retain(|key| key != "type");
    let mut columns = stored_columns();
    assert!(columns.contains(&"relay".to_string()) && columns.contains(&"data".to_string()));
    columns.sort();
    keys.sort();
    assert_eq!(keys, columns);
  }

  #[test]
  fn writes_one_line_per_record() {
    let line = cmcd_line(&row(Target::Collector)).unwrap();
    assert!(!line.contains('\n'));
    let line: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(
      (&line["target"], &line["relay"]),
      (&json!("collector"), &json!(""))
    );
  }

  /// The `app` lines of what `log` logs.
  fn app_lines(log: impl FnOnce()) -> Vec<Value> {
    let out = Arc::new(Mutex::new(Vec::new()));
    let writer = out.clone();
    let subscriber = tracing_subscriber::fmt()
      .event_format(AppLines)
      .with_writer(move || Buffer(writer.clone()))
      .finish();
    tracing::subscriber::with_default(subscriber, log);
    let out = String::from_utf8(out.lock().unwrap().clone()).unwrap();
    out
      .lines()
      .map(|line| serde_json::from_str(line).unwrap())
      .collect()
  }

  struct Buffer(Arc<Mutex<Vec<u8>>>);

  impl Write for Buffer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
      self.0.lock().unwrap().write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
      Ok(())
    }
  }

  /// Runs the stdout thread on `lines` into a buffer until every sender is gone; returns
  /// what it wrote, and its failure.
  fn drain(lines: mpsc::Receiver<Line>, overflow: Arc<Overflow>) -> (String, Option<io::Error>) {
    let out = Arc::new(Mutex::new(Vec::new()));
    let (failed, mut failure) = oneshot::channel();
    let buffer = Buffer(out.clone());
    std::thread::spawn(move || write_lines(lines, buffer, &overflow, failed))
      .join()
      .unwrap();
    let text = String::from_utf8(out.lock().unwrap().clone()).unwrap();
    (text, failure.try_recv().ok())
  }

  #[tokio::test]
  async fn writes_the_records_then_says_they_are_written() {
    let (output, lines) = Output::new(8);
    let overflow = output.overflow.clone();
    let (sink, rows) = crate::sink::Sink::new(8);
    let (stop, shutdown) = oneshot::channel();
    sink.push(row(Target::Collector));
    sink.push(row(Target::Relay("relay-1:443".into())));
    stop.send(()).unwrap();
    let thread = tokio::task::spawn_blocking(move || drain(lines, overflow));
    // The writer returns once the thread has written both: the flush is answered.
    run_writer(output, rows, shutdown).await;
    drop(sink);
    let (text, failure) = thread.await.unwrap();
    assert!(failure.is_none());
    let types: Vec<Value> = text
      .lines()
      .map(|l| serde_json::from_str::<Value>(l).unwrap()["relay"].clone())
      .collect();
    assert_eq!(types, [json!(""), json!("relay-1:443")]);
  }

  #[test]
  fn drops_log_lines_when_the_thread_is_behind_and_says_how_many() {
    let (output, lines) = Output::new(1);
    let mut logs = output.log_writer(Level::INFO);
    logs
      .write_all(b"{\"type\":\"app\",\"message\":\"first\"}\n")
      .unwrap();
    // The queue is full: this one is dropped at once, not waited for.
    logs
      .write_all(b"{\"type\":\"app\",\"message\":\"second\"}\n")
      .unwrap();
    let overflow = output.overflow.clone();
    drop(output);
    let (text, _) = drain(lines, overflow);
    let lines: Vec<Value> = text
      .lines()
      .map(|l| serde_json::from_str(l).unwrap())
      .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["message"], "first");
    assert_eq!(lines[1]["message"], "stdout is behind, log lines dropped");
    assert_eq!(lines[1]["fields"], json!({ "dropped": 1 }));
  }

  #[test]
  fn keeps_warnings_when_the_thread_is_behind() {
    let (output, lines) = Output::new(1);
    let mut info = output.log_writer(Level::INFO);
    let mut warning = output.log_writer(Level::WARN);
    info
      .write_all(b"{\"type\":\"app\",\"message\":\"first\"}\n")
      .unwrap();
    // The queue is full: the info line is dropped, the warning kept aside.
    info
      .write_all(b"{\"type\":\"app\",\"message\":\"second\"}\n")
      .unwrap();
    warning
      .write_all(b"{\"type\":\"app\",\"message\":\"records dropped\"}\n")
      .unwrap();
    let overflow = output.overflow.clone();
    drop(output);
    let (text, _) = drain(lines, overflow);
    let messages: Vec<Value> = text
      .lines()
      .map(|l| serde_json::from_str::<Value>(l).unwrap()["message"].clone())
      .collect();
    assert_eq!(
      messages,
      [
        json!("first"),
        json!("records dropped"),
        json!("stdout is behind, log lines dropped"),
      ]
    );
  }

  #[test]
  fn drops_warnings_too_once_the_kept_ones_are_too_many() {
    let (output, lines) = Output::new(1);
    let mut warning = output.log_writer(Level::WARN);
    for _ in 0..=KEPT_CAPACITY + 1 {
      warning.write_all(b"{\"type\":\"app\"}\n").unwrap();
    }
    let overflow = output.overflow.clone();
    drop(output);
    let (text, _) = drain(lines, overflow);
    let last: Value = serde_json::from_str(text.lines().last().unwrap()).unwrap();
    assert_eq!(text.lines().count(), 1 + KEPT_CAPACITY + 1);
    assert_eq!(last["fields"], json!({ "dropped": 1 }));
  }

  #[test]
  fn stops_at_the_first_failed_write_and_reports_it() {
    struct Closed;
    impl Write for Closed {
      fn write(&mut self, _: &[u8]) -> io::Result<usize> {
        Err(io::ErrorKind::BrokenPipe.into())
      }
      fn flush(&mut self) -> io::Result<()> {
        Ok(())
      }
    }
    let (output, failure) = Output::start(Closed).unwrap();
    let mut logs = output.log_writer(Level::INFO);
    logs.write_all(b"line\n").unwrap();
    let error = failure.blocking_recv().unwrap();
    assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
  }

  #[test]
  fn writes_a_log_event_as_an_app_line() {
    let lines = app_lines(|| {
      warn!(relay = %"moqt://r:443", count = 3u64, ok = false, "relay subscription lost");
      info!("shutting down");
    });
    assert_eq!(lines.len(), 2);
    let line = &lines[0];
    assert_eq!(line["type"], "app");
    assert_eq!(line["level"], "WARN");
    assert_eq!(line["message"], "relay subscription lost");
    assert_eq!(
      line["fields"],
      json!({ "relay": "moqt://r:443", "count": 3, "ok": false })
    );
    assert!(
      line["target"]
        .as_str()
        .unwrap()
        .starts_with("cmcd_collector")
    );
    assert!(line["time"].as_str().unwrap().ends_with('Z'));
    assert_eq!(lines[1]["message"], "shutting down");
    assert!(lines[1].get("fields").is_none());
  }
}
