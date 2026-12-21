"""Which chat is driving a build. A session build is built by the Claude Code chat that submitted it; the dashboard
reopens that chat (`claude --resume <id>` in the directory it was started from). The link is an event, `chat_linked`,
so it needs no schema change and the latest one wins: a chat that takes a build over links itself."""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
from pathlib import Path
from typing import Any

from .store import add_event
from .util import BuildctlError

SESSION_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def checked(session_id: str, cwd: str, provider: str = "claude") -> dict[str, str]:
    """A link is run as a shell command later: accept only a Claude Code session id and an existing directory."""
    if provider not in {"claude", "codex"}:
        raise BuildctlError(f"unknown chat provider: {provider!r}")
    raw_id = session_id.removeprefix("codex-") if provider == "codex" else session_id
    if not SESSION_ID.fullmatch(raw_id or ""):
        raise BuildctlError(f"not a {'Claude Code' if provider == 'claude' else 'Codex'} session id: {session_id!r}")
    directory = Path(cwd).expanduser()
    if not directory.is_absolute() or not directory.is_dir():
        raise BuildctlError(f"the chat's directory does not exist: {cwd!r}")
    return {"session_id": session_id, "cwd": str(directory.resolve()),
            **({"provider": provider} if provider != "claude" else {})}


def from_environment(environ: dict[str, str] | None = None) -> dict[str, str] | None:
    """The chat running this command, when it is a Claude Code chat: Claude Code exports its session id and the
    directory it was started in to the commands it runs. None anywhere else (a plain terminal, a worker)."""
    env = os.environ if environ is None else environ
    codex_id = env.get("CODEX_THREAD_ID")
    if codex_id:
        return checked(codex_id, os.getcwd(), "codex")
    session_id = env.get("CLAUDE_CODE_SESSION_ID")
    if not session_id:
        return None
    return checked(session_id, env.get("CLAUDE_PROJECT_DIR") or os.getcwd())


def record(conn: Any, task_id: str, link: dict[str, str], source: str) -> None:
    add_event(conn, task_id, "chat_linked", {**link, "source": source})


def link_chat(ctrl: Any, task_id: str, session_id: str, cwd: str, source: str = "operator", provider: str = "claude") -> dict[str, str]:
    ctrl.task(task_id)
    link = checked(session_id, cwd, provider)
    with ctrl.store.tx() as conn:
        record(conn, task_id, link, source)
    return link


def this_chat(warn: Any) -> dict[str, str] | None:
    """`from_environment` for commands whose own work must not depend on the link: an environment that names no
    usable chat is reported through `warn` and the build simply has no chat linked."""
    try:
        return from_environment()
    except BuildctlError as exc:
        warn(f"note: this chat was not linked to the build ({exc})")
        return None


def linked(ctrl: Any, task_id: str) -> dict[str, str] | None:
    row = ctrl.store.one("SELECT payload_json FROM events WHERE task_id=? AND type='chat_linked' "
                         "ORDER BY seq DESC LIMIT 1", (task_id,))
    if row is None:
        return None
    payload = json.loads(row["payload_json"])
    return checked(payload["session_id"], payload["cwd"], payload.get("provider", "claude"))


def resume_command(link: dict[str, str], message: str | None = None) -> str:
    """The shell line that reopens the chat. Every part is quoted; the link was validated when it was recorded and
    is validated again here because it is about to be executed."""
    link = checked(link["session_id"], link["cwd"], link.get("provider", "claude"))
    if link.get("provider") == "codex":
        command = f"cd {shlex.quote(link['cwd'])} && codex resume {shlex.quote(link['session_id'].removeprefix('codex-'))}"
        return f"{command} {shlex.quote(message)}" if message else command
    command = f"cd {shlex.quote(link['cwd'])} && claude --resume {shlex.quote(link['session_id'])}"
    return f"{command} {shlex.quote(message)}" if message else command


# Finds a Chrome tab already showing Matrix desktop (any of the given address prefixes), points it at the address and
# brings it to the front. Addresses arrive as arguments, never spliced into the script. Chrome is not started for this.
_CHROME_REUSE = """on run argv
  set target to item 1 of argv
  if application "Google Chrome" is not running then return "none"
  tell application "Google Chrome"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        set u to URL of t
        repeat with p in (rest of argv)
          if u starts with (p as text) then
            set URL of t to target
            set active tab index of w to i
            set index of w to 1
            activate
            return "reused"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  return "none"
end run"""

DESKTOP_URL = re.compile(r"^http://(127\.0\.0\.1|localhost)(:\d{1,5})?/desktop\.html#session=[A-Za-z0-9%._~-]+$")


def show_desktop(url: str) -> str:
    """Show Matrix desktop at `url` (it selects the session named in the hash): the Chrome tab already open on it when
    there is one, otherwise a new page in the default browser. Returns "reused" or "opened"."""
    if not DESKTOP_URL.fullmatch(url):
        raise BuildctlError(f"not a Matrix desktop address: {url!r}")
    port = re.match(r"^http://[^/:]+(:\d+)?", url).group(1) or ""
    prefixes = [f"http://{host}{port}/desktop.html" for host in ("127.0.0.1", "localhost")]
    try:
        found = subprocess.run(["osascript", "-e", _CHROME_REUSE, url, *prefixes],
                               capture_output=True, text=True, timeout=20)
        if found.returncode == 0 and found.stdout.strip() == "reused":
            return "reused"
    except subprocess.TimeoutExpired:
        pass  # Chrome did not answer (an Automation permission prompt, say): a new page still shows the session
    done = subprocess.run(["open", url], capture_output=True, text=True, timeout=20)
    if done.returncode != 0:
        raise BuildctlError(f"could not open Matrix desktop: {done.stderr.strip()[:300]}")
    return "opened"


def open_in_terminal(command: str) -> None:
    """Run a shell line in a new Terminal window (macOS)."""
    escaped = command.replace("\\", "\\\\").replace('"', '\\"')
    try:
        done = subprocess.run(["osascript", "-e", 'tell application "Terminal" to activate',
                               "-e", f'tell application "Terminal" to do script "{escaped}"'],
                              capture_output=True, text=True, timeout=20)
    except subprocess.TimeoutExpired as exc:
        raise BuildctlError("Terminal did not answer within 20 seconds; macOS may be asking for permission to "
                            "control it (System Settings, Privacy & Security, Automation)") from exc
    if done.returncode != 0:
        raise BuildctlError(f"could not open a Terminal window: {done.stderr.strip()[:300]}")
