# MOQtail CMCD demo

Players watching a live MOQT stream report CMCD v2 (CTA-5004-B, Event Mode) back over MOQT, following [draft-wilaw-moq-cmcd-event-timeline-00](https://datatracker.ietf.org/doc/draft-wilaw-moq-cmcd-event-timeline/): straight to a collector, through the relay, or both ([How viewers report CMCD](#how-viewers-report-cmcd)). The collector stores the reports in ClickHouse, and a Grafana dashboard shows them live.

It is built on [MOQtail](https://github.com/moqtail/moqtail) (draft-ietf-moq-transport-22), pinned as a git submodule. The catalog and media tracks follow the MOQT Streaming Format, draft-ietf-moq-msf-01, with CMAF-packaged media as draft-ietf-moq-cmsf-01 defines it. Where the demo departs from them is under [Known limitations](#known-limitations).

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

## Catalog and media

- **Publisher.** **Go Live** announces the namespace and publishes a `catalog` track and the tracks of each source ([Sources](#sources)).
  - Media is CMAF, as CMSF-01 packages it: each object holds one CMAF chunk (a video frame, or a few Opus packets), and each group starts with a keyframe.
  - Each track's init segment is in the catalog's `initDataList`, named by the track's `initRef` (CMSF-01 §3.1). Every media track is marked `isLive`.
  - The catalog goes out as soon as every track has its init segment, and no media object goes before it (MSF-01 §11.2). An unchanged catalog is sent again every 10 s, for caches.
  - Group IDs start at the wall clock in ms, so a later **Go Live** under the same namespace continues above the earlier groups (MSF-01 §6.1).
- **Viewer.** **Connect** opens one session to the relay and subscribes once to the catalog, from the Next Object with a fill of the current group (MOQT §3.5), so the latest catalog arrives at once. MSF-01 §5 asks for a Joining FETCH (offset 0), which draft-22 no longer has; the fill is its replacement.
  - The latest catalog arrives at once: 30–42 ms after **Connect** against the local relay.
  - Later catalogs come over the subscription and refresh the track list.
  - Track switches play from the catalog the session already holds.
  - The viewer reads catalogs of version `draft-01` only (MSF-01 §5.1.1).
- **Watch URL.** The app's address with `?url=` and an MSF URL that names the catalog track: `moqt://<relay>#msf:<namespace>--catalog` (MSF-01 §11.1).

## How viewers report CMCD

### Targets

On the **Publish** tab, under **CMCD**, the publisher asks viewers to report and chooses where: **Relay**, **Collector**, or both (Collector alone by default). The catalog then lists one CMCD publish track per target (draft-wilaw-moq-cmcd-event-timeline §4.1), each in its own namespace, because MSF-01 §5.2.3 requires track names unique per namespace:

| Target    | Track                             | `connectionUri` | Reaches the collector                                                                                                             |
| --------- | --------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Relay     | `cmcd/relay/<ns>/<player-id>`     | none            | through the relay: the collector, run with `--relay-url`, sends `SUBSCRIBE_TRACKS cmcd`, and the relay pushes it every CMCD track |
| Collector | `cmcd/collector/<ns>/<player-id>` | the collector   | directly: the viewer connects to the collector and publishes the track there                                                      |

The relay knows nothing about CMCD: it re-publishes the track like any other.

### Connections

MSF-01 §5.2.36 decides where a viewer publishes each track: with a `connectionUri`, it MUST open a new connection to that URI; without one, it SHOULD publish on the connection that delivered the catalog. Each viewer therefore opens:

| Targets   | WebTransport session to the relay | WebTransport session to the collector |
| --------- | --------------------------------- | ------------------------------------- |
| Relay     | catalog, media, `cmcd/relay/…`    | none                                  |
| Collector | catalog, media                    | `cmcd/collector/…`                    |
| Both      | catalog, media, `cmcd/relay/…`    | `cmcd/collector/…`                    |

- The viewer opens its relay session on **Connect** and keeps it, with its one catalog subscription, across track switches. On a new **Connect** or a reset, it closes the session only after the CMCD session has sent its last report and PUBLISH_DONE. The demo closes the WebTransport session itself, as the pinned library's `disconnect()` leaves it open; so does the Collector target.
- If the relay session ends, playback stops with an error, and the targets still connected report `e` with `ec` `RELAY_CONNECTION_LOST`, then `sta=f`; the Relay target ends with the session (see [Known limitations](#known-limitations)).
- The publisher has one session to the relay. The collector has one raw-QUIC connection to it (ALPN `moqt-22`), which carries every viewer's Relay target.
- Measured with `dev/e2e/hidden-viewer.mjs`:
  - with `TARGETS=relay` and `both`, the relay sees one WebTransport session for the publisher and one per viewer;
  - with `RECONNECTS`, each new **Connect** ends the previous session at the relay and at the collector.

### Duplicate reports

With both targets, a viewer sends every report twice, once per target, with the same `sid`. Each copy belongs to its own report stream: `sn` is numbered, `bs` and `bsd` derived, and `msd` sent once per target (CTA-5004-B), so the copies are never merged. The collector stores each record with its route in `target` (`collector` or `relay`). The dashboard's **Target** variable shows one route at a time, so no panel counts a viewer twice, and **Reports per target** compares what each route delivered. Filter by `target` in your own queries too ([Storage](apps/collector/README.md#storage)).

## Layout

| Path                   | Contents                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `apps/web`             | the browser app: a Publish tab (camera, screen or Test Source) and a Watch tab (player)                             |
| `apps/collector`       | the CMCD collector: a standalone MOQT endpoint writing to ClickHouse ([README](apps/collector/README.md))           |
| `packages/msf`         | the catalog fields the library's model lacks (publish tracks, init data, version) and MSF URLs                      |
| `packages/media`       | browser MOQT media: CMAF muxers, relay connection, catalog subscription, player, live-edge buffer, publish pipeline |
| `packages/cmcd`        | CMCD encoder, reporter, reporting session (one publish track per target) and player metrics                         |
| `deploy`               | the local stack (ClickHouse, Grafana) and the production stack, everything in Docker ([deploy](docs/deployment.md))     |
| `dev/conformance/cmcd` | report validation vectors both receivers are tested against ([conformance.md](docs/conformance.md))                 |
| `vendor/moqtail`       | MOQtail, pinned (submodule): the TypeScript library, the Rust library and the relay                                 |

`apps/web` began as a copy of MOQtail's `apps/client-js`.

## Prerequisites

- Node.js 22 or newer, a Rust toolchain, Docker with Compose.
- [mkcert](https://github.com/FiloSottile/mkcert#installation), for a local certificate browsers trust.
- Chrome, with `chrome://flags/#webtransport-developer-mode` enabled so WebTransport accepts the local certificate.

## Set up

```bash
git clone --recursive https://github.com/burak-kara/demo-cmcd.git
cd demo-cmcd
npm ci
npm run setup    # builds the pinned moqtail TypeScript library
npm run build    # packages/msf, cmcd and media, then apps/web

# One certificate for the relay and the collector
mkcert -install
mkcert -key-file cert/key.pem -cert-file cert/cert.pem localhost 127.0.0.1 ::1
```

Run every command from the repository root.

## Run it

Each in its own terminal:

```bash
# 1. Relay (from the pinned MOQtail), on UDP 4433
cargo run --manifest-path vendor/moqtail/Cargo.toml -p relay -- \
  --host 127.0.0.1 --port 4433 --cert-file cert/cert.pem --key-file cert/key.pem

# 2. ClickHouse (8123) and Grafana (3000)
docker compose --env-file deploy/.env.development -f deploy/compose.dev.yaml up -d

# 3. Collector, on UDP 4443, also storing what viewers report on the relay; it gets only its
#    ClickHouse password from deploy/.env.development
(. deploy/.env.development; export CMCD_CLICKHOUSE_PASSWORD; exec cargo run -p cmcd-collector -- --relay-url moqt://127.0.0.1:4433)

# 4. Web app
npm --workspace web run dev
```

Then, in Chrome:

1. Open the dev server URL and switch to the **Publish** tab.
2. Enable **Test Source**, under **CMCD** keep **Request from viewers** on, choose where viewers report it under **Viewers report to** (**Relay**, **Collector** or both), and click **Go Live**.
3. Open the **Watch URL** shown in the panel, in one or more tabs, and click **Connect**.
4. Open the dashboard at <http://localhost:3000>.

Or let `node dev/manual/open-tabs.mjs [tabs]` open these in a throwaway Chrome Canary: the Publish tab, and 5 s after you go live, `tabs - 1` watch tabs on the Watch URL (`tabs` defaults to 4), two per split view, each connected; the dashboard opens in a second window at the top of the screen, behind them. Its header lists the options. Quit with Ctrl-C, not by closing Chrome: the script then closes the tabs one at a time ([Known limitations](#known-limitations)).

The script runs `/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary` (macOS). On another system or install location, point `CHROME` at a Chrome 155+ binary, e.g. `CHROME=google-chrome-canary` on Linux; older Chrome opens the tabs without split views.

The dev server pre-fills the relay (`moqt://127.0.0.1:4433`) and the **CMCD collector** (`moqt://localhost:4443`) from `apps/web/.env.development`; override them in the untracked `apps/web/.env.development.local`. Production builds start with `moqt://relay.moqtail.dev` and the collector on the host that serves the page (`moqt://<host>`), as the production stack serves both under one name ([deploy](docs/deployment.md)).

### Sources

| Source       | Tracks                     | Video                                                          |
| ------------ | -------------------------- | -------------------------------------------------------------- |
| Camera       | `camera`                   | the camera's size and frame rate, keyframe every 2 s           |
| Screen share | `screen`, `screen-audio`   | up to 1280×720 at the capture's frame rate, keyframe every 2 s |
| Test Source  | `test-video`, `test-audio` | 1280×720 at 10 fps, keyframe every second                      |

- The `-audio` tracks are silent. They keep a viewer in a background tab playing: Chrome pauses video-only media in hidden tabs. A muted viewer can still be paused there, and reports the pause.
- Screen share encodes the latest captured frame on a steady clock, because Chrome delivers frames only when the screen changes: a viewer can join a still screen.
- **Embed timestamp** stamps the wall-clock time on the camera or screen video; the Test Source always shows it.

The [collector's README](apps/collector/README.md) covers the collector, the dashboard, the stored records and troubleshooting.

## Test

```bash
npm test                                                   # the packages and apps/web
cargo test                                                 # the collector
cargo clippy --all-targets --all-features -- -D warnings
npm run format && cargo fmt --check
```

`dev/e2e/hidden-viewer.mjs` runs a publisher and a viewer in hidden Chrome tabs against the local stack; its header lists the setup and options (track switches, reconnects, targets). Three collector tests need running services and are skipped by default: the ClickHouse round trip, the users' privilege limits and a relay route load test ([collector README](apps/collector/README.md#development)).

## The moqtail pin

`vendor/moqtail` is pinned to a commit of `moqtail/moqtail` main (draft-22). `npm` resolves `moqtail` to the submodule's `libs/moqtail-ts` (a workspace), and the collector depends on its `libs/moqtail-rs` by path. To move the pin:

```bash
git -C vendor/moqtail fetch origin
git -C vendor/moqtail checkout <commit>
git add vendor/moqtail
npm install && npm run setup && npm run build && npm test && cargo test
```

MOQtail now publishes draft-22 releases (npm `moqtail` 0.15.0 and crate `moqtail` 0.17.0, 2026-11-02, the versions the pin builds): the submodule can give way to them. The local relay still runs from the submodule.

## Known limitations

What the pinned MOQtail does not do yet is worked around here or listed below.

- **Ending a CMCD track.** The library drops Objects still queued when a live track's source closes, so the player polls the publication until its last report is written (at most 6 s) before ending the track.
- **CMCD through the relay is best effort.** The relay keeps no CMCD it received while no collector was subscribed: reports made while the collector is down, or before it subscribes, are lost, and the viewer's report count still includes them. The dashboard's **Reports per target** panel shows the gaps. The relay authorizes nothing, so any client can subscribe to every viewer's reports or publish fake ones.
- **One relay session per Connect.** The player and the Relay target share it ([Connections](#connections)). When it ends, or when moqtail-ts ends it after one failed request (it disconnects on any unexpected error in `subscribe`, `publish` and the like), playback stops with an error, reported as `ec` `RELAY_CONNECTION_LOST`, and the Relay target fails until the next **Connect**. A track switch does not reconnect.
- **PUBLISH_DONE goes before the last streams.** moqtail-ts sends it as soon as the track ends, with the number of streams it opened; whether the relay then waits for streams still in flight is not measured, so a CMCD track published on the **relay** may lose its last group. A track published straight to the collector does not: the collector reads every stream to its end.
- **No signal when a publication ends on its own** (a failed write). A CMCD target fails when its connection is lost, not otherwise.
- **Catalog fields.** The library's catalog model drops `publishTracks`, `isLive` and the audio `samplerate` / `channelConfig`, and knows only a per-track `initData`, where CMSF-01 §3.1 puts init segments in an `initDataList` that tracks name by `initRef`. `packages/msf` reads and writes these fields itself, and checks the catalog version.
- **Collector.** The catalog's `token` is not checked, and an oversized object is read in full before it is dropped; see the collector's [Limits](apps/collector/README.md#limits).
- **Who can write CMCD.** Viewers report without a login. A token in the catalog would not change this: the catalog is public, and so is the page's code. In production, the collector accepts WebTransport only from the page it serves (`--allowed-origin`) and limits the connections per address (`--max-connections-per-address`, [Options](apps/collector/README.md#options)). A browser sends its page's `Origin`, so pages of other sites cannot report to it, but any other client can send any `Origin`: a script can still write records. Through the relay, any page or client can publish under `cmcd` on `relay.moqtail.dev`, and the collector stores those records too. With `--allowed-origin`, a native-QUIC client that follows the catalog's `moqt://` URI is refused (MOQT lets a client use either transport). Records expire after 30 days.
- **Clocks.** `ltc` is the viewer's clock minus the publisher's LOC Timestamp, so publisher and viewers need synchronized clocks (NTP); any skew adds to `ltc`. A viewer whose clock is behind the publisher's by more than the actual latency reports no `ltc`. Aggregate over time by `received_at`, not `ts` (see the collector's [Storage](apps/collector/README.md#storage)).
- **Track switch rebuilds the player.** Changing tracks disposes the player and builds another on the same MOQT session, from the catalog the session already holds (one catalog subscription per **Connect**, MSF-01 §5): it creates a new MediaSource and subscribes to the chosen tracks again, instead of changing subscriptions in place. The `s` state after a switch includes that rebuild, not only a MOQT subscription change. Draft-22 allows concurrent subscriptions to a track (MOQT §3.1), so an unsubscribe still in flight when the next player subscribes no longer gets that SUBSCRIBE refused.
- **Catalog join.** MSF-01 §5 says a viewer MUST get the catalog with a Joining FETCH (offset 0), which draft-22 no longer has (draft-20 removed it). The viewer uses its replacement, a SUBSCRIBE from the Next Object with a fill of the current group (MOQT §3.4, §3.5).
- **Audio pairing.** The viewer plays the first audio track of the catalog, whatever video it plays: with several sources, a camera viewer gets `screen-audio` or `test-audio`.
- **Stop sharing.** When the browser ends a screen share, `screen` and `screen-audio` stop, but the publisher stays live and its catalog still lists them.
- **Final report on close.** Closing the tab stops reporting on `pagehide`, but the browser may end the page before the last report (`sta` = `q`) is sent; a session can end without it.

## License

Apache-2.0, see [LICENSE](LICENSE).
