# CLAUDE.md

Instructions for AI agents in this repository. `AGENTS.md`, if added, only points here.

## What this is

The MOQtail CMCD demo: a browser publisher and player (`apps/web`) that report CMCD v2 over
MOQT, a collector (`apps/collector`, Rust) that stores the reports in ClickHouse, and a Grafana
dashboard (`deploy/`). User documentation is `docs/README.md`.

MOQtail is a git submodule at `vendor/moqtail`, pinned to a `moqtail/moqtail` main commit
(draft-ietf-moq-transport-18). Never edit files under `vendor/`: what the pinned library lacks is
handled in this repo, and listed under "Known limitations" in `docs/README.md`.

## Conventions

- Every new `.ts`, `.tsx`, `.rs`, `.sql` and `.yaml` file starts with the Apache-2.0 header
  (`Copyright 2026 The MOQtail Authors`); copy it from a neighbouring file.
- Markdown lives in `docs/` (plus this file).
- Prettier: the root config (`semi: false`, width 120) applies to `packages/cmcd`; `apps/web`
  has its own (`semi: true`, width 100, `arrowParens: avoid`). `npm run format` only checks;
  fix with `npx prettier --write <files>`.
- Rust uses 2-space indentation (`rustfmt.toml`); clippy runs with `-D warnings`.
- Conventional commits (`type(scope): subject`), signed off (`git commit -s`).
- Change what a valid CMCD record is in `dev/conformance/cmcd/records.json` first, then fix
  whichever receiver fails (`packages/cmcd`, `apps/collector`).

## Commands

- `npm ci && npm run setup` builds the pinned moqtail TypeScript library; `npm run build`,
  `npm test`.
- `cargo test`, `cargo clippy --all-targets --all-features -- -D warnings`, `cargo fmt --check`.
- The ClickHouse round-trip test is `#[ignore]`d: run it with the compose stack up
  (`docs/collector.md`, Development).

## Rules

- Target long-term maintainability: no hacks, no workarounds, no shortcuts. If a task is hard, ask for help or a design review.
- Follow the best practices of each language: idiomatic Rust, idiomatic TypeScript, idiomatic React. Avoid mixing paradigms (e.g., don't use `async/await` in Rust if the rest of the code uses `futures` combinators).
- Write clean, readable, and maintainable code.