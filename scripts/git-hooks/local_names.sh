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

# Sourced by the git hooks. local_names prints the names that committed text must not contain,
# one per line: one for each entry of the "# Local docs" block in the repository's exclude file
# (the block ends at a blank line, a comment or the end of the file). A file entry gives its base
# name, a folder entry its path. The list stays in the local exclude file, so no tracked file
# names the local docs. With no block, it prints nothing.
local_names() {
  local exclude entry
  exclude=$(git rev-parse --git-path info/exclude) || return 1
  [[ -f $exclude ]] || return 0
  awk '/^# Local docs/ { on = 1; next } on && (/^#/ || /^[[:space:]]*$/) { exit } on' "$exclude" |
    while IFS= read -r entry; do
      entry=${entry#/}
      if [[ $entry == */ ]]; then
        printf '%s\n' "${entry%/}"
      else
        printf '%s\n' "${entry##*/}"
      fi
    done
}
