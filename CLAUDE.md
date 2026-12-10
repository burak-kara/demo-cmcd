# CLAUDE.md

Instructions for AI agents in this repository. `AGENTS.md`, if added, only points here.

## What this is

The MOQtail CMCD demo: a browser publisher and player (`apps/web`) that report CMCD v2 over
MOQT, a collector (`apps/collector`, Rust) that stores the reports in ClickHouse, and a Grafana
dashboard (`deploy/`). User documentation is `README.md`, the files it links in `docs/`, and
`apps/collector/README.md`.

Viewers report to the targets the publisher's catalog names: straight to the collector (its own
session), through the relay (on the viewer's relay session; the unmodified relay re-publishes the
track to the collector, subscribed with `SUBSCRIBE_TRACKS`), or both. `usePlayback` owns the
viewer's one relay session per Connect and its one catalog subscription; `Player` and
`CmcdSession` use the session and never disconnect it (`docs/how-it-works.md`, "Connections").

Packages layer as follows: `packages/cmcd` (CMCD encoding, reporting session, player metrics)
and `packages/media` (CMAF muxers, catalog subscription, player, live-edge buffer, publish
pipeline) both build on `packages/msf` (the catalog fields the library lacks, MSF URLs);
`apps/web` (UI, hooks, capture sources) uses all three. `media` must not depend on `cmcd`.

MOQtail is a git submodule at `vendor/moqtail`, pinned to a `moqtail/moqtail` main commit
(draft-ietf-moq-transport-22). Never edit files under `vendor/`: what the pinned library lacks is
handled in this repo, and listed in `docs/known-limitations.md`.

