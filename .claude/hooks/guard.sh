#!/usr/bin/env bash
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
