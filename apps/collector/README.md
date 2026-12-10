# CMCD collector

`cmcd-collector` receives the CMCD v2 reports (CTA-5004-B Event Mode) that players publish over MOQT ([draft-wilaw-moq-cmcd-event-timeline-00](https://datatracker.ietf.org/doc/draft-wilaw-moq-cmcd-event-timeline/)) and stores them in ClickHouse. A Grafana dashboard shows them.

- [How players reach it](#how-players-reach-it)
- [Prerequisites](#prerequisites)
- [Start it](#start-it)
- [Use it](#use-it)
- [Check that it works](#check-that-it-works)
- [Stop it](#stop-it)
- [Options](#options)
- [Storage](#storage)
- [Troubleshooting](#troubleshooting)
- [Limits](#limits)
- [Development](#development)

## How players reach it

The publisher's catalog lists a CMCD publish track per target, and a player publishes each one. The collector receives them by two routes, and stores each record with its route in the `target` column:

```
                      Relay target: PUBLISH cmcd/relay/<ns>/<player-id>
              relay ◄──────────────────────────────────────────────── player
                │                                                        │
  pushes it     │ (SUBSCRIBE_TRACKS cmcd)        Collector target:       │
                ▼                                PUBLISH cmcd/collector/<ns>/<player-id>
            collector ◄──────────────────────────────────────────────────┘
                │
                └──► ClickHouse ──► Grafana
```

- **`collector`**: the track's `connectionUri` names the collector, and MSF-01 §5.2.36 says a player then "MUST establish a new MOQT connection to this URI for publishing the track data". The player keeps watching through the relay and publishes its CMCD track on a second MOQT session, to the collector.
- **`relay`**: the track has no `connectionUri`, so the player publishes it on the connection that delivered the catalog (MSF-01 §5.2.36): the WebTransport session it watches on, with no connection to the collector. With `--relay-url`, the collector connects to that relay and sends SUBSCRIBE_TRACKS for its namespace prefix; the relay then pushes a PUBLISH for every CMCD track published there, now and later (draft-ietf-moq-transport-22 §3.6). The relay knows nothing about CMCD.

[How it works](../../docs/how-it-works.md#connections) lists the sessions each viewer opens per choice of targets.

Each target has its own namespace (`cmcd/relay/…`, `cmcd/collector/…`): MSF-01 §5.2.3 requires track names unique per namespace. A player reporting to both targets reports everything twice, with the same `sid`; the two copies are numbered (`sn`) and derived (`bs`, `bsd`) per target (CTA-5004-B), so they are stored apart, never merged.

On either route, the collector:

- completes SETUP (as the server for a player, as the client for a relay);
- answers a PUBLISH under its namespace prefix with PUBLISH_OK, which carries no parameter (draft-ietf-moq-transport-22 §9.3): FORWARD stays the publisher's 1;
- reads the track's objects from subgroup streams and datagrams, and discards padding datagrams (§11.5.2);
- refuses every other request.

It refuses a PUBLISH with REQUEST_ERROR when:

| Code                    | When                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `UNAUTHORIZED`          | the namespace is outside `--namespace-prefix`                                                                |
| `UNINTERESTED`          | the connection already has an open publication of that track (§3.1, §9.8): its records would be stored twice |
| `UNSUPPORTED_EXTENSION` | the PUBLISH carries a Mandatory Track Property (§3.7)                                                        |
| `EXCESSIVE_LOAD`        | the connection is at its publication limit (see [Options](#options))                                         |

It closes the session when the peer breaks the protocol:

- `INVALID_REQUEST_ID`: a Request ID of the wrong parity or used before (§6.4.2.1). A player's are even, the relay's odd.
- `DUPLICATE_TRACK_ALIAS`: a PUBLISH reuses the alias of another open track (§3.1.3). Two publications of one track may share an alias.
- `PROTOCOL_VIOLATION`, for any of:
  - a request stream that does not begin with a request;
  - a message other than GOAWAY on the control stream;
  - a message other than PUBLISH_DONE, REQUEST_UPDATE or GOAWAY on a PUBLISH stream;
  - a malformed datagram;
  - a control stream that ends while the connection stays open (after 1 s, as a peer ending its session may reset the stream first).

Malformed messages on request streams, and malformed data streams, are read as an ordinary end. The pinned library reports them that way.

Each object is an Event Timeline document. Its records are checked the way `packages/cmcd` checks them: both are tested against `dev/conformance/cmcd/records.json`. Records that pass are written to ClickHouse in batches.

## Prerequisites

- **Docker** with Compose, for ClickHouse and Grafana.
- **A Rust toolchain**, to build and run the collector.
- **A TLS certificate that browsers trust.** Players connect over WebTransport, so the collector uses the relay's mkcert certificate, `cert/cert.pem` and `cert/key.pem` (the [README](../../README.md#run-it) creates it). It must cover the host players connect to (`localhost` for local runs).

Run every command below from the repository root: the default certificate paths are relative to it.

## Start it

1. **Start ClickHouse (port 8123) and Grafana (port 3000).** Both bind to localhost only.

   ```bash
   docker compose --env-file deploy/.env.development -f deploy/compose.dev.yaml up -d
   ```

   On first start, with an empty volume, ClickHouse creates two users from `deploy/clickhouse/users.sql`: `cmcd_writer` for the collector and `cmcd_grafana`, read-only, for Grafana. It also creates `cmcd_vector`, insert-only, for Vector (`deploy/clickhouse/vector-user.sql`). Each is limited to the `cmcd` database. The passwords of these users, of the `default` admin user and of Grafana's `admin` are in `deploy/.env.development`, committed for local use. They differ from the compose defaults (`cmcd`, Grafana `admin`): on a stack started without the file, the users have the defaults, and the collector, which takes its password from the file, cannot log in.

   A volume from before these users has no users yet. Create them once, with the passwords of the running container:

   ```bash
   docker exec demo-cmcd-clickhouse-1 /cmcd/create-users.sh
   ```

2. **Start the collector.** It listens on UDP 4443 for both WebTransport and raw QUIC, and creates the `cmcd` database and its table at startup. `--relay-url` also subscribes it to the relay, for the Relay target; leave it out to store the Collector target only:

   ```bash
   (. deploy/.env.development; export CMCD_CLICKHOUSE_PASSWORD; exec cargo run -p cmcd-collector -- --relay-url moqt://127.0.0.1:4433)
   ```

   Use the address the relay listens on (`--host` of the relay): `localhost` resolves to `::1` first, where a relay started with `--host 127.0.0.1` does not listen. Once ready, it logs:

   ```
   INFO cmcd_collector: cmcd-collector/0.1.0+<commit> listening on UDP port 4443 (WebTransport https://, raw QUIC moqt://), namespace prefix /cmcd, writing to http://localhost:8123, subscribing to relay moqt://127.0.0.1:4433 (relay column "127.0.0.1:4433")
   INFO cmcd_collector::relay: subscribed to the CMCD tracks on the relay relay=moqt://127.0.0.1:4433 prefix=/cmcd
   ```

   When the relay is down or restarts, the collector logs it once and keeps retrying, from 1 s up to every 30 s; the Collector target keeps working meanwhile.

   It exits at once, naming the cause, if it cannot reach ClickHouse or load the certificate.

## Use it

### With the demo client (`apps/web`)

1. Start a relay and the client, as the [README](../../README.md) describes.
2. On the **Publish** tab, choose a source and under **CMCD** keep **Request from viewers** on.
3. Under **Viewers report to**, choose **Relay**, **Collector**, or both. `vite dev` pre-fills the collector URL with `moqt://localhost:4443`; otherwise set it to the collector's URL. Viewers on other machines need a URL they can reach, and the certificate must cover that host. **Relay** reaches ClickHouse only while a collector runs with `--relay-url`.
4. Click **Go Live**, then open the watch URL and click **Connect**.

Each viewer's **Watch** tab lists its CMCD targets, `→ cmcd/relay/<namespace> · <relay host>` and `→ cmcd/collector/<namespace> · <collector host>`, with the number of reports sent. Chrome pauses video-only media in hidden tabs, and until playback starts a player reports only `sta=s` (starting). A silent audio track (Screen Share, Test Source) keeps a hidden viewer playing; a publisher with only a Camera has none, so keep its viewers visible.

### With any other publisher

Add a CMCD entry to `publishTracks` in the catalog, with `connectionUri` pointing at the collector; without `connectionUri`, players publish it on the relay, for a collector subscribed there. Its namespace must start with the collector's prefix (`cmcd` by default), and two entries need different namespaces or names (MSF-01 §5.2.3):

```json
"publishTracks": [
  {
    "namespace": "cmcd/collector/<your content namespace>",
    "name": "%player-id%",
    "packaging": "eventtimeline",
    "eventType": "urn:cta:cmcd:2026",
    "mimeType": "application/json",
    "connectionUri": "moqt://collector.example.com:4443",
    "cmcdConfig": {
      "events": ["t", "ps", "e"],
      "interval": 5000,
      "enabledKeys": ["sid", "bl", "br", "mtp", "ltc", "msd", "sta", "bsa", "bsda"]
    }
  }
]
```

Any player that implements the CMCD draft sends its reports there. The collector does not care which player sent them, only that the namespace is under its prefix.

### Watch the dashboard

Open <http://localhost:3000>. The **CMCD** dashboard (folder **CMCD**) is the home page and refreshes every 5 seconds. Viewers need no login. `admin` (password `CMCD_GRAFANA_ADMIN_PASSWORD` in `deploy/.env.development`) can sign in, but cannot save the dashboard: it is provisioned read-only, so change `deploy/grafana/dashboards/cmcd.json` instead.

The **Target**, **Namespace** and **Session** variables filter every panel (a session is labeled with the first 8 characters of its `sid`). **Target** takes one route at a time: a viewer reporting to both targets sends every report twice, and no panel should count both. A session is live if it reported in the last 20 s, whatever the time range, and its latest `sta` is not `q` (quit).

| Row        | Panel                                 | Shows                                                                       |
| ---------- | ------------------------------------- | --------------------------------------------------------------------------- |
| Now        | Live sessions                         | the number of live sessions                                                 |
| Now        | Playback state of live sessions       | each live session's latest `sta` (playing, rebuffering, paused, …)          |
| Now        | Startup delay (msd)                   | mean ± std of each session's startup delay                                  |
| Now        | Rebuffers (bsa, bsda)                 | total rebuffer count and time across sessions                               |
| Now        | Latest values of live sessions        | mean ± std of `bl`, `ltc`, `mtp`, `br`, one sample per live session         |
| Experience | Playback state (sta) per session      | every reported `sta`, one row per session                                   |
| Experience | Rebuffer ratio per session (bsda)     | growth of `bsda` over the session's time in the range                       |
| Experience | Latency (ltc) per session             | `ltc` over time                                                             |
| Experience | Dropped frames per interval (dfa)     | growth of `dfa` per interval                                                |
| Delivery   | Buffer length (bl) per session        | `bl` over time                                                              |
| Delivery   | Measured throughput (mtp) per session | `mtp` over time                                                             |
| Delivery   | Encoded bitrate (br) per session      | `br` over time                                                              |
| Delivery   | Playhead bitrate (pb) per session     | `pb` over time                                                              |
| Delivery   | Reports per target                    | per session and target, ignoring **Target** and **Namespace**: groups, gaps |
| Events     | Event mix (e)                         | records per `e` token over time, with totals                                |
| Events     | Backgrounded sessions (bg)            | share of sessions reporting `bg` per interval                               |
| Events     | Errors (ec)                           | records carrying error codes                                                |
| Records    | Records                               | the latest 500 records, with the full JSON of each (the row is collapsed)   |

### Query the data yourself

Open a SQL shell in the ClickHouse container, as the `default` admin (the container passes its password):

```bash
docker exec -it demo-cmcd-clickhouse-1 clickhouse-client
```

Example queries are in [Storage](#storage).

`system.session_log` records each login, failed ones included, with its user and interface (`deploy/clickhouse/session-log.xml`). It shows which user each app logs in as:

```sql
SELECT event_time, type, user, interface FROM system.session_log ORDER BY event_time DESC LIMIT 20
```

## Check that it works

With a publisher live and one viewer connected:

1. **Collector log.** Each viewer reporting to the Collector target logs `player connected`, then `CMCD publication accepted namespace="cmcd/collector/…"`; one reporting to the Relay target only connects to the relay, so the collector logs only the second, with `cmcd/relay/…`, and only with `--relay-url`. Closing a viewer logs `CMCD publication ended … status=TrackEnded`, then (Collector target) `player disconnected`.
2. **ClickHouse.** The count grows every few seconds:

   ```bash
   docker exec demo-cmcd-clickhouse-1 clickhouse-client \
     -q "SELECT target, uniqExact(sid) AS sessions, count() AS records FROM cmcd.records GROUP BY target"
   ```

3. **Grafana.** **Live sessions** shows the number of connected viewers.

## Stop it

- The collector: `Ctrl-C`. Before exiting, it writes the records still queued, waiting at most 5 s.
- ClickHouse and Grafana: `docker compose -f deploy/compose.dev.yaml stop`, which keeps the data. Use `down -v` to delete the stored records too.

## Container image

`apps/collector/Dockerfile` builds the image from the repository root, with the submodule checked out: `docker build -f apps/collector/Dockerfile --build-arg COMMIT="$(git rev-parse --short HEAD)" .`. Its entry point is `cmcd-collector`, so the [options](#options) follow the image name. It runs as a non-root user and includes the CA certificates that `--relay-url` needs.

The **Collector Image** workflow (`.github/workflows/collector.yml`) publishes it as `ghcr.io/moqtail/demo-cmcd/collector` (`linux/amd64`), from `moqtail/demo-cmcd` only:

| Event                                                    | Tags                                                     |
| -------------------------------------------------------- | -------------------------------------------------------- |
| a push to `main`                                         | `main`, `sha-<commit>`                                   |
| a `collector@<version>` tag                              | `<version>`, `latest`                                    |
| a pull request, a manual run on another branch, any fork | none: it builds and checks the image, and pushes nothing |

## Options

| Option                          | Default                      | Meaning                                                             |
| ------------------------------- | ---------------------------- | ------------------------------------------------------------------- |
| `--port`                        | `4443`                       | UDP port, on all interfaces                                         |
| `--cert-file`, `--key-file`     | `cert/*.pem`                 | TLS certificate and key, read again every hour (below)              |
| `--namespace-prefix`            | `cmcd`                       | only tracks under this prefix are accepted                          |
| `--clickhouse-url`              | `http://localhost:8123`      | ClickHouse HTTP interface, `http://` or `https://`                  |
| `--clickhouse-user`             | `cmcd_writer`                | ClickHouse user; the password comes from `CMCD_CLICKHOUSE_PASSWORD` |
| `--stdout`                      | off                          | records and logs to stdout as JSON lines, not ClickHouse (below)    |
| `--max-connections`             | `10000`                      | connections served at once; more are refused                        |
| `--max-connections-per-address` | `256`                        | connections from one IP address (IPv6: its /64) served at once      |
| `--allowed-origin`              | none: every origin           | origin of a page that may connect over WebTransport; repeatable     |
| `--max-publications`            | `16`                         | PUBLISH requests accepted per player connection                     |
| `--relay-url`                   | none                         | relay to subscribe to (`moqt://host[:port]`), for the Relay target  |
| `--relay-max-publications`      | `4096`                       | CMCD tracks the relay may push at once                              |
| `--relay-name`                  | `host:port` of `--relay-url` | the relay's name in the `relay` column of the records it pushes     |
| `--relay-only`                  | off                          | the relay's tracks only: no listening port, no certificate (below)  |

With `https://`, the collector checks the ClickHouse certificate against Mozilla's root certificates, built into it: a certificate from a public CA works, a local mkcert one does not. `--relay-url` checks the relay's certificate against the host's CA store. A shared ClickHouse needs the users of `deploy/clickhouse/users.sql`; [docs/deployment.md](../../docs/deployment.md) covers the production stack, and [docs/relay-collectors.md](../../docs/relay-collectors.md) MOQtail's deployment: a relay-only collector on each relay machine, with `--stdout` and Vector.

`--allowed-origin` takes an origin as browsers send it, `https://host[:port]` in lower case, without a path or the default port. With it, a WebTransport session from another origin, or without an `Origin` header, gets 403 (logged at most once per 10 s, with the count), and raw QUIC is refused in the TLS handshake: it carries no origin, and browsers cannot use it. The Relay target is not affected, as the collector dials the relay. A browser sets `Origin` and a page cannot change it, so the option keeps out pages of other sites; any other client can send any `Origin`, so it does not keep out scripts.

`--max-connections-per-address` bounds what one client can hold of `--max-connections`. A connection counts once it is admitted, until it closes: over raw QUIC at the end of the handshake, which proves its address; over WebTransport at its request, after the origin check. One more gets HTTP 429 over WebTransport, or a raw-QUIC close with MOQT `INTERNAL_ERROR` and the reason `too many connections from this address` (logged at most once per 10 s, with the count). An IPv4-mapped address counts as IPv4, an IPv6 address by its /64. The default is large because a NAT, as on a conference Wi-Fi, puts many viewers behind one address. The collector must see the clients' own addresses: behind a proxy that replaces them, every client shares one limit. A connection that is not admitted within 10 s (the handshake, and the WebTransport request) is closed: the QUIC idle timeout does not end a client that only acknowledges the collector's keep-alives, and such a client would hold a slot of `--max-connections` with no limit per address.

The collector reads `--cert-file` every hour. When its contents change, as after a renewal, it loads the certificate and the key again and logs `certificate … reloaded`: new connections get the new certificate, open ones keep theirs. If the new files do not load (for example, the key does not match the certificate yet), it logs a warning, keeps the old certificate, and tries again an hour later.

A collector next to a relay that players never connect to runs with `--relay-only`: it dials the relay, and opens no listening port. It needs `--relay-url`, and refuses the options of the player route: `--port`, `--cert-file`, `--key-file`, `--max-connections`, `--allowed-origin`, `--max-connections-per-address` and `--max-publications`. If the relay subscription stops for a reason other than a shutdown, the collector exits with an error, so that a restart policy starts it again. Several such collectors, one next to each relay, store into one ClickHouse; `--relay-name` tells their rows apart.

`RUST_LOG` sets the log level (default `info`). At `debug`, every record is logged.

### JSON lines on stdout

With `--stdout`, the collector does not connect to ClickHouse. It writes each record and each log line to stdout as one JSON object per line, for a log shipper such as Vector that reads the container's output and routes each line by its `type`:

- `cmcd`: a record, with the columns of [`cmcd.records`](#storage). `data` is an object, and the times are in ms since the Unix epoch, as ClickHouse reads them into `DateTime64(3)`. So a shipper can insert the line into `cmcd.records` as `JSONEachRow`, with `input_format_skip_unknown_fields = 1` for `type`.

  ```json
  {
    "type": "cmcd",
    "received_at": 1762339200123,
    "ts": 1762339200000,
    "namespace": "cmcd/relay/moqtail/red-fox",
    "player": "p",
    "group_id": 7,
    "target": "relay",
    "relay": "relay-1.moqtail.dev:443",
    "sid": "s1",
    "data": { "v": 2, "e": "t", "sid": "s1", "ltc": 812 }
  }
  ```

- `app`: a log line: `time` (RFC 3339, UTC), `level`, `target` (the Rust module), `message`, and `fields`, the event's other fields, absent when it has none. The MOQtail library logs through it too.

  ```json
  {
    "type": "app",
    "time": "2026-11-05T10:59:53.432302Z",
    "level": "WARN",
    "target": "cmcd_collector::relay",
    "message": "relay subscription lost (connection closed), reconnecting",
    "fields": { "relay": "moqt://relay-1.moqtail.dev:443" }
  }
  ```

One thread writes stdout, and writes each line whole, so the two kinds never mix within a line. If the reader stalls, only that thread waits: the collector keeps serving the relay, drops records once its queue is full (`record writer is behind`), and drops log lines too, then reports how many (`stdout is behind, log lines dropped`). Warnings and errors, such as `record writer is behind` with its count, are kept aside instead and written once the reader resumes, up to 64 of them; more are dropped and counted. If a write fails, as when the reader closes the pipe, the collector says so on stderr and exits with an error, so that a restart policy starts it again. A closed file descriptor 1 is the exception: Rust's stdout ignores writes to it, so nothing is reported.

For example, to accept `metrics/…` tracks on port 5443 against another ClickHouse server:

```bash
CMCD_CLICKHOUSE_PASSWORD=… cargo run -p cmcd-collector -- \
  --port 5443 --namespace-prefix metrics --clickhouse-url http://clickhouse.internal:8123
```

## Storage

[`schema.sql`](schema.sql) creates `cmcd.records`, one row per record.

| Column                            | Contents                                                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `received_at`                     | the collector's clock; aggregate by it, because players' clocks can be skewed                                          |
| `ts`                              | the record's own index `t`, on the player's clock                                                                      |
| `namespace`, `player`, `group_id` | the track the record came on (`player` is its name, resolved from `%player-id%`) and the group that carried it         |
| `target`                          | the route: `collector` (the player connected here) or `relay` (pushed by the relay); older rows read `collector`       |
| `relay`                           | the relay that pushed the record (`--relay-name`); empty for the `collector` target, and in rows older than the column |
| `sid`                             | the session id, also a column of its own because the table is sorted by it                                             |
| `data`                            | every CMCD key of the record, in ClickHouse's native `JSON` type                                                       |

`data.ltc` and `data.pt` compare the player's clock with the publisher's, so they are only as accurate as the two clocks agree (see [Known limitations](../../docs/known-limitations.md)).

### Every CMCD key is a typed column of `data`

`data` declares all 28 CMCD keys, each with a fixed type, so ClickHouse stores each key as its own column: `data.ltc`, `data.sta`, `data.bl`, `data.pr`, and so on. Read them like any other column, e.g. `SELECT data.ltc`.

The collector stores every key in one form, whether the player sent it as typed JSON or as SFV strings:

| CMCD type    | Keys                                      | Stored as                                            | Example                                 |
| ------------ | ----------------------------------------- | ---------------------------------------------------- | --------------------------------------- |
| integer      | `dfa ltc msd pt sn v`                     | `Nullable(Int64)`                                    | `"812"` or `812` → `812`                |
| decimal      | `pr`                                      | `Nullable(Float64)`                                  | `"1.5"` → `1.5`                         |
| boolean      | `bg bs`                                   | `Nullable(Bool)`                                     | `"?1"` or `true` → `true`               |
| token        | `e sta st`                                | `LowCardinality(Nullable(String))`                   | `"p"`                                   |
| string       | `cen cid cs sid`                          | `Nullable(String)`                                   | `"\"abc\""` → `abc`                     |
| integer list | `bl br bsa bsd bsda lb mtp pb tb tbl tpb` | `Map(LowCardinality(String), Int64)`, by object type | `(4100;v 900;a)` → `{'v':4100,'a':900}` |
| string list  | `ec`                                      | `Array(String)`                                      | `("E1" "E2")` → `['E1','E2']`           |

- An absent key reads as `NULL`, or as an empty map or array for lists, so a real `0` stays distinguishable from a missing value. Aggregates such as `avg` skip NULLs.
- In an integer list, each item goes under its CTA-5004-B object type (`m a v av i c tt k o`). Items of the same type are summed. Items without an object type go under `'_'`, so a plain `mtp=25400` becomes `{'_':25400}`. Other parameters are ignored, so players cannot add map keys of their own.

### Shorthand columns

For the most used keys, the table also has columns computed from `data` when read. They take no storage.

| Column                              | Value                                                                 |
| ----------------------------------- | --------------------------------------------------------------------- |
| `cid`, `event`, `sta`, `ltc`, `msd` | `data.cid`, `data.e`, `data.sta`, `data.ltc`, `data.msd`              |
| `bl`, `br`, `mtp`, `bsa`, `bsda`    | the list's video (`v`) item, else the sum of all its items, else NULL |

Rows expire after 30 days.

### Example queries

A viewer reporting to both targets has each report stored twice, once per `target`: filter by one target before aggregating.

```sql
-- Sessions that reported in the last 20 seconds
SELECT uniqExact(sid) FROM cmcd.records WHERE received_at > now64(3) - INTERVAL 20 SECOND;

-- Mean and population std of the video buffer length over the last minute
SELECT avg(bl), stddevPop(bl) FROM cmcd.records WHERE received_at > now() - INTERVAL 1 MINUTE;

-- Audio and video buffer length separately
SELECT sid, avg(data.bl['v']) AS video_ms, avg(data.bl['a']) AS audio_ms
FROM cmcd.records WHERE mapContains(data.bl, 'a') GROUP BY sid;

-- Rebuffers per session (bsa is a running total, so take each session's latest)
SELECT sid, argMax(bsa, received_at) AS rebuffers FROM cmcd.records GROUP BY sid;

-- Any other key: playback rate, stream type, error codes
SELECT data.pr, data.st, data.ec FROM cmcd.records WHERE notEmpty(data.ec);

-- Export for processing elsewhere, one column per key (from clickhouse-client)
SELECT received_at, sid, data.e AS e, data.sta AS sta, data.bl AS bl, data.ltc AS ltc, data.pr AS pr
FROM cmcd.records INTO OUTFILE 'cmcd.parquet' FORMAT Parquet;
```

### Changing the schema

The collector creates the table only if it does not exist, so a change to `schema.sql` does not reach an existing table. Locally, recreate it by dropping the stored records, then restart the collector:

```bash
docker compose -f deploy/compose.dev.yaml down -v
docker compose --env-file deploy/.env.development -f deploy/compose.dev.yaml up -d
```

Without `--env-file`, ClickHouse creates its users with the default passwords, and the collector cannot log in.

## Troubleshooting

| Symptom                                                                                                                                                   | Cause and fix                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The collector exits with `applying the schema on http://localhost:8123`                                                                                   | ClickHouse is not running, the password differs, or `cmcd_writer` does not exist. Start the compose stack, start both with `deploy/.env.development`, and create the users on an older volume ([Start it](#start-it)). |
| The collector exits with `starting the QUIC endpoint`                                                                                                     | The certificate is missing, or the port is in use. Check `--cert-file`/`--key-file` and that you run from the repository root; `lsof -nP -iUDP:4443` shows who holds the port.                                         |
| The Watch tab shows the CMCD target as failed, and the collector logs nothing                                                                             | The browser could not connect. Check that the collector is running, that the **CMCD collector** URL is right, and that the browser trusts the certificate for that host.                                               |
| The collector logs `PUBLISH refused: this collector accepts CMCD tracks only`                                                                             | The track's namespace is outside `--namespace-prefix`. Make the catalog entry's namespace start with the prefix, or change the prefix.                                                                                 |
| The collector logs `invalid Request ID closes the session`, `unexpected message on …`, `control stream failed` or `malformed datagram closes the session` | The peer broke draft-ietf-moq-transport-22, and the collector closed its session ([How players reach it](#how-players-reach-it)). Check that the player or relay speaks draft-22.                                      |
| Rows arrive, but `bl` and `msd` stay empty and `sta` is `s`                                                                                               | The player never started playing, usually because its tab is hidden and the catalog has no audio track (Camera only). Keep the viewer window visible.                                                                  |
| The collector logs `record writer is behind, CMCD records dropped`                                                                                        | ClickHouse is too slow or unreachable, or with `--stdout`, the reader of stdout (the log shipper). Records are dropped rather than queued in memory; check ClickHouse or the shipper.                                  |
| Grafana panels show "No data"                                                                                                                             | No records in the selected time range. Check the ClickHouse count query above, and the dashboard's time range.                                                                                                         |

## Limits

Reports come from untrusted players.

- A payload over 64 KiB is not parsed or stored. It is still read in full first: `moqtail-rs` has no object size limit yet.
- A data stream for a track alias that no PUBLISH named is read to its end and dropped. A track stays known for 5 s after its PUBLISH request ends, for objects still in flight; its alias is free again at once.
- A connection may open up to two data streams per publication at once (a group's stream can still be open when the next group's starts), plus its control streams. The relay connection counts `--relay-max-publications` publications. QUIC's default of 100 streams would let only 99 viewers report through the relay at a time.
- A second PUBLISH of a track already open on the connection is refused (UNINTERESTED), so its records are not stored twice. If the publisher gives it the same Track Alias as the open one (draft-22 §3.1.3 allows it) and sends objects before it reads the refusal, those objects cannot be told apart from the open track's and are stored again. The relay at the pin assigns aliases per subscription by default.
- The collector remembers the last 1024 Request IDs of a connection. An older ID is refused as if it were a duplicate.
- On the relay route, reports the relay received while the collector was not subscribed are not pushed later: a collector restart loses the reports made meanwhile.
- Rows are queued (8192) and written in batches of up to 10 000 rows, or once a second. When ClickHouse falls behind, new rows are dropped rather than held. A batch that fails to write is lost.
- Repeated problems (oversized or non-JSON payloads, dropped rows, write failures) are logged at most once every 10 seconds per kind, with the count since the previous line, so a noisy player cannot flood the log.

Not done yet:

- Authorization: `apps/web` sends the catalog's `token` as the PUBLISH's AUTHORIZATION TOKEN, but the collector does not check it.
- The connection setup code is copied from the relay, and the relay dial from the moqtail client, rather than shared through `moqtail-rs`.

## Development

| Path (`/` is the repository root) | Contents                                                                  |
| --------------------------------- | ------------------------------------------------------------------------- |
| `src/main.rs`                     | startup, the accept loop, WebTransport or raw QUIC by ALPN                |
| `src/config.rs`                   | command-line options and the QUIC endpoint                                |
| `src/admission.rs`                | which connections are served: allowed origins, the limit per address      |
| `src/test_support.rs`             | test helpers: certificates, endpoints, raw-QUIC and WebTransport clients  |
| `src/session.rs`                  | one player or relay connection: SETUP, PUBLISH admission, reading objects |
| `src/relay.rs`                    | the relay subscription: connect, SETUP, SUBSCRIBE_TRACKS, retry           |
| `src/record.rs`                   | record validation and the row each record becomes                         |
| `src/sink.rs`                     | the queue and the batched ClickHouse writer                               |
| `src/json_lines.rs`               | `--stdout`: the stdout thread, the record and log line formats            |
| `schema.sql`                      | the `cmcd.records` table                                                  |
| `/deploy/`                        | the ClickHouse and Grafana stack, with the dashboard                      |

Run the tests:

```bash
cargo test -p cmcd-collector
```

Three tests are skipped unless you ask for them. Two need the compose stack running: the ClickHouse round trip, which writes as `cmcd_writer`, reads back as `default` and then deletes its rows; and the privilege limits of `cmcd_writer`, `cmcd_grafana` and `cmcd_vector`:

```bash
(. deploy/.env.development; export CMCD_CLICKHOUSE_PASSWORD CMCD_CLICKHOUSE_ADMIN_PASSWORD CMCD_GRAFANA_PASSWORD CMCD_VECTOR_PASSWORD
 CMCD_CLICKHOUSE_URL=http://localhost:8123 cargo test -p cmcd-collector -- --ignored stores_rows limits_each_user)
```

The relay route load test needs a relay. It opens 150 CMCD tracks through it, each holding its data stream open, and checks every one reaches the collector over its one relay connection (more than QUIC's default of 100 concurrent streams):

```bash
CMCD_TEST_RELAY_URL=moqt://127.0.0.1:4433 cargo test -p cmcd-collector -- --ignored relay_route
```

To change what a valid record is, edit `dev/conformance/cmcd/records.json` first, then fix whichever receiver fails (see [conformance.md](../../docs/conformance.md)).
