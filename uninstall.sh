#!/usr/bin/env bash
set -euo pipefail

# Colors
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
DIM='\033[2m'
BOLD='\033[1m'
NC='\033[0m'

MATRIX_HOME="${MATRIX_HOME:-$HOME/.matrix}"
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
[[ -z "${MATRIX_PORT:-}" && -f "$MATRIX_HOME/env" ]] && . "$MATRIX_HOME/env" && export MATRIX_PORT
BIN_DIR="$REPO_DIR/bin"

echo -e "${BOLD}"
echo '  ╔══════════════════════════════════╗'
echo '  ║   MATRIX — Uninstall             ║'
echo '  ╚══════════════════════════════════╝'
echo -e "${NC}"
echo -e "${YELLOW}This will remove Matrix configuration and hooks from your system.${NC}"
echo -e "${DIM}The repo directory itself will not be deleted.${NC}"
echo ""

# Step 1: Stop running server if active (unload autostart first so launchd cannot restart it)
echo -e "${BOLD}Stopping Matrix server (if running)...${NC}"
[[ "$(uname)" == "Darwin" ]] && launchctl unload "$HOME/Library/LaunchAgents/com.matrix-console.autostart.plist" 2>/dev/null || true
if command -v "$BIN_DIR/matrix-app" &>/dev/null 2>&1; then
  "$BIN_DIR/matrix-app" stop 2>/dev/null || true
  echo -e "  ${GREEN}✓${NC} Server stopped"
else
  echo -e "  ${DIM}Server binary not found, skipping${NC}"
fi
echo ""

# Step 1b: Remove the e-ink evidence hook (only the entries Matrix added) and revoke its token
if [ -f "$REPO_DIR/scripts/matrix-eink" ] && command -v node >/dev/null 2>&1; then
  node "$REPO_DIR/scripts/matrix-eink" uninstall-hook 2>&1 | sed 's/^/  /' || echo "  could not edit the e-ink hook (left untouched)"
  echo ""
fi

# Step 2: Remove ~/.matrix directory
echo -e "${BOLD}Remove $MATRIX_HOME?${NC}"
echo -e "  ${DIM}This contains your projects.conf, project-paths.conf, VAPID keys, and logs.${NC}"
echo -e "  ${YELLOW}This cannot be undone.${NC} [y/N] "
read -r confirm_data
if [[ "$confirm_data" == "y" || "$confirm_data" == "Y" ]]; then
  if [ -d "$MATRIX_HOME" ]; then
    rm -rf "$MATRIX_HOME"
    echo -e "  ${GREEN}✓${NC} Removed $MATRIX_HOME"
  else
    echo -e "  ${DIM}$MATRIX_HOME does not exist, skipping${NC}"
  fi
else
  echo -e "  ${DIM}Skipped — $MATRIX_HOME preserved${NC}"
fi
echo ""

# The build controller's own environment lives inside $MATRIX_HOME (removed above if you said yes). Its settings and its
# task history are kept on purpose: they are yours, and may hold unfinished builds.
BC_KEEP="${XDG_CONFIG_HOME:-$HOME/.config}/agent-build-controller"
if [ -d "$BC_KEEP" ] || [ -d "$HOME/.local/state/agent-build-controller" ]; then
  echo -e "  ${DIM}Kept the build controller's settings ($BC_KEEP) and task history (~/.local/state/agent-build-controller). Delete them yourself if you want them gone.${NC}"
  echo ""
fi

# Step 3: Remove macOS LaunchAgent
if [[ "$(uname)" == "Darwin" ]]; then
  echo -e "${BOLD}Removing LaunchAgent...${NC}"
  PLIST_FILE="$HOME/Library/LaunchAgents/com.matrix-console.autostart.plist"
  if [ -f "$PLIST_FILE" ]; then
    launchctl unload "$PLIST_FILE" 2>/dev/null || true
    rm -f "$PLIST_FILE"
    echo -e "  ${GREEN}✓${NC} LaunchAgent removed"
  else
    echo -e "  ${DIM}LaunchAgent not installed, skipping${NC}"
  fi
  echo ""
fi

