---
name: e2e-hidden
description: End-to-end check with hidden tabs. Starts the relay, ClickHouse, the collector, vite and a throwaway Chrome, runs dev/e2e/hidden-viewer.mjs, checks the CMCD records in ClickHouse, and stops every server by PID.
disable-model-invocation: true
---

# Hidden-tab end-to-end run

Proves a hidden publisher and viewer keep playing, and that the viewer's CMCD reaches ClickHouse.

Optional argument: the hidden time in ms (`HIDDEN_MS`, default 60000).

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
   - ClickHouse and Grafana: `docker compose -f deploy/compose.yaml up -d` (leave them running
     afterwards unless the user started this run with them down; then `docker compose ... stop`).
   - collector: `CMCD_CLICKHOUSE_PASSWORD=cmcd cargo run -p cmcd-collector`
   - vite: `npm --workspace web run dev`
   - Chrome:
     `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=<tmp>/chrome --remote-debugging-port=9333 --webtransport-developer-mode --no-first-run`
     (without `--webtransport-developer-mode` every WebTransport session fails with "Opening
     handshake failed").
3. Wait until each is ready: the relay and collector logs show they listen, vite answers on
   `http://localhost:5173/`, `http://127.0.0.1:9333/json/version` answers, ClickHouse is healthy.
4. Run `HIDDEN_MS=<ms> RELAY_URL=moqt://127.0.0.1:4433 node dev/e2e/hidden-viewer.mjs` and keep
   its output.
5. Check, from the output:
   - `viewer hidden`: `paused` is false and `advanced` is close to `wall` (playback kept up while
     hidden);
   - `viewer shown again`: no `pause` in the log; a `waiting` is a rebuffer and must appear in
     CMCD.
6. Check ClickHouse for `VIEWER_SID`:

   ```bash
   docker exec demo-cmcd-clickhouse-1 clickhouse-client --password cmcd -q "
     SELECT sta, event, count() FROM cmcd.records
     WHERE sid = '<VIEWER_SID>' GROUP BY sta, event ORDER BY sta, event"
   ```

   Expect `p` reports during the hidden time, no `a` (paused) while hidden, and a final `q`.
   Every stall the log shows must appear as `r` (CMCD reports what the viewer sees).
7. Stop Chrome, vite, the collector and the relay by their recorded PIDs; confirm each exited.

## Report

A table of the checks in steps 5 and 6 with the measured values, the session ID, and the path of
the temp directory with the logs.
