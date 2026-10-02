# MOQtail CMCD demo

Players watching a live MOQT stream report CMCD v2 (CTA-5004-B, Event Mode) back over MOQT, following [draft-wilaw-moq-cmcd-event-timeline-00](https://datatracker.ietf.org/doc/draft-wilaw-moq-cmcd-event-timeline/). A collector stores the reports in ClickHouse, and a Grafana dashboard shows them live.

It is built on [MOQtail](https://github.com/moqtail/moqtail) (draft-ietf-moq-transport-18), pinned as a git submodule.

```
publisher ── catalog.publishTracks[cmcd, connectionUri] ──► relay ──► player
(apps/web)                                                            (apps/web)
                                                                        │ PUBLISH cmcd/<ns>/<player-id>
                                                                        ▼
                                                                     collector ──► ClickHouse ──► Grafana
                                                                  (apps/collector)        (deploy/)
```

The publisher's catalog asks every viewer to publish a CMCD track and names the collector in its `connectionUri` (MSF-01 §5.2.36). Each viewer watches through the relay and opens a second MOQT connection to the collector for its reports; the relay knows nothing about CMCD.

## Layout

| Path                   | Contents                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `apps/web`             | the browser app: a Publish tab (camera, screen or Test Source) and a Watch tab (player)                   |
| `apps/collector`       | the CMCD collector: a standalone MOQT endpoint writing to ClickHouse ([README](apps/collector/README.md)) |
| `packages/msf`         | MSF catalog extensions and MSF URLs                                                                       |
| `packages/media`       | browser MOQT media: CMAF muxers, player, live-edge buffer, publish pipeline                               |
| `packages/cmcd`        | CMCD encoder, reporter, reporting session and player metrics                                              |
| `deploy`               | ClickHouse and Grafana, with the CMCD dashboard                                                           |
| `dev/conformance/cmcd` | report validation vectors both receivers are tested against ([conformance.md](docs/conformance.md))       |
| `vendor/moqtail`       | MOQtail, pinned (submodule): the TypeScript library, the Rust library and the relay                       |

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
docker compose -f deploy/compose.yaml up -d

# 3. Collector, on UDP 4443
CMCD_CLICKHOUSE_PASSWORD=cmcd cargo run -p cmcd-collector

# 4. Web app
npm --workspace web run dev
```

Then, in Chrome:

1. Open the dev server URL and switch to the **Publish** tab.
2. Enable **Test Source**, keep **Request CMCD from viewers** on, and click **Go Live**.
3. Open the **Watch URL** shown in the panel, in one or more tabs, and click **Connect**.
4. Open the dashboard at <http://localhost:3000>.

Or let `node dev/manual/open-tabs.mjs [tabs]` open these in a throwaway Chrome Canary: the Publish tab, and 5 s after you go live, `tabs - 1` watch tabs on the Watch URL (`tabs` defaults to 4), two per split view, each connected; the dashboard opens in a second window at the top of the screen, behind them. Its header lists the options.

The script runs `/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary` (macOS). On another system or install location, point `CHROME` at a Chrome 155+ binary, e.g. `CHROME=google-chrome-canary` on Linux; older Chrome opens the tabs without split views.

The dev server pre-fills the relay (`moqt://127.0.0.1:4433`) and the **CMCD collector** (`moqt://localhost:4443`) from `apps/web/.env.development`; override them in the untracked `apps/web/.env.development.local`. Production builds default to `moqt://relay.moqtail.dev` and `moqt://cmcd-collector.moqtail.dev`.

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

`dev/e2e/hidden-viewer.mjs` runs a publisher and a viewer in hidden Chrome tabs against the local stack; its header lists the setup.

## The moqtail pin

`vendor/moqtail` is pinned to a commit of `moqtail/moqtail` main, because no release implements draft-18 yet. `npm` resolves `moqtail` to the submodule's `libs/moqtail-ts` (a workspace), and the collector depends on its `libs/moqtail-rs` by path. To move the pin:

```bash
git -C vendor/moqtail fetch origin
git -C vendor/moqtail checkout <commit>
git add vendor/moqtail
npm install && npm run setup && npm run build && npm test && cargo test
```

Once MOQtail publishes a draft-18 release, the submodule can give way to the npm package and the crate.

## Known limitations

What the pinned MOQtail does not do yet is worked around here or listed below:

- **Ending a CMCD track.** The library drops Objects still queued when a live track's source closes, so the player polls the publication until its last report is written (at most 6 s) before ending the track.
- **PUBLISH_DONE reports 0 streams.** A relay does not wait for streams still in flight, so a CMCD track published on the **relay** can lose its last group. A track published straight to the collector does not: the collector reads every stream to its end.
- **No signal when a publication ends on its own** (a failed write). A CMCD target fails when its connection is lost, not otherwise.
- **Catalog fields.** The library's catalog model drops `publishTracks` and the audio `samplerate` / `channelConfig`. `packages/msf` reads and writes them itself.
- **Collector.** The catalog's `token` is not checked, and an oversized object is read in full before it is dropped; see the collector's [Limits](apps/collector/README.md#limits).
- **Clocks.** `ltc` is the viewer's clock minus the publisher's LOC Timestamp, so publisher and viewers need synchronized clocks (NTP); any skew adds to `ltc`. A viewer whose clock is behind the publisher's by more than the actual latency reports no `ltc`. Aggregate over time by `received_at`, not `ts` (see the collector's [Storage](apps/collector/README.md#storage)).
- **Track switch reconnects.** Changing tracks disposes the player and connects to the relay again (new MOQT session, catalog, MediaSource), instead of changing subscriptions on one session. The `s` state after a switch, and any switch time derived from the reports, include connection setup; do not present them as the cost of a MOQT subscription change.
- **Audio pairing.** The viewer plays the first audio track of the catalog, whatever video it plays: with several sources, a camera viewer gets `screen-audio` or `test-audio`.
- **Stop sharing.** When the browser ends a screen share, `screen` and `screen-audio` stop, but the publisher stays live and its catalog still lists them.
- **Final report on close.** Closing the tab stops reporting on `pagehide`, but the browser may end the page before the last report (`sta` = `q`) is sent; a session can end without it.

## License

Apache-2.0, see [LICENSE](LICENSE).
