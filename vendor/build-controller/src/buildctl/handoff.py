"""`buildctl handoff`: once a plan is imported from an Astra planning session, end that session without another model
turn so the terminal starts a fresh Codex session. The build runs in the background; a desktop notification and the
operator tab (`builds`) report it.

In a terminal started through the `codex` shell function (scripts/codex-handoff.zsh) the Codex session is closed while
this command still runs, so Codex never sends the command's output back to the model. Elsewhere the session stays open
and the command only reports the task."""

from __future__ import annotations

import os
import re
import signal
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .store import TERMINAL_STATES
from .util import BuildctlError, atomic_write_json, utc_now

# Escalates to SIGKILL if the Codex session ignores SIGTERM. Detached, so it outlives the Codex process group.
_CLOSER = """import os, signal, sys, time
pid = int(sys.argv[1])
try:
    for _ in range(50):
        time.sleep(0.1)
        os.kill(pid, 0)
    os.kill(pid, signal.SIGKILL)
except ProcessLookupError:
    pass
"""


@dataclass
class Proc:
    pid: int
    ppid: int
    tty: str
    argv: str


def process(pid: int) -> Proc | None:
    out = subprocess.run(["ps", "-o", "pid=,ppid=,tty=,args=", "-p", str(pid)], capture_output=True, text=True)
    parts = out.stdout.strip().split(None, 3)
    if out.returncode != 0 or len(parts) < 3:
        return None
    return Proc(int(parts[0]), int(parts[1]), parts[2], parts[3] if len(parts) > 3 else "")


def codex_session(start_pid: int, lookup: Callable[[int], Proc | None] = process) -> Proc | None:
    """The nearest interactive Codex ancestor (the `codex` binary, not `codex exec`), or None."""
    pid, seen = start_pid, set()
    while pid > 1 and pid not in seen:
        seen.add(pid)
        proc = lookup(pid)
        if proc is None:
            return None
        if proc.argv and Path(proc.argv.split()[0]).name == "codex":
            return None if re.search(r"\s(exec|e)(\s|$)", proc.argv) else proc
        pid = proc.ppid
    return None


def _alive(pid_file: Path) -> bool:
    try:
        os.kill(int(pid_file.read_text().strip()), 0)
    except (OSError, ValueError):
        return False
    return True


def handoff(ctrl: Any, task_id: str, *, prog: str, start_pid: int | None = None,
            lookup: Callable[[int], Proc | None] = process, spawn: Callable[..., Any] = subprocess.Popen,
            kill: Callable[[int, int], None] = os.kill, emit: Callable[[str], None] = print) -> str:
    """Returns what happened. When the Codex session is closed, `emit` runs before the close."""
    task = ctrl.task(task_id)
    if task["state"] in TERMINAL_STATES:
        raise BuildctlError(f"task {task_id} is {task['state']}; there is nothing to hand off")
    status = (f"{task_id} is queued: you get a desktop notification when it needs you or finishes, and the operator "
              f"tab (`builds`) shows its status ({prog} inbox)")
    session = codex_session(start_pid or os.getpid(), lookup)
    if session is None or session.tty in {"", "??"}:
        return status
    tty = session.tty.removeprefix("/dev/")
    root = ctrl.config.state_root / "handoff"
    marker = root / f"wrapped-{tty}"
    if not (marker.is_file() and _alive(marker)):
        return f"{status}. This terminal was not started through the codex shell function, so this session stays open."
    atomic_write_json(root / f"handoff-{tty}.json",
                      {"task_id": task_id, "codex_pid": session.pid, "created_at": utc_now()})
    message = f"{status}. This Codex session closes now and a fresh one starts here."
    emit(message)
    spawn([sys.executable, "-c", _CLOSER, str(session.pid)], start_new_session=True,
          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    kill(session.pid, signal.SIGTERM)  # before this command returns: Codex starts no further model turn
    return message
