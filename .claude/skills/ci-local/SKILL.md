---
name: ci-local
description: Run the checks of .github/workflows/ci.yml locally (format, build, test, cargo fmt/clippy/test, license headers) before pushing.
disable-model-invocation: true
---

# CI, locally

Runs the three CI jobs (`javascript`, `rust`, `license`) on the working tree. Run every step even
if an earlier one fails, then report each step as pass or fail with the first error lines. Fix
nothing unless the user asks.

Run from the repository root. Stop on nothing; collect the results.

1. **Format** (the `javascript` job runs `npm run format`, which also lists the untracked
   `.remember/` and `.superpowers/` scratch here). Check only the files this branch changed:

   ```bash
   { git diff --name-only --diff-filter=d main...; git diff --name-only --diff-filter=d HEAD; git ls-files --others --exclude-standard; } \
     | sort -u | grep -v -e '^\.remember/' -e '^\.superpowers/' \
     | tr '\n' '\0' | xargs -0 npx prettier --check --ignore-unknown
   ```

   `xargs -0`: some paths can contain spaces.

2. **Build**: `npm run build`. If it fails because the `moqtail` package has no build output, run
   `npm run setup` once and retry.

3. **Test**: `npm test`.

4. **Rust**: `cargo fmt --check`, then `cargo clippy --all-targets --all-features -- -D warnings`,
   then `cargo test`.

5. **License headers**: the same file list and ignores as the CI `license` job:

   ```bash
   git ls-files '*.rs' '*.ts' '*.tsx' '*.sql' '*.mjs' '*.yaml' '*.yml' \
     | grep -v '^vendor/' \
     | xargs go run github.com/google/addlicense@latest -check -v -c "The MOQtail Authors" \
         -ignore "**/vite*" -ignore "**/vitest*"
   ```

   `git ls-files` sees tracked files only: list untracked files of those types too and check that
   each starts with the header.

Report as a table: step, result, and for a failure the command and the first error.
