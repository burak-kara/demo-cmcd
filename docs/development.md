# Development

## Layout

| Path                   | Contents                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web`             | the browser app: a Publish tab (camera, screen or Test Source) and a Watch tab (player)                                                                                  |
| `apps/collector`       | the CMCD collector: a standalone MOQT endpoint writing to ClickHouse ([README](../apps/collector/README.md))                                                             |
| `packages/msf`         | the catalog fields the library's model lacks (publish tracks, init data, version) and MSF URLs                                                                           |
| `packages/media`       | browser MOQT media: CMAF muxers, relay connection, catalog subscription, player, live-edge buffer, publish pipeline                                                      |
| `packages/cmcd`        | CMCD encoder, reporter, reporting session (one publish track per target) and player metrics                                                                              |
| `deploy`               | the local stack (ClickHouse, Grafana), the production stack ([deployment](deployment.md)), and Vector and the relay collectors ([relay collectors](relay-collectors.md)) |
| `dev/conformance/cmcd` | report validation vectors both receivers are tested against ([conformance](conformance.md))                                                                              |
| `vendor/moqtail`       | MOQtail, pinned (submodule): the TypeScript library, the Rust library and the relay                                                                                      |

`apps/web` began as a copy of MOQtail's `apps/client-js`. Run every command from the repository
root; the [README](../README.md#run-it) sets up and starts the local stack.

## Open tabs

`node dev/manual/open-tabs.mjs [tabs]` opens the demo in a throwaway Chrome Canary: the Publish
tab, and 5 s after you go live, `tabs - 1` watch tabs on the Watch URL (`tabs` defaults to 4), two
per split view, each connected. The dashboard opens in a second window at the top of the screen,
behind them. The script's header lists the options. Quit with Ctrl-C, not by closing Chrome: the
script then closes the tabs one at a time, then Chrome.

The script runs `/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary`
(macOS). On another system or install location, point `CHROME` at a Chrome 155+ binary, e.g.
`CHROME=google-chrome-canary` on Linux; older Chrome opens the tabs without split views.

## Dev server defaults

The dev server pre-fills the relay (`moqt://127.0.0.1:4433`) and the **CMCD collector** (`moqt://localhost:4443`) from `apps/web/.env.development`; override them in the untracked `apps/web/.env.development.local`. Production builds start with `moqt://relay.moqtail.dev` and the collector on the host that serves the page (`moqt://<host>`), as the production stack serves both under one name ([deployment](deployment.md)).

## Test

```bash
npm test                                                   # the packages and apps/web
cargo test                                                 # the collector
cargo clippy --all-targets --all-features -- -D warnings
npm run format && cargo fmt --check
```

`dev/e2e/hidden-viewer.mjs` runs a publisher and a viewer in hidden Chrome tabs against the local stack; its header lists the setup and options (track switches, reconnects, targets). Three collector tests need running services and are skipped by default: the ClickHouse round trip, the users' privilege limits and a relay route load test ([collector README](../apps/collector/README.md#development)).

## The moqtail pin

`vendor/moqtail` is pinned to a commit of `moqtail/moqtail` main (draft-22). `npm` resolves `moqtail` to the submodule's `libs/moqtail-ts` (a workspace), and the collector depends on its `libs/moqtail-rs` by path. To move the pin:

```bash
git -C vendor/moqtail fetch origin
git -C vendor/moqtail checkout <commit>
git add vendor/moqtail
npm install && npm run setup && npm run build && npm test && cargo test
```

MOQtail now publishes draft-22 releases (npm `moqtail` 0.15.0 and crate `moqtail` 0.17.0, 2026-11-02, the versions the pin builds): the submodule can give way to them. The local relay still runs from the submodule.

## Contributing

- Commits are conventional (`type(scope): subject`, at most 72 characters) and signed off
  (`git commit -s`).
- Turn on the git hooks once per clone: `git config core.hooksPath scripts/git-hooks`. They check
  the commit message and refuse AI attribution lines.
- Every `.ts`, `.tsx`, `.rs`, `.sql`, `.mjs`, `.yaml` and `.yml` file starts with the Apache-2.0
  header; CI's `license` job checks it.
- To change what a valid CMCD record is, edit `dev/conformance/cmcd/records.json` first, then fix
  whichever receiver fails ([conformance](conformance.md)).
