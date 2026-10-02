#!/usr/bin/env bash
# Copyright 2026 The MOQtail Authors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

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
