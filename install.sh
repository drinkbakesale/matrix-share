#!/usr/bin/env bash
# Matrix installer for macOS. Works with Claude Code, Codex, or both.
#   ./install.sh            interactive
#   ./install.sh --yes      accept every default (Homebrew installs, autostart)
#   ./install.sh --no-start set everything up but do not start Matrix
set -euo pipefail

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; DIM='\033[2m'; BOLD='\033[1m'; NC='\033[0m'

ASSUME_YES=false; START=true
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=true ;;
    --no-start) START=false ;;
    -h|--help) sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done

MATRIX_HOME="${MATRIX_HOME:-$HOME/.matrix}"
PORT="${MATRIX_PORT:-7778}"
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
BIN_DIR="$REPO_DIR/bin"
CLAUDE_SETTINGS="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
CODEX_HOOKS="${CODEX_HOOKS:-$HOME/.codex/hooks.json}"

ok()   { echo -e "  ${GREEN}✓${NC} $*"; }
warn() { echo -e "  ${YELLOW}○${NC} $*"; }
bad()  { echo -e "  ${RED}✗${NC} $*"; }
# ask "question" default(y|n) -> 0 for yes
ask() {
  if $ASSUME_YES; then [[ "$2" == y ]]; return; fi
  local reply; read -r -p "$1 [$( [[ "$2" == y ]] && echo Y/n || echo y/N )] " reply || reply=""
  reply="${reply:-$2}"; [[ "$reply" == y || "$reply" == Y ]]
}
have() { command -v "$1" &>/dev/null; }
FIXUPS=()   # things that need the person's attention, printed again at the end

echo -e "${GREEN}${BOLD}"
echo '  ╔══════════════════════════════════╗'
echo '  ║              MATRIX              ║'
echo '  ╚══════════════════════════════════╝'
echo -e "${NC}"

if [[ "$(uname)" != "Darwin" ]]; then
  bad "Matrix's installer supports macOS only for now."; exit 1
fi

# ── 1. Tools ─────────────────────────────────────────────────────────────────
echo -e "${BOLD}Checking tools...${NC}"
if ! have brew; then
  bad "Homebrew is not installed. Install it from https://brew.sh, then run this again."; exit 1
fi

for tool in node tmux; do
  if have "$tool"; then ok "$tool"; else
    bad "$tool is missing"
    if ask "  Install $tool with Homebrew?" y; then brew install "$tool"; else exit 1; fi
  fi
done

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if (( NODE_MAJOR < 18 )); then
  bad "Node $NODE_MAJOR is too old; Matrix needs Node 18 or newer."
  if ask "  Upgrade Node with Homebrew?" y; then brew upgrade node || brew install node; else echo "    Run: brew upgrade node   then run ./install.sh again."; exit 1; fi
fi

HAVE_CLAUDE=false; HAVE_CODEX=false
have claude && HAVE_CLAUDE=true
have codex && HAVE_CODEX=true
$HAVE_CLAUDE && ok "Claude Code" || warn "Claude Code not found"
$HAVE_CODEX  && ok "Codex" || warn "Codex not found"
if ! $HAVE_CLAUDE && ! $HAVE_CODEX; then
  bad "Matrix needs Claude Code or Codex (or both) installed and signed in."
  echo "    Claude Code: npm install -g @anthropic-ai/claude-code   (then run: claude)"
  echo "    Codex:       npm install -g @openai/codex               (then run: codex login)"
  exit 1
fi
have ffmpeg && ok "ffmpeg (voice input)" || warn "ffmpeg not found: voice input off (brew install ffmpeg)"

# ── 2. Tailscale: how the phone and other computers reach this Mac ───────────
echo ""; echo -e "${BOLD}Tailscale (links your phone and computers privately)...${NC}"
if have tailscale || [[ -d /Applications/Tailscale.app ]]; then ok "Tailscale installed"; else
  warn "Tailscale is not installed"
  if ask "  Install the Tailscale app with Homebrew?" y; then brew install --cask tailscale-app
  else echo "    Get it from https://tailscale.com/download and sign in before using a phone."; fi
fi

# ── 3. Matrix's own files ────────────────────────────────────────────────────
echo ""; echo -e "${BOLD}Setting up $MATRIX_HOME...${NC}"
mkdir -p "$MATRIX_HOME/logs"
echo -e "${BOLD}Installing dependencies...${NC}"
if ! ( cd "$REPO_DIR" && npm install --omit=dev --no-audit --no-fund ); then
  bad "Installing Matrix's dependencies failed (see the error above)."
  echo "    Usually this is a network problem. Check your internet connection, then run ./install.sh again."; exit 1
fi

