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

//! CMCD reports (CTA-5004-B Event Mode) that players publish as MSF Event Timeline
//! records (draft-wilaw-moq-cmcd-event-timeline-00), and the rows they become.
//!
//! Validation follows `dev/conformance/cmcd/records.json`, which the TypeScript receiver
//! in `packages/cmcd/src/` is tested against too.

use std::sync::Arc;

use clickhouse::Row;
use serde::Serialize;
use serde_json::{Map, Number, Value};

/// The only CMCD version with Event Mode. Other versions are dropped (CTA-5004-B §6 and `v`).
const CMCD_VERSION: u64 = 2;

/// Payloads larger than this are not parsed or stored. The transport has already read the
/// whole object by then, so this does not bound its memory.
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
enum ValueType {
  Integer,
  Decimal,
  Boolean,
  /// One of a fixed set of tokens.
  Token(&'static [&'static str]),
  /// A string, at most `max_len` UTF-16 code units long (CTA-5004-B Table 1). Counting
  /// like JavaScript's `length` keeps both receivers in agreement.
  String {
    max_len: Option<usize>,
  },
  /// Structured Field inner list of integers, e.g. `(5000;v 320;a)`.
  IntegerList,
  /// Structured Field inner list of strings, e.g. `("E1" "E2")`.
  StringList,
}

/// Keys allowed in an Event Timeline CMCD report (draft §3) and their CTA-5004-B type.
const KEYS: &[(&str, ValueType)] = &[
  ("bg", ValueType::Boolean),
  ("bl", ValueType::IntegerList),
  ("br", ValueType::IntegerList),
  ("bs", ValueType::Boolean),
  ("bsa", ValueType::IntegerList),
  ("bsd", ValueType::IntegerList),
  ("bsda", ValueType::IntegerList),
  ("cen", ValueType::String { max_len: Some(64) }),
  ("cid", ValueType::String { max_len: Some(128) }),
  ("cs", ValueType::String { max_len: None }),
  ("dfa", ValueType::Integer),
  ("e", ValueType::Token(EVENTS)),
  ("ec", ValueType::StringList),
  ("lb", ValueType::IntegerList),
  ("ltc", ValueType::Integer),
  ("msd", ValueType::Integer),
  ("mtp", ValueType::IntegerList),
  ("pb", ValueType::IntegerList),
  ("pr", ValueType::Decimal),
  ("pt", ValueType::Integer),
  ("sid", ValueType::String { max_len: Some(64) }),
  ("sn", ValueType::Integer),
  ("st", ValueType::Token(STREAM_TYPES)),
  ("sta", ValueType::Token(PLAY_STATES)),
  ("tb", ValueType::IntegerList),
  ("tbl", ValueType::IntegerList),
  ("tpb", ValueType::IntegerList),
  ("v", ValueType::Integer),
];

/// Event tokens allowed in Event Timeline reports: CTA-5004-B's without the HTTP-only
/// `h` and `rr` (draft §4.3).
const EVENTS: &[&str] = &[
  "abs", "abe", "ae", "as", "b", "bc", "c", "ce", "e", "m", "pc", "pe", "pr", "ps", "sk", "t", "um",
];
/// CTA-5004-B `sta` tokens. `w` is listed there without a definition.
const PLAY_STATES: &[&str] = &["s", "p", "k", "r", "a", "w", "e", "f", "q", "d"];
const STREAM_TYPES: &[&str] = &["v", "l", "ll"];

fn key_type(key: &str) -> Option<ValueType> {
  KEYS.iter().find(|(k, _)| *k == key).map(|(_, ty)| *ty)
}

/// Largest magnitude of an SFV integer (RFC 8941 §3.3.1): 15 decimal digits.
const SFV_INTEGER_MAX: f64 = 999_999_999_999_999.0;

/// An integral JSON number in the SFV integer range. JavaScript parses `2.0` as the integer 2,
/// so an integral float is an integer here too, to match the TypeScript receiver.
fn is_integer_number(n: &Number) -> bool {
  let value = n
    .as_i64()
    .map(|i| i as f64)
    .or_else(|| n.as_f64().filter(|f| f.fract() == 0.0));
  value.is_some_and(|f| f.abs() <= SFV_INTEGER_MAX)
}

