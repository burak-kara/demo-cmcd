---
name: e2e-hidden
description: End-to-end check with hidden tabs. Starts the relay, ClickHouse, the collector, vite and a throwaway Chrome, runs dev/e2e/hidden-viewer.mjs, checks the CMCD records in ClickHouse, and stops every server by PID.
disable-model-invocation: true
---

# Hidden-tab end-to-end run

Proves a hidden publisher and viewer keep playing, and that the viewer's CMCD reaches ClickHouse.

Optional arguments (environment of step 4):

- `HIDDEN_MS`: the hidden time in ms, default 60000.
- `SOURCE`: `test` (default) publishes the Test Source; `screen` publishes Screen Share of a tab
  with moving content (title `moqtail-e2e-capture`), opened in its own window so that hiding the
  viewer does not hide it. Chrome picks that tab without a picker (flag in step 2); desktop
  capture would need the macOS screen-recording permission.
- `CAPTURE=static` (with `SOURCE=screen`): the shared tab never changes, so Chrome delivers
  almost no frames; the publisher must still send a frame per tick and a keyframe every 2 s.
- `FULLSCREEN=1`: once shown again, the viewer enters and leaves fullscreen (CMCD `pe`, `pc`).
- `SWITCHES` (`SWITCH_GAP_MS`, default 3000): once shown again, the viewer toggles its audio
  track off and on this many times; every switch stays on the same relay session.
- `RECONNECTS`: then the viewer clicks **Connect** this many more times. Each Connect must close
  the previous relay session: the relay log ends one viewer session ("Client disconnected,
  ending control message loop") per new one, and the collector logs a `player disconnected` per
  `player connected`.
- `TARGETS`: where the viewer reports CMCD: `collector` (default), `relay`, or `both`. The
  collector stores the relay route through its relay subscription (`--relay-url`, step 2).

## Rules

- Record each server's PID (`$!`) when you start it; stop exactly those PIDs at the end, also on
  failure. Never kill by port: for UDP, `lsof -i` also matches Chrome's network-service helper.
- Use a throwaway Chrome, not Claude-in-Chrome (occluded window: every tab counts as hidden) and
  not Playwright MCP (pages are never hidden).
- Logs and the Chrome profile go to a fresh temp directory (`mktemp -d`), not the repository.
- Before starting anything, check that nothing already listens on UDP 4433/4443 or TCP 5173/9333.
  If something does, report it and stop: it may be the user's own stack.

## Steps

1. Preconditions: `cert/cert.pem` and `cert/key.pem` exist (README, mkcert); `npm run build`
   has run (or `npm run setup` for the moqtail library).
2. Start, each in the background with its output in the temp directory, recording PIDs:
   - relay:
     `cargo run --manifest-path vendor/moqtail/Cargo.toml -p relay -- --host 127.0.0.1 --port 4433 --cert-file cert/cert.pem --key-file cert/key.pem`
   - ClickHouse and Grafana: `docker compose --env-file deploy/.env.development -f deploy/compose.dev.yaml up -d` (leave them running
     afterwards unless the user started this run with them down; then `docker compose ... stop`).
   - collector, subscribed to the relay:
     `(. deploy/.env.development; export CMCD_CLICKHOUSE_PASSWORD; exec cargo run -p cmcd-collector -- --relay-url moqt://127.0.0.1:4433)`
     (`127.0.0.1`, not `localhost`: `localhost` resolves to `::1` first, where the relay does not
     listen)
   - vite: `npm --workspace web run dev`
   - Chrome:
     `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=<tmp>/chrome --remote-debugging-port=9333 --webtransport-developer-mode --no-first-run --auto-select-tab-capture-source-by-title=moqtail-e2e-capture`
     (without `--webtransport-developer-mode` every WebTransport session fails with "Opening
     handshake failed"; `--auto-select-tab-capture-source-by-title` makes `getDisplayMedia` share
     the harness's capture tab, and only matters for `SOURCE=screen`).
3. Wait until each is ready: the relay and collector logs show they listen (the collector also
   logs `subscribed to the CMCD tracks on the relay`), vite answers on
   `http://localhost:5173/`, `http://127.0.0.1:9333/json/version` answers, ClickHouse is healthy.
4. Run `HIDDEN_MS=<ms> SOURCE=<test|screen> TARGETS=<collector|relay|both> RELAY_URL=moqt://127.0.0.1:4433 node dev/e2e/hidden-viewer.mjs`
   (add `FULLSCREEN=1` to check `pe`/`pc`) and keep its output.
5. Check, from the output:
   - `publish defaults`: the `vite dev` defaults of the Publish tab (`apps/web/.env.development`);
   - `preview labels` includes the source's video track (`test-video`, or `screen`); `viewer
     tracks` plays `test-video` with `test-audio` (`SOURCE=test`) or `screen` with `screen-audio`;
   - `SOURCE=screen` only: `windows` puts the capture tab in another window than the viewer and
     the blank tab;
   - `CAPTURE=static` only: `viewer visible` has `videoBytes` > 0, and the relay log shows a new
     `screen` group about every 2 s (`new group` lines of its track);
   - `viewer hidden`: `paused` is false and `advanced` is close to `wall` (playback kept up while
     hidden; `advanced` also covers the ~2.5 s the blank tab takes to open);
   - `viewer shown again`: no `pause` in the log; a `waiting` outside a seek (`seeking` …
     `seeked`) is a rebuffer and must appear in CMCD (a seek's `waiting` is not reported:
     `packages/cmcd/src/player-metrics.ts`);
   - `FULLSCREEN=1` only: `fullscreen enter` and `fullscreen exit` are `ok`.
6. Check ClickHouse for `VIEWER_SID`:

   ```bash
   docker exec demo-cmcd-clickhouse-1 clickhouse-client -q "
     SELECT target, namespace, sta, event, count() FROM cmcd.records
     WHERE sid = '<VIEWER_SID>' GROUP BY target, namespace, sta, event
     ORDER BY target, namespace, sta, event"
   ```

   The relay log has one `transport=webtransport` session for the publisher and one for the
   viewer, whatever `TARGETS` and `SWITCHES` (the viewer's media and Relay target share one), plus
   one per `RECONNECTS`, each ended by the next, and no `already subscribed`. With `SWITCHES`, group ids and `sn` have no gaps per target.

   Each target in `TARGETS` has its own rows: `target` `collector` in namespace
   `cmcd/collector/<ns>`, `relay` in `cmcd/relay/<ns>`. The checks below hold for each.

   Expect `p` reports during the hidden time, no `a` (paused) while hidden, and a final `q`;
   with `FULLSCREEN=1`, a `pe` event then a `pc` event.
   Every stall the log shows must appear as `r` (CMCD reports what the viewer sees).
7. Stop Chrome, vite, the collector and the relay by their recorded PIDs; confirm each exited.

## Report

A table of the checks in steps 5 and 6 with the measured values, the session ID, and the path of
the temp directory with the logs.