if [[ ! -f "$MATRIX_HOME/vapid.json" ]]; then
  MATRIX_HOME="$MATRIX_HOME" REPO_DIR="$REPO_DIR" node -e "
    const fs = require('fs'), path = require('path');
    const keys = require(path.join(process.env.REPO_DIR, 'node_modules', 'web-push')).generateVAPIDKeys();
    fs.writeFileSync(path.join(process.env.MATRIX_HOME, 'vapid.json'), JSON.stringify(keys, null, 2), { mode: 0o600 });
  "
  ok "Created push notification keys"
fi
for f in projects.conf project-paths.conf; do
  [[ -f "$MATRIX_HOME/$f" ]] || cp "$REPO_DIR/config/$f.example" "$MATRIX_HOME/$f"
done
# A non-default port is remembered for every command (matrix, matrix phone, alert hooks, autostart).
if [[ "$PORT" != 7778 ]]; then echo "MATRIX_PORT=$PORT" > "$MATRIX_HOME/env"; else rm -f "$MATRIX_HOME/env"; fi
[[ -f "$MATRIX_HOME/push-subscriptions.json" ]] || echo '[]' > "$MATRIX_HOME/push-subscriptions.json"
# Claude's Chrome integration is optional; new installs start without it. Codex models are read from Codex itself.
[[ -f "$MATRIX_HOME/settings.json" ]] || echo '{ "claudeChrome": false }' > "$MATRIX_HOME/settings.json"

case "${SHELL:-}" in */bash) SHELL_RC="$HOME/.bashrc" ;; *) SHELL_RC="$HOME/.zshrc" ;; esac
if ! grep -qF "$BIN_DIR" "$SHELL_RC" 2>/dev/null; then
  printf '\n# Matrix\nexport PATH=%q:"$PATH"\n' "$BIN_DIR" >> "$SHELL_RC"
  ok "Added the matrix command to $SHELL_RC"
fi
export PATH="$BIN_DIR:$PATH"

# ── 4. Alerts and project tags from each tool ────────────────────────────────
echo ""; echo -e "${BOLD}Connecting your tools to Matrix...${NC}"
if $HAVE_CLAUDE; then
  if node "$REPO_DIR/scripts/matrix-claude-hook-install.js" --settings "$CLAUDE_SETTINGS" 2>&1 | sed 's/^/  /' && [[ ${PIPESTATUS[0]} -eq 0 ]] \
     && node "$REPO_DIR/scripts/matrix-collisions-install.js" --settings "$CLAUDE_SETTINGS" 2>&1 | sed 's/^/  /' && [[ ${PIPESTATUS[0]} -eq 0 ]]; then :; else
    bad "Could not connect Claude's alerts: $CLAUDE_SETTINGS may contain a typo (it was left untouched)."
    FIXUPS+=("Fix $CLAUDE_SETTINGS (invalid JSON), then run: node '$REPO_DIR/scripts/matrix-claude-hook-install.js'")
  fi
fi
if $HAVE_CODEX; then
  if node "$REPO_DIR/scripts/matrix-codex-hook-install.js" --hooks "$CODEX_HOOKS" 2>&1 | sed 's/^/  /' && [[ ${PIPESTATUS[0]} -eq 0 ]]; then :; else
    bad "Could not connect Codex's alerts."
    FIXUPS+=("Fix $CODEX_HOOKS, then run: node '$REPO_DIR/scripts/matrix-codex-hook-install.js'")
  fi
fi

# ── 4b. Build controller (optional) ──────────────────────────────────────────
# Takes a request through an Astra plan, a Claude build, independent checks and a GPT review. It drives both the Claude
# and Codex apps, so it is only offered when both are installed. A failure here never stops the Matrix install.
BC_SRC="$REPO_DIR/vendor/build-controller"
if [[ -d "$BC_SRC" ]]; then
  echo ""; echo -e "${BOLD}Build controller...${NC}"
  if ! $HAVE_CLAUDE || ! $HAVE_CODEX; then
    warn "Skipped: it needs both Claude Code and Codex installed. Install the missing one and run ./install.sh again."
  elif ask "Install the build controller (plans, builds and checks a request with Claude and Codex)?" y; then
    BC_PY=""
    for c in python3.13 python3.12 python3.11 python3; do
      have "$c" && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null && { BC_PY="$(command -v "$c")"; break; }
    done
    if [[ -z "$BC_PY" ]] && ask "  The build controller needs Python 3.11 or newer. Install it with Homebrew?" y; then
      brew install python@3.12 && BC_PY="$(brew --prefix python@3.12)/bin/python3.12"
    fi
    BC_DIR="$MATRIX_HOME/build-controller"
    if [[ -z "$BC_PY" || ! -x "$BC_PY" ]]; then
      bad "No Python 3.11 or newer, so the build controller was not installed."
      FIXUPS+=("Build controller: install Python 3.11+ (brew install python@3.12), then run ./install.sh again")
    elif "$BC_PY" -m venv "$BC_DIR/venv" && "$BC_DIR/venv/bin/pip" install -q --disable-pip-version-check --force-reinstall "$BC_SRC" 2>&1 | sed 's/^/    /' && [[ -x "$BC_DIR/venv/bin/buildctl" ]]; then
      ok "Build controller installed ($(cat "$BC_SRC/VERSION" 2>/dev/null))"
      BC_CFG="${BUILDCTL_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/agent-build-controller/config.toml}"
      mkdir -p "$(dirname "$BC_CFG")"
      if [[ ! -f "$BC_CFG" ]]; then
        # Models are the ones the maintainer runs it with; whether YOUR accounts can use them is what `buildctl doctor --live-smoke` checks.
        sed -e '/^\[roles.routine_reviewer\]/,/^\[/ s|^model = ""|model = "gpt-5.6-terra"|' \
            -e '/^\[roles.builder\]/,/^\[/ s|^model = ""|model = "claude-sonnet-5-5"|' "$BC_SRC/config/buildctl.example.toml" > "$BC_CFG"
        SALT="$(openssl rand -hex 16)"
        sed "s|CHANGE-ME-per-installation-audit-salt|$SALT|" "$BC_SRC/config/policy.default.json" > "$(dirname "$BC_CFG")/policy.json"
        ok "Wrote the build controller's settings: $BC_CFG"
      else
        ok "Kept your existing build controller settings"
      fi
      FIXUPS+=("Build controller: run  buildctl doctor --live-smoke  once Claude and Codex are signed in (it checks your accounts can use the models)")
    else
      bad "Installing the build controller failed (see above). Matrix itself is fine."
      FIXUPS+=("Build controller: re-run ./install.sh when you have an internet connection")
    fi
  fi
