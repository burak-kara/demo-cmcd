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

# PreToolUse: enforce CLAUDE.md rules that a mistake cannot undo.
# A seatbelt, not a security boundary: it matches the plain command forms only.
input=$(cat)
case "$(jq -r .tool_name <<<"$input")" in
  Edit|Write|NotebookEdit)
    path=$(jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' <<<"$input")
    if [[ "$path" == "$CLAUDE_PROJECT_DIR/vendor/"* || "$path" == vendor/* ]]; then
      echo "vendor/ is the pinned moqtail submodule: never edit it (CLAUDE.md)" >&2
      exit 2
    fi
    ;;
  Bash)
    cmd=$(jq -r '.tool_input.command // empty' <<<"$input")
    if grep -Eq 'git +(add +(-A|--all|\.)( |$|;|&)|stash|reset +--hard)|git +commit\b[^;&|]*[[:space:]]-[a-zA-Z]*a|--no-verify' <<<"$cmd"; then
      echo "Forbidden by CLAUDE.md: stage by explicit path; no git add -A/., commit -a, stash, reset --hard or --no-verify" >&2
      exit 2
    fi
    ;;
esac
exit 0