fn is_digits(s: &str) -> bool {
  !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// An SFV integer: optional minus sign, then at most 15 digits (RFC 8941 §3.3.1), so it
/// always fits the `i64` it is stored as.
fn is_integer_str(s: &str) -> bool {
  let digits = s.strip_prefix('-').unwrap_or(s);
  is_digits(digits) && digits.len() <= 15
}

/// An SFV decimal: optional minus sign, digits, optional fraction. No exponent, hex or
/// surrounding whitespace, which `f64::from_str` would accept.
fn is_decimal_str(s: &str) -> bool {
  let unsigned = s.strip_prefix('-').unwrap_or(s);
  match unsigned.split_once('.') {
    Some((int, frac)) => is_digits(int) && is_digits(frac),
    None => is_digits(unsigned),
  }
}

/// Largest integer both receivers read exactly (JavaScript's `Number.MAX_SAFE_INTEGER`).
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// A record's wall-clock index: a non-negative integer of ms since the Unix epoch.
fn record_index(value: &Value) -> Option<u64> {
  let Value::Number(n) = value else {
    return None;
  };
  let t = n.as_u64().or_else(|| {
    n.as_f64()
      .filter(|f| f.fract() == 0.0 && *f >= 0.0)
      .map(|f| f as u64)
  })?;
  (t <= MAX_SAFE_INTEGER).then_some(t)
}

/// The content of an SFV string such as `"a \"b\""`, or `None` if `raw` is not one.
fn unquote(raw: &str) -> Option<String> {
  let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
  let mut out = String::with_capacity(inner.len());
  let mut chars = inner.chars();
  while let Some(c) = chars.next() {
    if c == '\\' {
      match chars.next() {
        Some(escaped @ ('"' | '\\')) => out.push(escaped),
        Some(other) => {
          out.push('\\');
          out.push(other);
        }
        None => out.push('\\'),
      }
    } else {
      out.push(c);
    }
  }
  Some(out)
}

/// The bare items of an SFV inner list such as `(5000;v 320;a)`, parameters dropped, or
/// `None` when it is malformed (not parenthesised, or an unterminated string).
fn inner_list_items(raw: &str) -> Option<Vec<&str>> {
  Some(
    inner_list_members(raw)?
      .into_iter()
      .map(|(bare, _)| bare)
      .collect(),
  )
}

/// The members of an SFV inner list as (bare item, parameters) pairs, e.g. `("5000", "v")`
/// and `("320", "a")` for `(5000;v 320;a)`, or `None` when it is malformed.
fn inner_list_members(raw: &str) -> Option<Vec<(&str, &str)>> {
  let body = raw.trim().strip_prefix('(')?.strip_suffix(')')?;
  let mut members = Vec::new();
  let mut start: Option<usize> = None;
  let mut in_quotes = false;
  let mut escaped = false;
  for (i, c) in body.char_indices() {
    if in_quotes {
      if escaped {
        escaped = false;
      } else if c == '\\' {
        escaped = true;
      } else if c == '"' {
        in_quotes = false;
      }
    } else if c == ' ' {
      if let Some(s) = start.take() {
        members.push(&body[s..i]);
      }
    } else {
      if start.is_none() {
        start = Some(i);
      }
      if c == '"' {
        in_quotes = true;
      }
    }
  }
  if in_quotes {
    return None;
  }
  if let Some(s) = start {
    members.push(&body[s..]);
  }
  Some(
    members
      .into_iter()
      .map(|member| {
        // Parameters follow the bare item; a quoted item may itself contain `;`.
        let quote_end = if member.starts_with('"') {
          member.rfind('"').map_or(0, |i| i + 1)
        } else {
          0
        };
        match member[quote_end..].find(';') {
          Some(p) => (&member[..quote_end + p], &member[quote_end + p + 1..]),
          None => (member, ""),
        }
      })
      .collect(),
  )
}

/// Whether `value` is a valid value of `key`. Both the typed JSON of the draft's example
/// and the all-strings form of its prose are accepted (draft §4.2.1).
fn is_valid_value(key: &str, value: &Value) -> bool {
  let Some(ty) = key_type(key) else {
    return false;
  };
  match (ty, value) {
    (ValueType::Integer | ValueType::IntegerList, Value::Number(n)) => is_integer_number(n),
    (ValueType::Integer, Value::String(s)) => is_integer_str(s),
    (ValueType::Decimal, Value::Number(n)) => n.as_f64().is_some_and(f64::is_finite),
    (ValueType::Decimal, Value::String(s)) => is_decimal_str(s),
    (ValueType::Boolean, Value::Bool(_)) => true,
    (ValueType::Boolean, Value::String(s)) => s == "?1" || s == "?0",
    (ValueType::Token(tokens), Value::String(s)) => tokens.contains(&s.as_str()),
    (ValueType::String { max_len }, Value::String(s)) => {
      let unquoted = unquote(s);
      let content = unquoted.as_deref().unwrap_or(s);
      max_len.is_none_or(|max| content.encode_utf16().count() <= max)
    }
    (ValueType::IntegerList, Value::String(s)) => {
      inner_list_items(s).is_some_and(|items| items.iter().all(|i| is_integer_str(i)))
    }
    (ValueType::StringList, Value::String(s)) => {
      inner_list_items(s).is_some_and(|items| items.iter().all(|i| unquote(i).is_some()))
    }
    _ => false,
  }
}

/// Whether a record with this (already validated) data is processed: Event Mode exists
/// only in CMCD v2, and a missing `v` means v1.
fn is_supported_version(data: &Map<String, Value>) -> bool {
  match data.get("v") {
    Some(Value::Number(n)) => n.as_f64() == Some(CMCD_VERSION as f64),
    Some(Value::String(s)) => s.parse::<u64>() == Ok(CMCD_VERSION),
    _ => false,
  }
}

#[derive(Debug, PartialEq)]
pub struct CmcdRecord {
  /// Wall-clock index (the CMCD `ts`), ms since the Unix epoch.
  pub t: u64,
  /// Known, well-typed keys only.
  pub data: Map<String, Value>,
}

#[derive(Debug, PartialEq)]
pub struct ParsedPayload {
  pub records: Vec<CmcdRecord>,
  /// Items dropped: not an object, no valid index, no `data` object, or `v` other than 2.
  pub rejected: usize,
}

/// Parses one Event Timeline object: a JSON array of records, or a single record.
/// Unknown keys and invalid values are dropped without affecting the rest of the record
/// (CTA-5004-B §6 items 3 and 4).
pub fn parse_payload(payload: &[u8]) -> Result<ParsedPayload, String> {
  let parsed: Value = serde_json::from_slice(payload).map_err(|e| e.to_string())?;
  let items = match parsed {
    Value::Array(items) => items,
    other => vec![other],
  };
  let mut records = Vec::new();
  let mut rejected = 0;
  for item in items {
    let Value::Object(mut record) = item else {
      rejected += 1;
      continue;
    };
    // MSF-01 §8.1 requires a lowercase `t` index, the CMCD draft §4.2 an uppercase `T`.
    let t = record
      .get("t")
      .or_else(|| record.get("T"))
      .and_then(record_index);
    let Some(Value::Object(raw)) = record.remove("data") else {
      rejected += 1;
      continue;
    };
    let data: Map<String, Value> = raw
      .into_iter()
      .filter(|(k, v)| is_valid_value(k, v))
      .collect();
    match t {
      Some(t) if is_supported_version(&data) => records.push(CmcdRecord { t, data }),
      _ => rejected += 1,
    }
  }
  Ok(ParsedPayload { records, rejected })
}

/// How a record reached the collector, stored in the `target` and `relay` columns. A viewer
/// reporting to both targets sends two copies of each report, told apart by this.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
  /// The player connected to this collector and published its track here.
  Collector,
  /// The player published its track on the named relay, which pushed it to this
  /// collector's SUBSCRIBE_TRACKS.
  Relay(Arc<str>),
}

