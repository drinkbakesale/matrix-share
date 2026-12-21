"""Running a discriminating test where it cannot become a fix.

The probe runs on a read-only export of the pre-fix revision, never in the task worktree, under an OS-enforced
boundary (macOS `sandbox-exec`): every file write outside a disposable scratch directory and every network operation
kills the process that attempts it (SIGKILL), so editing a source file and reverting it, deleting one, or writing
through a symlink that points back at the real checkout cannot happen, and a killed probe is an incomplete
observation that supports nothing. RLIMIT_FSIZE bounds any single file at MAX_FILE_BYTES (a disk guard, far above
the output cap, so a probe's own SQLite store or fixture copy in scratch is not cut off at the output cap and reported
as a "disk I/O error"); output over MAX_OUTPUT_BYTES makes the run incomplete after it ends. The whole process group is
killed on timeout or cancellation. The environment is the controller's, never the record's: PATH, LANG, HOME and
TMPDIR pointing at the scratch directory, no bytecode writes, and PYTHONPATH putting the pre-fix export's import roots
first (`<export>/src`, then the export), exactly as verification does for a candidate, so an editable install of the
same package cannot make the probe import the live checkout.

A child process that attempts a denied write is itself killed; its parent survives and may still exit 0. The write
never happens; detecting the attempt is left to the probe's own exit status. Without `sandbox-exec` (any other OS)
probes do not run at all: the result is `isolation_unavailable`, never an unrestricted run.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import signal
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from .diagnosis import Observed
from .procutil import run_owned
from .util import tree_hash
from .verification import candidate_pythonpath

MAX_OUTPUT_BYTES = 1_000_000
MAX_FILE_BYTES = 512 * 1024 * 1024
SANDBOX = "/usr/bin/sandbox-exec"
# Runs inside the sandbox: cap any single file (stdout included) and core dumps, then exec the probe.
_LAUNCH = ("import os, resource, sys; n = int(sys.argv[1]); "
           "resource.setrlimit(resource.RLIMIT_FSIZE, (n, n)); resource.setrlimit(resource.RLIMIT_CORE, (0, 0)); "
           "os.execvp(sys.argv[2], sys.argv[2:])")


@dataclass
class ProbeRun:
    observed: Observed
    stdout_path: Path
    stderr_path: Path
    stdout_sha256: str
    stderr_sha256: str
    argv: list[str]


def isolation_available() -> bool:
    return sys.platform == "darwin" and Path(SANDBOX).is_file()


def _profile(scratch: Path) -> str:
    allowed = " ".join(f'(literal "{p}")' for p in ("/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"))
    return ("(version 1)(allow default)"
            "(deny network* (with send-signal SIGKILL))"
            f'(deny file-write* (require-not (require-any (subpath "{scratch}") {allowed})) '
            "(with send-signal SIGKILL))")


def _digest(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes() if path.is_file() else b"").hexdigest()


def run(argv: list[str], timeout_seconds: int, *, export_dir: Path, work_dir: Path, python: str,
        cancel_event: threading.Event | None = None, max_output_bytes: int = MAX_OUTPUT_BYTES,
        max_file_bytes: int = MAX_FILE_BYTES, on_start: Callable[[int, int, str], None] | None = None) -> ProbeRun:
    """Run one discriminating test. `export_dir` is the read-only pre-fix source (the probe's cwd); `work_dir` is a
    fresh controller directory receiving stdout/stderr and the scratch area, deleted scratch afterwards."""
    work_dir.mkdir(parents=True, exist_ok=True)
    stdout_path, stderr_path = work_dir / "stdout.log", work_dir / "stderr.log"
    scratch = (work_dir / "scratch")
    scratch.mkdir(exist_ok=True)
    scratch = scratch.resolve()
    resolved = [a.replace("{python}", python).replace("{scratch}", str(scratch)) for a in argv]

    def outcome(observed: Observed) -> ProbeRun:
        return ProbeRun(observed, stdout_path, stderr_path, _digest(stdout_path), _digest(stderr_path), resolved)

    if not isolation_available():
        for p in (stdout_path, stderr_path):
            p.write_bytes(b"")
        return outcome(Observed(None, "", "", False, "isolation_unavailable: no OS sandbox on this host; the probe "
                                                      "was not run"))
    before = tree_hash(export_dir)
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": os.environ.get("LANG", "C.UTF-8"),
           "HOME": str(scratch), "TMPDIR": str(scratch), "PYTHONDONTWRITEBYTECODE": "1",
           "PYTHONPYCACHEPREFIX": str(scratch / "pycache"), "BUILDCTL_PROBE_SCRATCH": str(scratch),
           "PYTHONPATH": candidate_pythonpath(export_dir)}
    command = [SANDBOX, "-p", _profile(scratch), python, "-c", _LAUNCH, str(max(max_file_bytes, max_output_bytes)),
               *resolved]
    proc = run_owned(command, cwd=export_dir, stdout_path=stdout_path, stderr_path=stderr_path, env=env,
                     deadline_ts=time.time() + timeout_seconds, on_start=on_start or (lambda *_: None),
                     cancel_event=cancel_event)
    shutil.rmtree(scratch, ignore_errors=True)
    stdout = stdout_path.read_bytes()[:max_output_bytes].decode("utf-8", "replace")
    stderr = stderr_path.read_bytes()[:max_output_bytes].decode("utf-8", "replace")
    failure = ""
    if proc.launch_error:
        failure = f"launch_failed: {proc.launch_error}"
    elif proc.cancelled:
        failure = "cancelled"
    elif proc.timed_out:
        failure = f"timeout after {timeout_seconds}s"
    elif max(stdout_path.stat().st_size, stderr_path.stat().st_size) > max_output_bytes:
        failure = f"output_oversized: over {max_output_bytes} bytes; a truncated output cannot match a prediction"
    elif proc.exit_code is not None and proc.exit_code < 0:
        name = signal.Signals(-proc.exit_code).name if -proc.exit_code in signal.valid_signals() else proc.exit_code
        failure = (f"killed by {name}: a denied write or network access, or the file size limit"
                   if proc.exit_code in (-signal.SIGKILL, -signal.SIGXFSZ) else f"killed by {name}")
    elif tree_hash(export_dir) != before:
        failure = "source_mutated: the pre-fix export changed during the probe"
    return outcome(Observed(proc.exit_code, stdout, stderr, not failure, failure))
