"""Owned subprocess execution: argv arrays, dedicated process group, deadlines, cancellation."""

from __future__ import annotations

import os
import resource
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable


# launchd starts services with a soft limit of 256 open files (a login shell has thousands), so a check that passes in
# the builder's terminal could fail in a worker with EMFILE. 10240 is macOS's OPEN_MAX, valid for any soft limit.
OPEN_FILES_TARGET = 10240


def raise_open_file_limit(target: int = OPEN_FILES_TARGET) -> int:
    """Raise this process's soft open-file limit to `target` (bounded by the hard limit); every check, probe and agent
    the controller starts inherits it. Never lowers it. Returns the soft limit now in force."""
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    want = target if hard == resource.RLIM_INFINITY else min(target, hard)
    if soft != resource.RLIM_INFINITY and soft < want:
        resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
        soft = want
    return soft


@dataclass
class ProcOutcome:
    exit_code: int | None
    timed_out: bool = False
    cancelled: bool = False
    launch_error: str | None = None
    duration: float = 0.0


def process_start_time(pid: int) -> str | None:
    """OS-reported start time, used with pid to establish process identity."""
    try:
        proc = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True)
    except OSError:
        # Sandboxed fixture environments can prohibit process inspection.  The
        # fallback is intentionally labelled: it supports ownership of a live
        # local process via kill(0), but never masquerades as a reusable start
        # timestamp from a normal controller host.
        try:
            os.kill(pid, 0)
        except OSError:
            return None
        return f"pid-alive:{pid}"
    value = proc.stdout.strip()
    return value or None


def owned_process_alive(pid: int | None, proc_start: str | None) -> bool:
    if not pid or not proc_start:
        return False
    if proc_start == f"pid-alive:{pid}":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    return process_start_time(pid) == proc_start


def group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
    except (ProcessLookupError, PermissionError):
        # macOS reports EPERM for a group whose only remaining member is an unreaped zombie leader;
        # every process in an owned group runs as this user, so EPERM means nothing left to signal.
        return False
    return True


def kill_group(pgid: int, grace: float = 3.0) -> None:
    for sig, wait in ((signal.SIGTERM, grace), (signal.SIGKILL, grace)):
        try:
            os.killpg(pgid, sig)
        except (ProcessLookupError, PermissionError):
            return
        deadline = time.time() + wait
        while time.time() < deadline:
            if not group_alive(pgid):
                return
            time.sleep(0.05)


def run_owned(argv: list[str], *, cwd: Path, stdout_path: Path, stderr_path: Path, env: dict[str, str],
              deadline_ts: float, on_start: Callable[[int, int, str], None],
              cancel_event: threading.Event | None = None, stdin_path: Path | None = None,
              poll_seconds: float = 0.2, on_poll: Callable[[], None] | None = None) -> ProcOutcome:
    """Run argv in its own session; persist ownership via on_start before waiting."""
    stdout_path.parent.mkdir(parents=True, exist_ok=True)
    started = time.time()
    with open(stdout_path, "wb") as out, open(stderr_path, "wb") as err:
        stdin = open(stdin_path, "rb") if stdin_path else subprocess.DEVNULL
        try:
            proc = subprocess.Popen(argv, cwd=cwd, stdin=stdin, stdout=out, stderr=err, env=env,
                                    start_new_session=True)
        except OSError as exc:
            return ProcOutcome(None, launch_error=f"{type(exc).__name__}: {exc}")
        finally:
            if stdin_path:
                stdin.close()
        pgid = proc.pid
        try:
            on_start(proc.pid, pgid, process_start_time(proc.pid) or "")
        except BaseException:
            kill_group(pgid)
            proc.wait()
            raise
        while True:
            try:
                code = proc.wait(timeout=poll_seconds)
                break
            except subprocess.TimeoutExpired:
                if on_poll is not None:
                    on_poll()
                if cancel_event is not None and cancel_event.is_set():
                    kill_group(pgid)
                    proc.wait()
                    return ProcOutcome(proc.returncode, cancelled=True, duration=time.time() - started)
                if time.time() > deadline_ts:
                    kill_group(pgid)
                    proc.wait()
                    return ProcOutcome(proc.returncode, timed_out=True, duration=time.time() - started)
        if group_alive(pgid):
            kill_group(pgid, grace=1.0)
        return ProcOutcome(code, duration=time.time() - started)
