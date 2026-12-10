# Relay collectors on MOQtail's infrastructure

This guide is for the maintainers of MOQtail's infrastructure. `relay.moqtail.dev` steers viewers
across several relay machines, and a collector's SUBSCRIBE_TRACKS reaches one relay only. So each
relay machine runs its own collector, and every record names the relay that pushed it:

```text
each relay machine (× 4)
  viewer ── CMCD track ──► relay (on the host)
                             │ PUBLISH, for its SUBSCRIBE_TRACKS
                             ▼
                           collector (--relay-only --stdout)
                             │ stdout: JSON lines, type cmcd or app
                             ▼
                           Vector (Docker logs, keeps type cmcd)
                             │ INSERT as cmcd_vector, over WireGuard
infra machine                ▼
                           ClickHouse cmcd.records ── SELECT ──► Grafana
```

- **Collector** (`deploy/compose.relay-collector.yaml`): the image `ghcr.io/moqtail/demo-cmcd/collector`
  with `--relay-only --stdout`. It dials the relay on the host, opens no port, needs no certificate
  and holds no secret. It writes each record to stdout as a JSON line (`type: cmcd`), next to its
  logs (`type: app`).
- **Vector** (`deploy/vector/vector.yaml`): reads the collector's Docker logs and inserts the
  `cmcd` lines into `cmcd.records`. The `app` lines are left to MOQtail's own log pipeline.
- **ClickHouse** and **Grafana**: MOQtail's, with the CMCD schema, users, datasource and dashboard
  of this repository.

Copy the files from `main` of this repository, and record the commit you copied. MOQtail keeps
the passwords in its own secret store.

Tested on 2026-11-05 with local copies: ClickHouse 25.8; Vector 0.61.0 (`vector test`, and Docker
logs of a container into ClickHouse as `cmcd_vector`); Grafana 13.1.2 with the dashboard's queries;
the collector binary with `--relay-only --stdout` against a local relay. Checked again on
2026-12-10, on the current collector: `vector test`, the users on a new ClickHouse 25.8 volume
(with and without `cmcd_vector`), and the collector with `--relay-only --stdout` subscribed to a
local relay; no records went through Vector in that check. The compose file of the relay machines
is checked with `docker compose config` only: it needs a Linux host.

## Requirements

- ClickHouse 25.8, reachable from the relay machines (Vector) and from Grafana, over WireGuard.
- Grafana 13.1.2 with the plugin `grafana-clickhouse-datasource` 4.22.1:
  `GF_PLUGINS_PREINSTALL_SYNC=grafana-clickhouse-datasource@4.22.1` (comma-separated with the other
  plugins).
- On each relay machine: Docker Compose, the relay running on the host, and Vector with access to
  the Docker socket.
- These UIDs must be free in the Grafana organization: the folder and dashboard `cmcd`, the
  datasource `cmcd-clickhouse`.

## 1. ClickHouse: the table and the users

Relay collectors write to stdout, so nothing creates the table for them: apply
`apps/collector/schema.sql` first, then `deploy/clickhouse/users.sql` and
`deploy/clickhouse/vector-user.sql`. Run them as a user that can create databases, users and
grants. `--ask-password` keeps that user's password out of the shell
history and the process list:

```bash
clickhouse-client --host '<ClickHouse host>' --user '<admin user>' --ask-password \
  --queries-file apps/collector/schema.sql
clickhouse-client --host '<ClickHouse host>' --user '<admin user>' --ask-password \
  --param_writer_password='…' --param_grafana_password='…' \
  --queries-file deploy/clickhouse/users.sql
clickhouse-client --host '<ClickHouse host>' --user '<admin user>' --ask-password \
  --param_vector_password='…' --queries-file deploy/clickhouse/vector-user.sql
```

| User           | Used by                        | Can                                                                                                    |
| -------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `cmcd_vector`  | Vector                         | insert into `cmcd.records`, nothing else                                                               |
| `cmcd_grafana` | Grafana                        | select; `readonly = 1`, queries stop after at most 120 s and use at most 2 GB (profile `cmcd_grafana`) |
| `cmcd_writer`  | a collector without `--stdout` | create the `cmcd` database and its table, add columns (`schema.sql`), insert; unused here              |

Every statement of these files is idempotent: `IF NOT EXISTS`, and a `GRANT` only adds privileges.
A second run does not change a password or a profile limit: use `ALTER USER` or
`ALTER SETTINGS PROFILE` for those.

## 2. Grafana: the datasource and the dashboard

| File in this repository                                   | Path in the Grafana container                            |
| --------------------------------------------------------- | -------------------------------------------------------- |
| `deploy/grafana/provisioning/datasources/clickhouse.yaml` | `/etc/grafana/provisioning/datasources/` (any file name) |
| `deploy/grafana/provisioning/dashboards/cmcd.yaml`        | `/etc/grafana/provisioning/dashboards/` (any file name)  |
| `deploy/grafana/dashboards/cmcd.json`                     | `/var/lib/grafana/dashboards-cmcd/cmcd.json`             |

Keep `cmcd.json` out of every other provider's path. A file provider also reads the
subdirectories of its path, so a provider on `/var/lib/grafana/dashboards` loads a
`/var/lib/grafana/dashboards/cmcd/cmcd.json` too, and Grafana logs "Cannot change resource
manager identity". If you change the directory, change `path` in `cmcd.yaml` to match.