The standards are MOQT draft-22, MSF-01, CMSF-01 for the CMAF media, CTA-5004-B and the CMCD
event timeline draft. The local docs (the standards, the open work, past mistakes and the review
decisions to keep, MOQtail's own bugs) are not in git: `CLAUDE.local.md` lists them. Read it at
session start.

## Conventions

- Every `.ts`, `.tsx`, `.rs`, `.sql`, `.mjs`, `.yaml` and `.yml` file starts with the Apache-2.0
  header (`Copyright 2026 The MOQtail Authors`); copy it from a neighbouring file, and keep it
  when rewriting a file. CI's `license` job (`.github/workflows/ci.yml`) fails otherwise.
- Packages compile under `@tsconfig/strictest` (`tsc --noEmit` in each package's `build`).
- Public documents live in `docs/`. The local docs are ignored only through the "Local docs"
  block of `.git/info/exclude`: never list them in `.gitignore`, never name them in a tracked
  file or a commit message, and check `git status --untracked-files=all docs/` before staging.
  `README.md` and this file stay at the root; an app's guide is its own `README.md`
  (`apps/collector/README.md`); tool-defined files stay where the tool needs them
  (`.claude/skills/*/SKILL.md`, `.claude/agents/*.md`).
- Prettier: the root config (`semi: false`, width 120) applies to `packages/*`; `apps/web`
  has its own (`semi: true`, width 100, `arrowParens: avoid`). `npm run format` checks every
  file, the untracked scratch below included: check yours with `npx prettier --check <files>`
  and fix them with `--write`.
- Package tests: in-source (`import.meta.vitest`) for units, `test/*.test.ts` for suites with
  fakes or a DOM (`// @vitest-environment happy-dom`). `apps/web` tests are `src/**/*.test.ts`
  on happy-dom; hook tests use `renderHook` and the fakes in `src/test/`.
- Log through moqtail's `logger`.
- Rust uses 2-space indentation (`rustfmt.toml`); clippy runs with `-D warnings`.
- Conventional commits (`type(scope): subject`), signed off (`git commit -s`), hooks on, never
  `--no-verify`. No AI attribution lines (`Co-Authored-By: Claude`, `Claude-Session`,
  `Generated with Claude`): the repository is public.
- Stage by explicit path. Never `git add -A`, `git add .`, `git commit -a`, `git stash` or
  `git reset --hard`: the checkout holds untracked local scratch (`.remember/`, `.superpowers/`).
  Before committing, check that `git diff --cached --name-only` lists only your paths.
- Merging PRs on `burak-kara/demo-cmcd`: rebase merges only. A PR in a stack merges only
  through `PUT repos/{owner}/{repo}/pulls/{n}/merge-async` (`merge_method=rebase`; poll
  `…/merge-async/{uuid}`), and it also merges the open PRs below it. Merge bottom-up, and wait
  for CI after each one: GitHub retargets the next PR to `main` and rebases it.
- Change what a valid CMCD record is in `dev/conformance/cmcd/records.json` first, then fix
  whichever receiver fails (`packages/cmcd`, `apps/collector`).
- `deploy/.env.development` (local secrets) is committed; `deploy/.env.production` (deployment
  secrets) is ignored: never commit, print or log its values.

## Commands

- `npm ci && npm run setup` builds the pinned moqtail TypeScript library; then `npm run build`,
  `npm test`. `/ci-local` runs every CI check locally.
- `cargo test`, `cargo clippy --all-targets --all-features -- -D warnings`, `cargo fmt --check`.
- Three collector tests are `#[ignore]`d: the ClickHouse round trip and the users' privilege limits
  (compose stack up), and the relay route load test (a relay running); `apps/collector/README.md`,
  Development.
- One test file: `npm --workspace @demo-cmcd/cmcd exec -- vitest run test/player-metrics.test.ts`.
- Local stack: `docker compose --env-file deploy/.env.development -f deploy/compose.dev.yaml up -d`;
  the collector and the ClickHouse round trip run with the same file:
  `(. deploy/.env.development; export CMCD_CLICKHOUSE_PASSWORD; exec cargo run -p cmcd-collector -- …)`,
  exporting only what each process reads; `exec`, so `$!` is the collector's PID. Without the file,
  compose creates the users with the default passwords (`cmcd`), and the collector cannot log in.
- End-to-end (hidden tabs, CMCD in ClickHouse): `/e2e-hidden` runs `dev/e2e/hidden-viewer.mjs`
  with the relay, collector, vite and a throwaway Chrome.
- Production stack: every `docker compose -f deploy/compose.prod.yaml …` command needs
  `--env-file deploy/.env.production` (required variables). On a remote host, `scp` a script and
  run it with `</dev/null`: `docker compose exec -T` in `ssh host bash -s < script` reads the
  rest of the script as its stdin.
- E2E against a deployment: `APP_URL=https://<CMCD_HOST>/ COLLECTOR_URL=moqt://<CMCD_HOST>`
  (the collector refuses other origins, vite included), and a throwaway Chrome without
  `--webtransport-developer-mode`, so the real certificate is checked.
- Stop test servers by the PID recorded at start (`$!`), never by port.

## Claude Code setup

- `.claude/hooks/guard.sh` blocks edits under `vendor/` and the forbidden git commands above.
- `.claude/hooks/after-edit.sh` runs prettier on each edited file and fails when a file that needs
  the license header lacks it.
- `scripts/git-hooks/commit-msg` checks the subject (conventional, at most 72 characters) and the
  sign-off, and refuses AI attribution lines. `scripts/git-hooks/pre-commit` refuses staged paths
  and lines that name a local doc: the names come from the "Local docs" block of the local
  exclude file (`git rev-parse --git-path info/exclude`), never from a tracked file. Turn them on
  once per clone: `git config core.hooksPath scripts/git-hooks`.
- `cmcd-spec-reviewer` (`.claude/agents/`) reviews CMCD changes against the standards: run it on
  changes to `packages/cmcd`, `apps/collector`, `dev/conformance/` or the hooks in
  `apps/web/src/hooks/`.

## Rules

- Target long-term maintainability: no hacks, no workarounds, no shortcuts. If a task is hard, ask for help or a design review.
- Follow the best practices of each language: idiomatic Rust, idiomatic TypeScript, idiomatic Preact. Avoid mixing paradigms (e.g., don't use `async/await` in Rust if the rest of the code uses `futures` combinators).
- Write clean, readable, and maintainable code.
- CMCD must report what the viewer sees: never alter or suppress reports to hide a pause or a stall.
- Answer in `ASD-STE100` style: short, clear, complete, and correct. Avoid verbosity, repetition, and speculation.