fi

# ── 5. Start on login (optional) ─────────────────────────────────────────────
if ask "Start Matrix automatically when you log in?" y; then
  PLIST="$HOME/Library/LaunchAgents/com.matrix-console.autostart.plist"
  mkdir -p "$(dirname "$PLIST")"
  NODE_BIN="$(command -v node)"
  xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
  # launchd must own the server process (a backgrounded child is killed when the launcher exits), so it runs in the foreground.
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.matrix-console.autostart</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string><string>echo \$\$ &gt; "\$MATRIX_HOME/matrix.pid"; exec "\$0" "\$1"</string><string>$(xml "$NODE_BIN")</string><string>$(xml "$REPO_DIR/server/server.js")</string></array>
  <key>WorkingDirectory</key><string>$(xml "$REPO_DIR/server")</string>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$(xml "$MATRIX_HOME/logs/matrix.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$MATRIX_HOME/logs/matrix.log")</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(xml "$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin")</string>
    <key>MATRIX_HOME</key><string>$(xml "$MATRIX_HOME")</string>
    <key>MATRIX_PORT</key><string>$PORT</string>
    <key>MATRIX_VISUAL_ENABLED</key><string>1</string>
  </dict>
</dict></plist>
PLIST
  ok "Matrix will start when you log in"
fi

# ── 6. Start, then link the phone ────────────────────────────────────────────
STARTED=false
if $START; then
  echo ""; echo -e "${BOLD}Starting Matrix...${NC}"
  if "$BIN_DIR/matrix-app" start; then STARTED=true; fi
fi

echo ""
if $STARTED; then
  echo -e "${GREEN}${BOLD}Matrix is installed and running.${NC}"
  echo ""
  echo -e "${BOLD}Finish setup on the checklist page (every step has a Copy button):${NC}"
  echo -e "    ${BOLD}http://localhost:$PORT/setup${NC}"
  [[ -t 1 && "$(uname)" == Darwin ]] && open "http://localhost:$PORT/setup" 2>/dev/null || true
elif $START; then
  echo -e "${YELLOW}${BOLD}Matrix is installed, but it did not start.${NC} Read the message above, fix it, then run:  ${BOLD}matrix-app start${NC}"
  echo -e "Then open  ${BOLD}http://localhost:$PORT/setup${NC}  or run  ${BOLD}matrix doctor${NC}  to see what is left."
else
  echo -e "${GREEN}${BOLD}Matrix is installed (not started).${NC} Start it with  ${BOLD}matrix-app start${NC}  then open  ${BOLD}http://localhost:$PORT/setup${NC}"
fi
if (( ${#FIXUPS[@]} )); then
  echo ""; echo -e "${YELLOW}${BOLD}Still to do:${NC}"
  for f in "${FIXUPS[@]}"; do echo "  - $f"; done
fi
echo ""
echo -e "  ${BOLD}Chrome link (optional, one extra step):${NC} run  ${BOLD}matrix browser-setup${NC}  then, in Chrome, open chrome://extensions,"
echo -e "  switch on Developer mode, click Load unpacked and choose  ${BOLD}$REPO_DIR/browser/matrix-focus${NC}"
echo ""
echo -e "  ${DIM}Terminal shortcuts: matrix doctor | matrix phone | matrix browser-setup | matrix pair | matrix help${NC}"
echo -e "  ${DIM}New terminal windows pick up the matrix command; or run: source $SHELL_RC${NC}"
