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

-- The ClickHouse user of Vector (deploy/vector/), for collectors that write to stdout: it inserts
-- into the table that apps/collector/schema.sql creates, and can do nothing else. Only a server
-- that Vector writes to needs it. Run it as a user that may create users and grant:
--
--   clickhouse-client --param_vector_password=… --multiquery < vector-user.sql
--
-- Every statement is idempotent. The local compose stack runs it on first start
-- (create-users.sh).

CREATE USER IF NOT EXISTS cmcd_vector IDENTIFIED WITH sha256_password BY {vector_password:String};
GRANT INSERT ON cmcd.records TO cmcd_vector;