The datasource file reads these variables at startup; set them in the Grafana container:

| Variable                 | Value                                                    |
| ------------------------ | -------------------------------------------------------- |
| `CMCD_CLICKHOUSE_HOST`   | the ClickHouse host                                      |
| `CMCD_CLICKHOUSE_PORT`   | its HTTP port: `8123`, or `8443` with TLS                |
| `CMCD_CLICKHOUSE_SECURE` | `false` for plain HTTP over WireGuard, `true` for `8443` |
| `CMCD_GRAFANA_PASSWORD`  | the password of `cmcd_grafana` (secret)                  |

Grafana then shows the folder **CMCD** with the dashboard **CMCD** (`/d/cmcd`), and the datasource
**CMCD ClickHouse**. The datasource is not the default, so MOQtail's default datasource stays. Do
not copy the Grafana settings of `deploy/compose.dev.yaml`: its home dashboard and anonymous access
are for local use.

## 3. Vector: the records into ClickHouse

`deploy/vector/vector.yaml` is a complete reference config. A Vector that already reads the Docker
logs keeps its own source, and takes the two transforms and the sink: connect its source to
`cmcd_json`.

- `endpoint`: the ClickHouse HTTP interface, as Vector reaches it.
- The password of `cmcd_vector`: read from `/run/secrets/cmcd_vector_password` (Vector's `directory`
  secret backend), as a Docker or compose secret mounts it. Vector 0.61 does not read environment
  variables in its config unless started with `--dangerously-allow-env-var-interpolation`.
- The source reads the containers with the label `org.moqtail.cmcd-collector=true`, which
  `compose.relay-collector.yaml` sets.

Lines that Vector drops are counted in its metric `component_discarded_events_total`: on
`cmcd_json`, lines that are not JSON objects (such as a panic message on stdout); on
`cmcd_records`, lines of another `type`. If ClickHouse refuses a batch (for example, a column that
`schema.sql` has and the table does not have yet), Vector logs the error.

Check the config after a change. `vector test` reads the secret too: run it where
`/run/secrets/cmcd_vector_password` exists, or in a container with a placeholder:

```bash
mkdir -p /tmp/cmcd-secrets && printf placeholder > /tmp/cmcd-secrets/cmcd_vector_password
docker run --rm -v "$PWD/deploy/vector:/cfg:ro" -v /tmp/cmcd-secrets:/run/secrets:ro \
  timberio/vector:0.61.0-debian test /cfg/vector.yaml /cfg/vector.test.yaml
```

## 4. Relay machines: the collector

On each relay machine, from a copy of this repository's `deploy/` directory:

```bash
cp deploy/.env.relay-collector.example deploy/.env.relay-collector   # then set both values
docker compose --env-file deploy/.env.relay-collector -f deploy/compose.relay-collector.yaml up -d
```

| Setting           | Value                                                                        |
| ----------------- | ---------------------------------------------------------------------------- |
| `CMCD_RELAY_URL`  | the relay on this machine, by a name its certificate covers: `moqt://<name>` |
| `CMCD_RELAY_NAME` | the `relay` column of this machine's rows; unique per machine                |

The collector runs on the host network, so the machine's own public name reaches the relay on the
host. If every relay's certificate names `relay.moqtail.dev` only, set `CMCD_RELAY_URL` to
`moqt://relay.moqtail.dev` and pin that name to this machine with the `extra_hosts` entry in the
compose file; else traffic steering may connect the collector to another machine's relay.

`.github/workflows/collector.yml` publishes the image from `moqtail/demo-cmcd` only. Until it has
published one, build `apps/collector/Dockerfile` (`apps/collector/README.md`, Container image) and
set `CMCD_COLLECTOR_IMAGE`. The image tag `main` is the build of `main`; `collector@<version>` tags
publish `<version>` and `latest`. `CMCD_COLLECTOR_IMAGE` pins another one.

## Check

1. Collector: `docker compose -f deploy/compose.relay-collector.yaml logs collector` shows an `app`
   line with `relay only, no listening port` and `subscribed to the CMCD tracks on the relay`.
2. Datasource: `GET /api/datasources/uid/cmcd-clickhouse/health` returns `"status":"OK"` (as a
   Grafana admin).
3. Records: with viewers reporting to the Relay target, each relay machine's count grows:

   ```sql
   SELECT relay, uniqExact(sid) AS sessions, count() AS records, max(received_at) AS last
   FROM cmcd.records WHERE target = 'relay' GROUP BY relay
   ```

4. Dashboard: **Reports per relay** lists every relay machine; the **Relay** variable filters the
   other panels.

## Update

- Collector: `docker compose … pull && docker compose … up -d` on each relay machine.
- Schema: if `apps/collector/schema.sql` changed, apply it (step 1) before the new collectors run;
  else ClickHouse refuses their rows with a new column.
- Users: if `users.sql` or `vector-user.sql` changed, run it again; it adds the new grants.
- Grafana: copy the files again and record the commit. Grafana reads a changed dashboard without a
  restart; a changed datasource file needs one. The dashboard cannot be changed from the Grafana UI
  (`allowUiUpdates: false`): change `cmcd.json` in this repository.
