# MOQtail CMCD demo

Viewers of a live MOQT stream report CMCD v2 (CTA-5004-B, Event Mode) back over MOQT, as
[draft-wilaw-moq-cmcd-event-timeline-00](https://datatracker.ietf.org/doc/draft-wilaw-moq-cmcd-event-timeline/)
describes. A collector stores the reports in ClickHouse, and a Grafana dashboard shows them live.
The demo uses MOQT draft-22, MSF-01 and CMSF-01, with [MOQtail](https://github.com/moqtail/moqtail)
as the client library and relay.

Live demo: <https://demo-cmcd.burak-kara.dev> (the dashboard is at `/grafana/`).

```
publisher ──── catalog, media ────► relay ◄═══ one WebTransport session per viewer ═══► player
(apps/web)                            │   ──► catalog, media                          (apps/web)
                                      │   ◄── Relay target: PUBLISH cmcd/relay/<ns>/<id>   │
                                      │                                                    │
                                      │ raw QUIC: SUBSCRIBE_TRACKS cmcd;                   │
                                      ▼ the relay pushes each cmcd/relay/… track           │
                                  collector ◄── Collector target, its own session ─────────┘
                              (apps/collector)       PUBLISH cmcd/collector/<ns>/<id>
                                      │
                                      └──► ClickHouse ──► Grafana (deploy/)
```

## Features

- **Two report routes.** The publisher's catalog asks viewers to report straight to the
  collector, through the relay on the session they watch on, or both.
- **Unmodified relay.** The relay re-publishes CMCD tracks like any other track. The collector
  subscribes to them with SUBSCRIBE_TRACKS.
- **CMSF media.** CMAF tracks with their init segments in the catalog, and one catalog
  subscription per viewer.
- **Collector.** A Rust MOQT endpoint, over WebTransport and raw QUIC, that checks each record and
  writes it to ClickHouse in batches.
- **Dashboard.** Live sessions, playback state, startup delay, rebuffers, latency, bitrates and
  events, per session.
- **One rule set.** The browser library and the collector are tested against the same
  conformance fixture.

## Run it

Requirements: Node.js 22 or newer, a Rust toolchain, Docker with Compose,
[mkcert](https://github.com/FiloSottile/mkcert), and Chrome with
`chrome://flags/#webtransport-developer-mode` enabled.

```bash
git clone --recursive https://github.com/burak-kara/demo-cmcd.git && cd demo-cmcd
npm ci
npm run setup    # builds the pinned moqtail TypeScript library
npm run build
mkcert -install
mkcert -key-file cert/key.pem -cert-file cert/cert.pem localhost 127.0.0.1 ::1
```

Run each command in its own terminal, from the repository root:

```bash
# 1. Relay, on UDP 4433
cargo run --manifest-path vendor/moqtail/Cargo.toml -p relay -- \
  --host 127.0.0.1 --port 4433 --cert-file cert/cert.pem --key-file cert/key.pem

# 2. ClickHouse (8123) and Grafana (3000)
docker compose --env-file deploy/.env.development -f deploy/compose.dev.yaml up -d

# 3. Collector, on UDP 4443, also subscribed to the relay
(. deploy/.env.development; export CMCD_CLICKHOUSE_PASSWORD; exec cargo run -p cmcd-collector -- --relay-url moqt://127.0.0.1:4433)

# 4. Web app
npm --workspace web run dev
```

## Use it

1. Open the dev server URL in Chrome and select the **Publish** tab.
2. Enable **Test Source**. Under **CMCD**, keep **Request from viewers** on, select **Relay**,
   **Collector** or both under **Viewers report to**, and click **Go Live**.
3. Open the **Watch URL** in one or more tabs, and click **Connect**.
4. Open the dashboard at <http://localhost:3000>.

`node dev/manual/open-tabs.mjs` opens all of this in a throwaway Chrome
([Development](docs/development.md#open-tabs)).

## Documentation

- [How it works](docs/how-it-works.md): the catalog and media, the report targets, the sessions
  each viewer opens, duplicate reports and the sources.
- [Collector](apps/collector/README.md): options, the dashboard, the stored records, queries,
  troubleshooting and limits.
- [Known limitations](docs/known-limitations.md).
- [Development](docs/development.md): layout, tests, end-to-end runs and the moqtail pin.
- [Deployment](docs/deployment.md): the production stack on one host.
- [Relay collectors](docs/relay-collectors.md): a relay-only collector on each of MOQtail's relay
  machines, with Vector, ClickHouse and Grafana.
- [Conformance](docs/conformance.md): the fixture that both receivers are tested against.

## License

Apache-2.0, see [LICENSE](LICENSE).
