# Deploy the CMCD dashboard to a shared Grafana

This guide is for the maintainers of MOQtail's Grafana (`grafana.moqtail.dev`), which is deployed
from provisioning files. It adds the CMCD dashboard and its datasource, and connects the collector
to a shared ClickHouse (`clickhouse.moqtail.dev`).

Copy the files from `main` of `moqtail/demo-cmcd`, and record the commit you copied. The settings
and secrets are in `deploy/.env.production`, which is not committed: get it from the demo's
maintainer, and keep it in MOQtail's secret store. The files work unchanged; only the environment
variables differ from the local compose stack (`deploy/compose.dev.yaml`).

Tested on 2026-10-07 with local copies:

- Grafana 13.1.2, with another default datasource and a dashboard provider on
  `/var/lib/grafana/dashboards`.
- ClickHouse 25.8. The collector's HTTPS connection was checked up to certificate verification:
  it refuses a local mkcert certificate, since it trusts public CAs only.

## Requirements

- Grafana 13.1.2 (the version of `grafana.moqtail.dev`).
- The plugin `grafana-clickhouse-datasource` 4.22.1. Add it to the plugins Grafana installs at
  startup: `GF_PLUGINS_PREINSTALL_SYNC=grafana-clickhouse-datasource@4.22.1` (comma-separated with
  the other plugins).
- ClickHouse 25.8 with its HTTPS interface on port 8443 and a certificate from a public CA.
- For step 1 only: ClickHouse's native TLS port, 9440, reachable from where you run
  `clickhouse-client` (or run step 1 on the ClickHouse host).
- These UIDs must be free in the Grafana organization: the folder and dashboard `cmcd`, the
  datasource `cmcd-clickhouse`.

## 1. Create the ClickHouse users

`deploy/clickhouse/users.sql` creates two users. Each has access to the `cmcd` database only:

| User           | Used by   | Can                                                                                                    |
| -------------- | --------- | ------------------------------------------------------------------------------------------------------ |
| `cmcd_writer`  | collector | create the `cmcd` database and its table, add columns (`schema.sql`), insert                           |
| `cmcd_grafana` | Grafana   | select; `readonly = 1`, queries stop after at most 120 s and use at most 2 GB (profile `cmcd_grafana`) |

Run it once, as a user that can create users and grant privileges. `--ask-password` asks for that
user's password, so it stays out of the shell history and the process list; the two new passwords
come from `deploy/.env.production`:

```bash
(. deploy/.env.production
 clickhouse-client --host "$CMCD_CLICKHOUSE_HOST" --port 9440 --secure --user '<admin user>' --ask-password \
   --param_writer_password="$CMCD_CLICKHOUSE_PASSWORD" --param_grafana_password="$CMCD_GRAFANA_PASSWORD" \
   --queries-file deploy/clickhouse/users.sql)
```

The `CREATE` statements are `IF NOT EXISTS`, and a `GRANT` only adds privileges. So a second run
adds new grants, but does not change the password or the profile limits of a user that exists: use
`ALTER USER` or `ALTER SETTINGS PROFILE` for those.

## 2. Copy the Grafana files

| File in this repository                                   | Path in the Grafana container                            |
| --------------------------------------------------------- | -------------------------------------------------------- |
| `deploy/grafana/provisioning/datasources/clickhouse.yaml` | `/etc/grafana/provisioning/datasources/` (any file name) |
| `deploy/grafana/provisioning/dashboards/cmcd.yaml`        | `/etc/grafana/provisioning/dashboards/` (any file name)  |
| `deploy/grafana/dashboards/cmcd.json`                     | `/var/lib/grafana/dashboards-cmcd/cmcd.json`             |

Keep `cmcd.json` out of every other provider's path. A file provider also reads the
subdirectories of its path, so a provider on `/var/lib/grafana/dashboards` loads a
`/var/lib/grafana/dashboards/cmcd/cmcd.json` too, and Grafana logs "Cannot change resource
manager identity". If you change the directory, change `path` in `cmcd.yaml` to match.

Do not copy the Grafana settings in `deploy/compose.dev.yaml`: the home dashboard and the anonymous
access are for local use only.

## 3. Set the environment

Set these variables from `deploy/.env.production` in the Grafana container. The datasource file
reads them at startup. Do not give Grafana `CMCD_CLICKHOUSE_PASSWORD`: that is the collector's.

| Variable                 | Value                                   |
| ------------------------ | --------------------------------------- |
| `CMCD_CLICKHOUSE_HOST`   | `clickhouse.moqtail.dev`                |
| `CMCD_CLICKHOUSE_PORT`   | `8443`                                  |
| `CMCD_CLICKHOUSE_SECURE` | `true`                                  |
| `CMCD_GRAFANA_PASSWORD`  | the password of `cmcd_grafana` (secret) |

Grafana then shows the folder **CMCD** with the dashboard **CMCD** (`/d/cmcd`), and the datasource
**CMCD ClickHouse**. The datasource is not the default, so MOQtail's default datasource stays.

## 4. Connect the collector

The collector reads its password from `CMCD_CLICKHOUSE_PASSWORD`, not from the command line, so
the password does not show in the process list. Export that variable alone:

```bash
(. deploy/.env.production; export CMCD_CLICKHOUSE_PASSWORD
 exec cmcd-collector --clickhouse-url "https://$CMCD_CLICKHOUSE_HOST:$CMCD_CLICKHOUSE_PORT" \
   --relay-url moqt://relay.moqtail.dev)
```

The collector connects as `cmcd_writer` (the default of `--clickhouse-user`), and at startup creates
the database and the table if they do not exist. Certificates:

- ClickHouse: checked against Mozilla's root certificates, built into the collector. A certificate
  from a public CA works without the host's CA store.
- The relay (`--relay-url`): checked against the host's CA store, so a container image needs its CA
  certificates (`ca-certificates`).

The other options are in [the collector README](../apps/collector/README.md#options).

## Check

1. Datasource: `GET /api/datasources/uid/cmcd-clickhouse/health` returns
   `"status":"OK"` (as a Grafana admin).
2. Collector: it logs `storing in https://clickhouse.moqtail.dev:8443` and does not exit.
3. Records: with a viewer connected, the count grows:

   ```sql
   SELECT target, uniqExact(sid) AS sessions, count() AS records FROM cmcd.records GROUP BY target
   ```

4. Dashboard: **Live sessions** shows the connected viewers.

## Update

Copy the files from `main` again and record the commit. Grafana reads changed dashboard files
without a restart; a changed datasource file needs a restart. The dashboard provider does not
allow changes from the Grafana UI (`allowUiUpdates: false`): change `cmcd.json` in this repository.

If `deploy/clickhouse/users.sql` changed, run step 1 again: it adds the new grants. Apply a changed
password or profile limit with `ALTER USER` or `ALTER SETTINGS PROFILE`.