impl Target {
  /// The `target` column.
  pub fn as_str(&self) -> &'static str {
    match self {
      Target::Collector => "collector",
      Target::Relay(_) => "relay",
    }
  }

  /// The `relay` column: the relay's name, empty for [`Target::Collector`].
  pub fn relay(&self) -> &str {
    match self {
      Target::Collector => "",
      Target::Relay(name) => name,
    }
  }
}

/// Where a record came from: the track it was published on, the group that carried it,
/// and the route it took.
#[derive(Debug, Clone, PartialEq)]
pub struct Origin {
  /// The track namespace as a path, e.g. `cmcd/collector/moqtail/red-fox`.
  pub namespace: String,
  /// The track name, which players resolve from `%player-id%`.
  pub player: String,
  pub group: u64,
  pub target: Target,
}

/// One row of `cmcd.records` (`schema.sql`). `data` is the record's data, normalized so
/// that each key has one JSON type: ClickHouse stores every key as a typed sub-column of
/// its `JSON` column (`data.ltc`, `data.bl`, …).
#[derive(Debug, Clone, PartialEq, Row, Serialize)]
pub struct RecordRow {
  /// When the collector received the record, ms since the Unix epoch. Players' clocks
  /// may be skewed, so this is the time to aggregate by.
  pub received_at: i64,
  /// The record's own index `t`, ms since the Unix epoch on the player's clock.
  pub ts: i64,
  pub namespace: String,
  pub player: String,
  pub group_id: u64,
  /// [`Target::as_str`] of the route the record took.
  pub target: &'static str,
  /// [`Target::relay`]: the relay that pushed the record, empty for the Collector target.
  pub relay: String,
  /// `data.sid`, also a column of its own: the table is sorted by it.
  pub sid: String,
  /// The normalized data as JSON, sent as a string into the `JSON` column.
  pub data: String,
}

