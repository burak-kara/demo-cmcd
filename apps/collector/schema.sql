-- Copyright 2026 The MOQtail Authors
--
-- Licensed under the Apache License, Version 2.0 (the "License");
-- you may not use this file except in compliance with the License.
-- You may obtain a copy of the License at
--
--     http://www.apache.org/licenses/LICENSE-2.0
--
-- Unless required by applicable law or agreed to in writing, software
-- distributed under the License is distributed on an "AS IS" BASIS,
-- WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
-- See the License for the specific language governing permissions and
-- limitations under the License.

-- Applied by the collector at startup. Each statement ends at a line ending with a
-- semicolon, and every statement is idempotent.

CREATE DATABASE IF NOT EXISTS cmcd;

-- One row per CMCD record. `data` holds the record's CMCD keys in ClickHouse's JSON type:
-- every key is a typed sub-column (`data.ltc`, `data.sta`, `data.bl`), read like any other
-- column. The collector stores each key in one form:
--   integers, decimals and booleans as numbers and Bool, whether sent typed or as SFV;
--   strings and tokens as strings, SFV quotes removed;
--   integer lists as a map by object type: (4100;v 900;a) is {'v': 4100, 'a': 900},
--     items of one type are summed, items without an object type are under '_';
--   string lists (ec) as arrays.
-- Scalars are Nullable, so an absent key reads as NULL; an absent list is an empty map.
-- The type hints below must match the collector's key table (tested in record.rs).
CREATE TABLE IF NOT EXISTS cmcd.records (
  received_at DateTime64(3, 'UTC') COMMENT 'collector clock, players clocks may be skewed',
  ts DateTime64(3, 'UTC') COMMENT 'record index t, on the player clock',
  namespace LowCardinality(String),
  player String COMMENT 'track name, resolved from %player-id%',
  group_id UInt64,
  target LowCardinality(String) COMMENT 'route: collector (player connected here) or relay (pushed by a relay)',
  relay LowCardinality(String) COMMENT 'the relay that pushed the record (--relay-name), empty for target collector',
  sid String COMMENT 'data.sid, a column of its own to sort by',
  data JSON(
    bg Nullable(Bool),
    bl Map(LowCardinality(String), Int64),
    br Map(LowCardinality(String), Int64),
    bs Nullable(Bool),
    bsa Map(LowCardinality(String), Int64),
    bsd Map(LowCardinality(String), Int64),
    bsda Map(LowCardinality(String), Int64),
    cen Nullable(String),
    cid Nullable(String),
    cs Nullable(String),
    dfa Nullable(Int64),
    e LowCardinality(Nullable(String)),
    ec Array(String),
    lb Map(LowCardinality(String), Int64),
    ltc Nullable(Int64),
    msd Nullable(Int64),
    mtp Map(LowCardinality(String), Int64),
    pb Map(LowCardinality(String), Int64),
    pr Nullable(Float64),
    pt Nullable(Int64),
    sid Nullable(String),
    sn Nullable(Int64),
    st LowCardinality(Nullable(String)),
    sta LowCardinality(Nullable(String)),
    tb Map(LowCardinality(String), Int64),
    tbl Map(LowCardinality(String), Int64),
    tpb Map(LowCardinality(String), Int64),
    v Nullable(Int64)
  ),
  -- Shorthands computed from data when read, not stored. For a list, the video item,
  -- else the sum of all items.
  cid Nullable(String) ALIAS data.cid,
  event LowCardinality(Nullable(String)) ALIAS data.e,
  sta LowCardinality(Nullable(String)) ALIAS data.sta,
  ltc Nullable(Int64) ALIAS data.ltc,
  msd Nullable(Int64) ALIAS data.msd,
  bl Nullable(Int64) ALIAS if(empty(data.bl), NULL, if(mapContains(data.bl, 'v'), data.bl['v'], arraySum(mapValues(data.bl)))),
  br Nullable(Int64) ALIAS if(empty(data.br), NULL, if(mapContains(data.br, 'v'), data.br['v'], arraySum(mapValues(data.br)))),
  mtp Nullable(Int64) ALIAS if(empty(data.mtp), NULL, if(mapContains(data.mtp, 'v'), data.mtp['v'], arraySum(mapValues(data.mtp)))),
  bsa Nullable(Int64) ALIAS if(empty(data.bsa), NULL, if(mapContains(data.bsa, 'v'), data.bsa['v'], arraySum(mapValues(data.bsa)))),
  bsda Nullable(Int64) ALIAS if(empty(data.bsda), NULL, if(mapContains(data.bsda, 'v'), data.bsda['v'], arraySum(mapValues(data.bsda))))
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(received_at)
ORDER BY (namespace, sid, received_at)
TTL toDateTime(received_at) + INTERVAL 30 DAY;

-- Tables created before the target column: every row in them came straight from a player.
ALTER TABLE cmcd.records ADD COLUMN IF NOT EXISTS target LowCardinality(String) DEFAULT 'collector' AFTER group_id;

-- Tables created before the relay column: their relay rows do not name the relay.
ALTER TABLE cmcd.records ADD COLUMN IF NOT EXISTS relay LowCardinality(String) DEFAULT '' AFTER target;
