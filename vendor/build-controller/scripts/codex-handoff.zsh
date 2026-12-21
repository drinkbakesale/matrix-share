# Source from ~/.zshrc.
#   codex   Wraps interactive Codex. After `buildctl import-plan --handoff` the planning session closes with no further
#           model turn and a fresh Codex session starts in the same terminal; the build runs in the background.
#   builds  The operator tab: Codex on gpt-5.6-terra with the build-operator skill (status, decisions, grants, new build
#           requests). Astra is used only inside the controller.
# Subcommands and non-interactive use pass straight through. The controller calls Codex by absolute path.
codex() {
  case "${1-}" in
    exec|e|review|login|logout|mcp|plugin|mcp-server|app-server|remote-control|app|completion|update|doctor|\
    sandbox|debug|apply|a|queue|archive|delete|migrate-rollouts|unarchive|cloud|exec-server|features|help|agents|\
    -h|--help|-V|--version)
      command codex "$@"; return ;;
  esac
  if [[ ! -t 0 || ! -t 1 ]]; then
    command codex "$@"; return
  fi
  local dir="${BUILDCTL_STATE_ROOT:-$HOME/.local/state/agent-build-controller}/handoff"
  local name="${TTY#/dev/}" task rc
  local marker="$dir/wrapped-$name" handoff="$dir/handoff-$name.json"
  mkdir -p "$dir" || return
  while true; do
    rm -f "$handoff"
    print -r -- $$ > "$marker"
    command codex "$@"
    rc=$?
    rm -f "$marker"
    [[ -f "$handoff" ]] || return $rc
    task=$(sed -n 's/.*"task_id": *"\([^"]*\)".*/\1/p' "$handoff")
    rm -f "$handoff"
    stty sane 2>/dev/null
    printf '\e[?1049l\e[?25h\e[?2004l\e[0m'
    clear
    print -r -- "Build $task is queued. You'll get a notification when it needs you; run builds for status."
    [[ "${CODEX_HANDOFF_RESTART:-1}" == 1 ]] || return 0
    print -r -- "Starting a fresh Codex session (Ctrl-C to stay in the shell)..."
    sleep 1 || return 0
    set --
  done
}

builds() {
  command codex -m gpt-5.6-terra --dangerously-bypass-approvals-and-sandbox \
    "Use the build-operator skill. Show me what needs my attention, briefly."
}