impl RecordRow {
  pub fn new(origin: &Origin, received_at: i64, record: &CmcdRecord) -> Self {
    let data: Map<String, Value> = record
      .data
      .iter()
      .filter_map(|(key, value)| Some((key.clone(), normalize(key, value)?)))
      .collect();
    Self {
      received_at,
      // Indexes are at most MAX_SAFE_INTEGER, so they fit.
      ts: record.t as i64,
      namespace: origin.namespace.clone(),
      player: origin.player.clone(),
      group_id: origin.group,
      target: origin.target.as_str(),
      relay: origin.target.relay().to_string(),
      sid: data
        .get("sid")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string(),
      data: Value::Object(data).to_string(),
    }
  }
}

/// CTA-5004-B object types, the parameters that tell the items of a list apart.
const OBJECT_TYPES: &[&str] = &["m", "a", "v", "av", "i", "c", "tt", "k", "o"];

/// The map key of list items without an object type.
const UNTYPED: &str = "_";

/// The one JSON form a valid value of `key` is stored in, whichever of the draft's forms
/// it arrived in (typed JSON or SFV strings, draft §4.2.1):
///
/// | Type         | Stored as                                                    |
/// | ------------ | ------------------------------------------------------------ |
/// | integer      | number                                                       |
/// | decimal      | number                                                       |
/// | boolean      | `true` / `false`                                             |
/// | token        | string                                                       |
/// | string       | string, SFV quotes removed                                   |
/// | integer list | object by object type, e.g. `(4100;v 900;a)` → `{"v":4100,"a":900}`; items of one type are summed, untyped ones go under `_` |
/// | string list  | array of strings                                             |
fn normalize(key: &str, value: &Value) -> Option<Value> {
  match (key_type(key)?, value) {
    (ValueType::Integer, value) => integer(value).map(Value::from),
    (ValueType::Decimal, Value::Number(n)) => n.as_f64().map(Value::from),
    (ValueType::Decimal, Value::String(s)) => s.parse::<f64>().ok().map(Value::from),
    (ValueType::Boolean, Value::Bool(b)) => Some(Value::Bool(*b)),
    (ValueType::Boolean, Value::String(s)) => Some(Value::Bool(s == "?1")),
    (ValueType::Token(_), Value::String(s)) => Some(Value::String(s.clone())),
    (ValueType::String { .. }, Value::String(s)) => {
      Some(Value::String(unquote(s).unwrap_or_else(|| s.clone())))
    }
    (ValueType::IntegerList, Value::Number(_)) => {
      let mut items = Map::new();
      items.insert(UNTYPED.to_string(), integer(value)?.into());
      Some(Value::Object(items))
    }
    (ValueType::IntegerList, Value::String(s)) => integer_list(s),
    (ValueType::StringList, Value::String(s)) => Some(Value::Array(
      inner_list_items(s)?
        .into_iter()
        .map(|item| unquote(item).map(Value::String))
        .collect::<Option<_>>()?,
    )),
    _ => None,
  }
}