# Step 4: Remove PATH entry from shell rc (exactly this install's bin folder)
echo -e "${BOLD}Removing PATH entry from shell config...${NC}"
for rc_file in "$HOME/.zshrc" "$HOME/.bashrc"; do
  if [ -f "$rc_file" ] && grep -qF "$REPO_DIR/bin" "$rc_file" 2>/dev/null; then
    tmpfile=$(mktemp)
    grep -vF "$REPO_DIR/bin" "$rc_file" | grep -vx "# Matrix" | grep -v "# Matrix — Claude Console" > "$tmpfile"
    mv "$tmpfile" "$rc_file"
    echo -e "  ${GREEN}✓${NC} Removed PATH entry from $rc_file"
  fi
done
echo ""

# Step 5: Remove every hook Matrix installed (Claude alerts + project tags, collision hooks, browser hooks, Codex alerts)
echo -e "${BOLD}Removing Matrix hooks from Claude and Codex...${NC}"
CLAUDE_SETTINGS="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
CODEX_HOOKS="${CODEX_HOOKS:-$HOME/.codex/hooks.json}"
if [ -f "$CLAUDE_SETTINGS" ]; then
  node "$REPO_DIR/scripts/matrix-claude-hook-install.js" --settings "$CLAUDE_SETTINGS" --uninstall 2>&1 | sed 's/^/  /' || echo "  could not edit $CLAUDE_SETTINGS (left untouched)"
  node "$REPO_DIR/scripts/matrix-collisions-install.js" --settings "$CLAUDE_SETTINGS" --uninstall 2>&1 | sed 's/^/  /' || true
  node "$REPO_DIR/scripts/matrix-visual-setup" uninstall-browser --home "${MATRIX_HOME:-$HOME/.matrix}" --settings "$CLAUDE_SETTINGS" 2>&1 | sed 's/^/  /' || true
  node "$REPO_DIR/scripts/matrix-visual-setup" uninstall --settings "$CLAUDE_SETTINGS" 2>&1 | sed 's/^/  /' || true
fi
if [ -f "$CODEX_HOOKS" ]; then
  node "$REPO_DIR/scripts/matrix-codex-hook-install.js" --hooks "$CODEX_HOOKS" --uninstall 2>&1 | sed 's/^/  /' || true
fi
echo ""

# Step 6: Stop publishing Matrix on the tailnet, and drop the phone alert list and browser credential
echo -e "${BOLD}Removing phone publishing and credentials...${NC}"
TS="$(command -v tailscale || true)"; [ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
if [ -n "$TS" ]; then
  SERVE="$("$TS" serve status 2>/dev/null || true)"
  # Only switch publishing off when Matrix's own port is the one thing published; never touch someone else's entries.
  if [ "$(printf '%s\n' "$SERVE" | grep -c 'proxy http')" = 1 ] && printf '%s\n' "$SERVE" | grep -q "proxy http://127.0.0.1:${MATRIX_PORT:-7778}\$"; then
    "$TS" serve --https=443 off 2>/dev/null && echo -e "  ${GREEN}✓${NC} Tailscale no longer publishes Matrix" || echo "  Could not turn off Tailscale publishing: run  tailscale serve status  and remove the entry for port ${MATRIX_PORT:-7778}"
  elif printf '%s\n' "$SERVE" | grep -q "127.0.0.1:${MATRIX_PORT:-7778}"; then
    echo "  Tailscale also publishes other things, so it was left alone. To stop publishing Matrix: tailscale serve status, then remove the entry for port ${MATRIX_PORT:-7778}"
  fi
fi
rm -f "${MATRIX_HOME:-$HOME/.matrix}/push-subscriptions.json" "${MATRIX_HOME:-$HOME/.matrix}/devices.json" "$REPO_DIR/browser/matrix-focus/pairing.local.json"
echo -e "  ${GREEN}✓${NC} Paired devices, alert subscriptions and the Chrome credential removed"
echo -e "  ${DIM}If you loaded the Chrome extension, remove it at chrome://extensions.${NC}"

echo ""
echo -e "${GREEN}${BOLD}Uninstall complete.${NC}"
echo ""
echo -e "  ${DIM}The repo at ${REPO_DIR} was not removed.${NC}"
echo -e "  ${DIM}Delete it manually if you no longer need it.${NC}"
echo ""
echo -e "  ${DIM}Restart your shell to apply PATH changes.${NC}"
