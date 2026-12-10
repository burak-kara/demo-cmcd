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

-- The ClickHouse users of the CMCD collector and its Grafana dashboard, each limited to the
-- `cmcd` database. Run once per server, as a user that may create users and grant:
--
--   clickhouse-client --param_writer_password=… --param_grafana_password=… --multiquery < users.sql
--
-- Every statement is idempotent. The local compose stack runs it on first start
-- (create-users.sh).

-- The collector creates the database and the table at each start (apps/collector/schema.sql),
-- then only inserts.
CREATE USER IF NOT EXISTS cmcd_writer IDENTIFIED WITH sha256_password BY {writer_password:String};
GRANT CREATE DATABASE, CREATE TABLE, ALTER ADD COLUMN, INSERT ON cmcd.* TO cmcd_writer;

-- Grafana reads. The ClickHouse plugin sets max_execution_time on each query (4.22.1: its query
-- timeout, 60 s by default, plus 4), so readonly = 1 leaves that one setting changeable, up to
-- its MAX.
--
-- Anonymous viewers can send any query through Grafana, all as this user, so
-- max_memory_usage_for_user caps their queries together: they fail at that cap, before the
-- server's own limit (90% of RAM), where cmcd_writer's inserts would fail too. 6 GB is half of
-- the 12 GB VM (docs/deployment.md); one viewer of 30 days of 10 M rows used 3.3 GB. Not
-- max_concurrent_queries_for_user: one viewer sends 21 queries at once.
--
-- The ALTER sets the profile on a server that has it already. Not CREATE OR REPLACE: that makes
-- a new profile, and cmcd_grafana keeps no profile at all (readonly = 0).
CREATE SETTINGS PROFILE IF NOT EXISTS cmcd_grafana;
ALTER SETTINGS PROFILE cmcd_grafana
  SETTINGS readonly = 1, max_execution_time = 60 MAX 120 CHANGEABLE_IN_READONLY, max_memory_usage = 2000000000,
    max_memory_usage_for_user = 6000000000;
CREATE USER IF NOT EXISTS cmcd_grafana IDENTIFIED WITH sha256_password BY {grafana_password:String}
  SETTINGS PROFILE cmcd_grafana;
GRANT SELECT ON cmcd.* TO cmcd_grafana;
