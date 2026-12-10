#!/bin/sh
# Copyright 2026 The MOQtail Authors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Creates the CMCD users (users.sql) in the compose stacks, and Vector's user (vector-user.sql)
# when CMCD_VECTOR_PASSWORD is set: the local stack sets it, the production stack has no Vector.
# The ClickHouse image runs this from /docker-entrypoint-initdb.d once, when its data directory is
# empty. On an older volume, run it by hand:
# `docker exec demo-cmcd-clickhouse-1 /cmcd/create-users.sh`.
set -eu
clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" \
  --param_writer_password="$CMCD_CLICKHOUSE_PASSWORD" \
  --param_grafana_password="$CMCD_GRAFANA_PASSWORD" \
  --multiquery < /cmcd/users.sql
if [ -n "${CMCD_VECTOR_PASSWORD:-}" ]; then
  clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" \
    --param_vector_password="$CMCD_VECTOR_PASSWORD" \
    --multiquery < /cmcd/vector-user.sql
fi