/// An integer, as a JSON number or an SFV integer string.
fn integer(value: &Value) -> Option<i64> {
  match value {
    Value::Number(n) => n.as_i64().or_else(|| {
      n.as_f64()
        .filter(|f| f.fract() == 0.0 && f.abs() < i64::MAX as f64)
        .map(|f| f as i64)
    }),
    Value::String(s) => s.parse().ok(),
    _ => None,
  }
}

/// The items of an integer list such as `(4100;v 900;a)` summed by object type. Only
/// CTA-5004-B object types become keys, so a player cannot add sub-columns of its own.
fn integer_list(raw: &str) -> Option<Value> {
  let mut sums: Map<String, Value> = Map::new();
  for (bare, params) in inner_list_members(raw)? {
    let n: i64 = bare.parse().ok()?;
    let object_type = params
      .split(';')
      .map(|param| param.split('=').next().unwrap_or_default())
      .find(|name| OBJECT_TYPES.contains(name))
      .unwrap_or(UNTYPED);
    let sum = sums
      .get(object_type)
      .and_then(Value::as_i64)
      .unwrap_or(0)
      .saturating_add(n);
    sums.insert(object_type.to_string(), sum.into());
  }
  Some(Value::Object(sums))
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn parse(json: &str) -> ParsedPayload {
    parse_payload(json.as_bytes()).unwrap()
  }

  /// The shared fixture, `dev/conformance/cmcd/records.json`.
  fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
      env!("CARGO_MANIFEST_DIR"),
      "/../../dev/conformance/cmcd/records.json"
    )))
    .unwrap()
  }

  fn type_name(ty: ValueType) -> &'static str {
    match ty {
      ValueType::Integer => "integer",
      ValueType::Decimal => "decimal",
      ValueType::Boolean => "boolean",
      ValueType::Token(_) => "token",
      ValueType::String { .. } => "string",
      ValueType::IntegerList => "integerList",
      ValueType::StringList => "stringList",
    }
  }

  fn tokens(key: &str) -> &'static [&'static str] {
    match key_type(key) {
      Some(ValueType::Token(tokens)) => tokens,
      _ => &[],
    }
  }

  fn strings(value: &Value) -> Vec<&str> {
    value
      .as_array()
      .unwrap()
      .iter()
      .map(|v| v.as_str().unwrap())
      .collect()
  }

  #[test]
  fn allows_exactly_the_fixture_keys_tokens_and_lengths() {
    let fixture = fixture();
    let keys = fixture["keys"].as_object().unwrap();
    assert_eq!(keys.len(), KEYS.len());
    for (key, ty) in KEYS {
      assert_eq!(keys[*key], type_name(*ty), "type of {key}");
    }
    for key in ["e", "sta", "st"] {
      assert_eq!(
        strings(&fixture["tokens"][key]),
        tokens(key),
        "tokens of {key}"
      );
    }
    for (key, ty) in KEYS {
      let expected = fixture["maxLength"].get(*key).and_then(Value::as_u64);
      let max_len = match ty {
        ValueType::String { max_len } => max_len.map(|m| m as u64),
        _ => None,
      };
      assert_eq!(max_len, expected, "max length of {key}");
    }
  }

  #[test]
  fn validates_values_like_the_fixture() {
    let fixture = fixture();
    for case in fixture["values"].as_array().unwrap() {
      let key = case["key"].as_str().unwrap();
      assert_eq!(
        is_valid_value(key, &case["value"]),
        case["valid"].as_bool().unwrap(),
        "{key}={}",
        case["value"]
      );
    }
  }

  #[test]
  fn processes_only_the_fixture_versions() {
    let fixture = fixture();
    for case in fixture["versions"].as_array().unwrap() {
      let payload = json!({ "t": 1, "data": case["data"] }).to_string();
      let processed = parse(&payload).records.len() == 1;
      assert_eq!(
        processed,
        case["supported"].as_bool().unwrap(),
        "{}",
        case["data"]
      );
    }
  }

  #[test]
  fn keeps_the_fixture_records_of_each_payload() {
    let fixture = fixture();
    for case in fixture["payloads"].as_array().unwrap() {
      let parsed = parse(&case["payload"].to_string());
      let kept: Vec<Value> = parsed
        .records
        .iter()
        .map(|r| {
          let mut keys: Vec<&String> = r.data.keys().collect();
          keys.sort();
          json!({ "t": r.t, "keys": keys })
        })
        .collect();
      assert_eq!(Value::Array(kept), case["kept"], "{}", case["note"]);
    }
  }

  #[test]
  fn parses_typed_records() {
    let parsed = parse(
      r#"[{"t":1756885678361,"data":{"bl":"(4100;v)","br":"(5000;v 320;a)","e":"t","sid":"abc","sta":"p","v":2}}]"#,
    );
    assert_eq!(parsed.rejected, 0);
    assert_eq!(parsed.records.len(), 1);
    assert_eq!(parsed.records[0].t, 1756885678361);
    assert_eq!(parsed.records[0].data["br"], "(5000;v 320;a)");
  }

  #[test]
  fn accepts_the_drafts_uppercase_index_and_single_record() {
    let parsed = parse(r#"{"T":17,"data":{"bl":4068,"bsd":321,"e":"t","v":2}}"#);
    assert_eq!(parsed.records.len(), 1);
    assert_eq!(parsed.records[0].t, 17);
    assert_eq!(parsed.records[0].data.len(), 4);
  }

  #[test]
  fn rejects_records_without_an_index_or_data() {
    let parsed = parse(
      r#"[{"data":{"v":2}},{"t":3,"data":[]},4,{"t":-1,"data":{"v":2}},{"t":5.0,"data":{"v":2}}]"#,
    );
    assert_eq!(parsed.rejected, 4);
    assert_eq!(parsed.records.len(), 1);
    assert_eq!(parsed.records[0].t, 5);
  }

  #[test]
  fn fails_on_non_json() {
    assert!(parse_payload(b"not json").is_err());
  }

  fn row(data: Value) -> RecordRow {
    let origin = Origin {
      namespace: "cmcd/moqtail/red-fox".to_string(),
      player: "player-1".to_string(),
      group: 7,
      target: Target::Collector,
    };
    let payload = json!({ "t": 1_756_885_678_361u64, "data": data }).to_string();
    let record = &parse(&payload).records[0];
    RecordRow::new(&origin, 1_756_885_679_000, record)
  }

  #[test]
  fn keeps_the_origin_and_both_clocks() {
    let row = row(json!({ "v": 2, "e": "t", "sid": "\"abc\"" }));
    assert_eq!(
      (row.received_at, row.ts),
      (1_756_885_679_000, 1_756_885_678_361)
    );
    assert_eq!(
      (row.namespace.as_str(), row.player.as_str(), row.group_id),
      ("cmcd/moqtail/red-fox", "player-1", 7)
    );
    assert_eq!(row.sid, "abc");
    assert_eq!(row.target, "collector");
    assert_eq!(row.relay, "");
  }

  #[test]
  fn names_each_target_as_the_schema_does() {
    assert_eq!(Target::Collector.as_str(), "collector");
    assert_eq!(
      Target::Relay("relay-1.example:443".into()).as_str(),
      "relay"
    );
  }

  #[test]
  fn names_the_relay_of_the_relay_target_only() {
    assert_eq!(Target::Collector.relay(), "");
    let relay = Target::Relay("relay-1.example:443".into());
    assert_eq!(relay.relay(), "relay-1.example:443");
  }

  #[test]
  fn stores_each_key_in_one_form() {
    let data = |row: RecordRow| serde_json::from_str::<Value>(&row.data).unwrap();
    // The same report, once as typed JSON and once as SFV strings (draft §4.2.1).
    let typed = data(row(json!({
      "v": 2, "e": "t", "sta": "p", "sid": "abc", "bg": true, "pr": 1.5, "ltc": 812,
      "mtp": 25400, "ec": "(\"E1\" \"E2\")",
    })));
    let strings = data(row(json!({
      "v": "2", "e": "t", "sta": "p", "sid": "\"abc\"", "bg": "?1", "pr": "1.5", "ltc": "812",
      "mtp": "(25400)", "ec": "(\"E1\" \"E2\")",
    })));
    let expected = json!({
      "v": 2, "e": "t", "sta": "p", "sid": "abc", "bg": true, "pr": 1.5, "ltc": 812,
      "mtp": { "_": 25400 }, "ec": ["E1", "E2"],
    });
    assert_eq!(typed, expected);
    assert_eq!(strings, expected);
  }

  #[test]
  fn rejects_integers_that_do_not_fit_an_i64() {
    assert!(is_valid_value("ltc", &json!("999999999999999")));
    assert!(!is_valid_value("ltc", &json!("9999999999999999999")));
    assert!(!is_valid_value("ltc", &json!(u64::MAX)));
    assert!(!is_valid_value("ltc", &json!(1e300)));
    assert!(!is_valid_value("bl", &json!("(1;v 9999999999999999999;a)")));
  }

  #[test]
  fn keys_list_items_by_object_type() {
    let list = |raw: &str| normalize("bl", &json!(raw)).unwrap();
    assert_eq!(list("(4100;v 900;a)"), json!({ "v": 4100, "a": 900 }));
    assert_eq!(list("(100;v 200;v 50)"), json!({ "v": 300, "_": 50 }));
    // Only object types become keys: anything else is an untyped item.
    assert_eq!(list("(7;x 8;bogus=1)"), json!({ "_": 15 }));
    assert_eq!(list("()"), json!({}));
  }

  #[test]
  fn object_types_are_the_fixtures() {
    assert_eq!(strings(&fixture()["tokens"]["ot"]), OBJECT_TYPES);
  }

  #[test]
  fn normalizes_every_valid_fixture_value() {
    let fixture = fixture();
    for case in fixture["values"].as_array().unwrap() {
      if !case["valid"].as_bool().unwrap() {
        continue;
      }
      let key = case["key"].as_str().unwrap();
      let stored = normalize(key, &case["value"]);
      let expected_kind = match key_type(key).unwrap() {
        ValueType::Integer | ValueType::Decimal => stored.as_ref().is_some_and(Value::is_number),
        ValueType::Boolean => stored.as_ref().is_some_and(Value::is_boolean),
        ValueType::Token(_) | ValueType::String { .. } => {
          stored.as_ref().is_some_and(Value::is_string)
        }
        ValueType::IntegerList => stored.as_ref().is_some_and(Value::is_object),
        ValueType::StringList => stored.as_ref().is_some_and(Value::is_array),
      };
      assert!(
        expected_kind,
        "{key}={} stored as {stored:?}",
        case["value"]
      );
    }
  }

  /// The ClickHouse type each value type is stored as. Scalars are Nullable so that an
  /// absent key reads as NULL, not as 0 or `false`.
  fn clickhouse_type(ty: ValueType) -> &'static str {
    match ty {
      ValueType::Integer => "Nullable(Int64)",
      ValueType::Decimal => "Nullable(Float64)",
      ValueType::Boolean => "Nullable(Bool)",
      ValueType::Token(_) => "LowCardinality(Nullable(String))",
      ValueType::String { .. } => "Nullable(String)",
      ValueType::IntegerList => "Map(LowCardinality(String), Int64)",
      ValueType::StringList => "Array(String)",
    }
  }

  #[test]
  fn the_schema_declares_every_key_with_its_type() {
    let schema = include_str!("../schema.sql");
    let hints = schema
      .split_once("data JSON(\n")
      .and_then(|(_, rest)| rest.split_once("\n  ),"))
      .expect("schema.sql declares `data JSON(` with one hint per line")
      .0;
    let declared: Vec<(&str, &str)> = hints
      .lines()
      .map(|line| {
        let hint = line.trim().trim_end_matches(',');
        hint.split_once(' ').expect("`key Type`")
      })
      .collect();
    let expected: Vec<(&str, &str)> = KEYS
      .iter()
      .map(|(key, ty)| (*key, clickhouse_type(*ty)))
      .collect();
    assert_eq!(declared, expected);
  }
}
