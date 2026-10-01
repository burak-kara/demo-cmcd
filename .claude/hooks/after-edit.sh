#!/usr/bin/env bash
# PostToolUse on Edit|Write: format the file, then check its license header (CI's license job).
path=$(jq -r '.tool_input.file_path // empty')
[[ -z "$path" || ! -f "$path" || "$path" == */vendor/* ]] && exit 0
case "$path" in
  *.ts|*.tsx|*.mjs|*.js|*.json|*.md|*.yaml|*.yml|*.css|*.html)
    (cd "$CLAUDE_PROJECT_DIR" && npx --no-install prettier --write --ignore-unknown --log-level warn "$path") >&2
    ;;
esac
case "$path" in
  */vite*|*/vitest*) ;; # ignored by the license job too
  *.ts|*.tsx|*.rs|*.sql|*.mjs|*.yaml|*.yml)
    if ! head -5 "$path" | grep -qi 'copyright .* The MOQtail Authors'; then
      echo "$path: Apache-2.0 header missing (CI license job); copy it from a neighbouring file" >&2
      exit 2
    fi
    ;;
esac
exit 0
