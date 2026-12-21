"""`buildctl health` and the watchdog: model-free checks that everything which should be progressing is.

Workers report their own stops (BLOCKED, ACCEPTED) but cannot report their own death or a hang. The watchdog runs
outside them (launchd, every two minutes) and sends a macOS notification when a problem appears, hourly while it
lasts, and when it clears. It flags: no build worker running; an active build that no worker holds; an active build
with no update for `[watch] stall_minutes`; a verification check past its time limit; and, when
`[watch] pod_dispatch_env` is set, the GPU queue not answering or paused, its pod worker missing or silent, or a queue
job left uncertain."""

from __future__ import annotations

import json
import subprocess
import time
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from .inbox import STAGE
from .stops import park_next, park_summary, parked, session_turn
from .util import atomic_write_json

WORKER_LABEL = "com.local.agent-build-controller.worker"
REMIND_SECONDS = 3600.0
WATCHDOG_STALE_SECONDS = 600.0
QUEUE_WORKER_SILENT_SECONDS = 120.0
CHECK_OVERRUN_GRACE_SECONDS = 300.0
DISK_FLOOR_BYTES = 2 * 2**30  # a builder call and a checkout need more than this; below it, work dies mid-run

_run = subprocess.run  # module-level so tests can replace the runner


def since(seconds: float) -> str:
    seconds = max(0.0, seconds)
    if seconds < 60:
        return "just now"
    return f"{int(seconds // 60)}m ago" if seconds < 3600 else f"{seconds / 3600:.1f}h ago"


def _ts(stamp: str) -> float:
    return datetime.fromisoformat(stamp).timestamp()


def _problem(key: str, kind: str, project: str | None, message: str, task_id: str | None = None) -> dict[str, Any]:
    return {"key": key, "kind": kind, "project": project, "task_id": task_id, "message": message}


def last_update(ctrl: Any, task: dict[str, Any]) -> float:
    """The newest sign of progress: a task event, or output from an agent call that is still running."""
    stamps = [_ts(task["updated_at"])]
    row = ctrl.store.one("SELECT MAX(created_at) AS at FROM events WHERE task_id=?", (task["task_id"],))
    if row and row["at"]:
        stamps.append(_ts(row["at"]))
    for call in ctrl.store.query("SELECT attempt_dir FROM calls WHERE task_id=? AND finished_at IS NULL",
                                 (task["task_id"],)):
        attempt = Path(call["attempt_dir"])
        if attempt.is_dir():
            stamps += [p.stat().st_mtime for p in attempt.iterdir() if p.is_file()]
    return max(stamps)


def launchd_workers() -> int | None:
    """Running build workers installed as launchd jobs; None when launchd cannot be asked."""
    try:
        proc = _run(["launchctl", "list"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    rows = [line.split("\t") for line in proc.stdout.splitlines()]
    return sum(1 for r in rows if len(r) == 3 and r[2].startswith(WORKER_LABEL) and r[0].isdigit())


def _running_checks(ctrl: Any, task: dict[str, Any], now: float) -> tuple[bool, str | None]:
    rows = ctrl.store.query("SELECT verification_id, started_at FROM verifications WHERE task_id=? AND "
                            "status='running'", (task["task_id"],))
    if not rows:
        return False, None
    contract, _, _ = ctrl.contract(task)
    limits = {s["id"]: float(s["timeout_seconds"]) for s in contract["verification_specs"]}
    for row in rows:
        limit = limits.get(row["verification_id"], 600.0)
        if now - _ts(row["started_at"]) > limit + CHECK_OVERRUN_GRACE_SECONDS:
            return True, row["verification_id"]
    return True, None


def _fetch_state(url: str, token: str) -> dict[str, Any]:
    request = urllib.request.Request(url.rstrip("/") + "/api/state", headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def _read_env(path: Path) -> dict[str, str]:
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip().strip("'\"")
    return values


def queue_problems(env_path: Path, now: float, fetch: Callable[[str, str], dict[str, Any]]) -> list[dict[str, Any]]:
    try:
        env = _read_env(env_path)
    except OSError as exc:
        return [_problem("queue:config", "queue config", "GPU queue", f"cannot read {env_path}: {exc}")]
    url, token = env.get("POD_DISPATCH_URL", ""), env.get("DISPATCH_TOKEN", "")
    if not url or not token:
        return [_problem("queue:config", "queue config", "GPU queue",
                         f"{env_path} lacks POD_DISPATCH_URL or DISPATCH_TOKEN")]
    try:
        state = fetch(url, token)
    except Exception as exc:  # any failure to answer is the problem being reported
        return [_problem("queue:down", "queue down", "GPU queue",
                         f"The GPU queue at {url} is not answering ({type(exc).__name__}), so builds that need the pod "
                         "cannot run. Restart it: launchctl kickstart -k gui/$(id -u)/com.local.pod-dispatch.live")]
    out = []
    if state.get("paused"):
        out.append(_problem("queue:paused", "queue paused", "GPU queue",
                            "The GPU queue is paused: queued GPU work will not start"))
    worker = state.get("worker") or {}
    if not worker.get("id"):
        out.append(_problem("queue:no-worker", "pod worker missing", "GPU queue",
                            "No pod worker is connected to the GPU queue: the pod is stopped, the tunnel is down, or "
                            "the worker was never started (/workspace/pod-dispatch/start.sh)"))
    elif now - float(worker.get("seen") or 0) > QUEUE_WORKER_SILENT_SECONDS:
        out.append(_problem("queue:worker-silent", "pod worker silent", "GPU queue",
                            f"The pod worker was last seen {since(now - float(worker.get('seen') or 0))}: the pod "
                            "stopped, its SSH port changed, the tunnel dropped, or the worker crashed"))
    for job in state.get("jobs") or []:
        if job.get("status") == "uncertain":
            out.append(_problem(f"queue:uncertain:{job.get('id')}", "GPU job uncertain", "GPU queue",
                                f"GPU job '{job.get('title')}' is uncertain: the pod worker lost it mid-request, and "
                                "nothing else runs until it is reconciled on the pod"))
    return out


def disk_free(root: Path) -> int | None:
    import shutil

    try:
        return shutil.disk_usage(root).free
    except OSError:
        return None


def problems(ctrl: Any, now: float | None = None, workers: Callable[[], int | None] | None = None,
             fetch: Callable[[str, str], dict[str, Any]] | None = None,
             free_bytes: Callable[[Path], int | None] | None = None) -> list[dict[str, Any]]:
    now = time.time() if now is None else now
    count = (workers or launchd_workers)()
    out = []
    free = (free_bytes or disk_free)(ctrl.config.state_root)
    if free is not None and free < DISK_FLOOR_BYTES:
        out.append(_problem("disk:low", "disk almost full", None,
                            f"Only {free / 2**30:.1f} GB is free where builds keep their state: agent calls are "
                            f"killed mid-run and checkouts fail. The controller's own state is under "
                            f"{ctrl.config.state_root}."))
    if count == 0:
        out.append(_problem("workers:down", "no workers", None,
                            "No build worker is running, so no build can progress (OPERATIONS.md §4 starts them)"))
    held = {r["task_id"] for r in ctrl.store.query("SELECT task_id FROM worker_leases WHERE expires_ts>?", (now,))}
    stall = float(ctrl.config.watch["stall_minutes"]) * 60
    grace = max(3 * float(ctrl.config.worker["lease_seconds"]), 180.0)
    rows = ctrl.store.query("SELECT task_id FROM tasks WHERE state NOT IN ('BLOCKED', 'NEEDS_USER', 'ACCEPTED', "
                            "'CANCELLED') ORDER BY created_ts")
    for row in rows:
        task = ctrl.task(row["task_id"])
        tid, project = task["task_id"], Path(task["repo_path"]).name
        label = f"{project} ({STAGE.get(task['state'], task['state'])})"
        if task["state"] == "WAITING_DEPENDENCY":
            # Parked on a dependency is visible, not a stall; only a wait nothing will end is a problem.
            if parked(task):
                out.append(_problem(f"task:{tid}:parked", "parked", project,
                                    f"{label}: {park_summary(task)}; it needs you: {park_next(task, 'buildctl')}",
                                    tid))
            continue
        if session_turn(task):
            continue  # the chat that submitted it is building; no worker is meant to hold it
        quiet = now - last_update(ctrl, task)
        if tid not in held:
            # Waiting behind busy workers is normal; a free worker that leaves it unheld is not.
            if (count is None or len(held) < max(count, 1)) and quiet > grace:
                out.append(_problem(f"task:{tid}:unheld", "not held", project,
                                    f"{label}: no worker has held this build for {since(quiet)[:-4]}; a worker "
                                    "died or hung", tid))
            continue
        checking, overrun = _running_checks(ctrl, task, now)
        if overrun:
            out.append(_problem(f"task:{tid}:check-overrun", "check overran", project,
                                f"{label}: check {overrun} is past its time limit and was not stopped", tid))
        elif not checking and quiet > stall:
            out.append(_problem(f"task:{tid}:stalled", "no updates", project,
                                f"{label}: no update for {since(quiet)[:-4]}", tid))
    env = ctrl.config.watch.get("pod_dispatch_env")
    if env:
        out += queue_problems(Path(env), now, fetch or _fetch_state)
    return out


def _state_path(ctrl: Any) -> Path:
    return ctrl.config.state_root / "health.json"


def watchdog_problem(ctrl: Any, now: float | None = None) -> dict[str, Any] | None:
    now = time.time() if now is None else now
    path = _state_path(ctrl)
    if not path.is_file():
        return _problem("watchdog:missing", "watchdog off", None,
                        "The watchdog is not installed, so a stopped build will not alert you "
                        "(buildctl launchd-plist --watchdog; OPERATIONS.md)")
    last = float(json.loads(path.read_text(encoding="utf-8"))["last_run_ts"])
    if now - last > WATCHDOG_STALE_SECONDS:
        return _problem("watchdog:stale", "watchdog off", None,
                        f"The watchdog last ran {since(now - last)}, so stopped builds are not alerting you")
    return None


def watch_once(ctrl: Any, now: float | None = None, run: Callable[..., Any] | None = None,
               find: Callable[[], list[dict[str, Any]]] | None = None) -> dict[str, Any]:
    """One watchdog pass: notify new problems, remind hourly, announce cleared ones. A failed notification is
    retried on the next pass and reported to the caller."""
    from .notify import _quoted

    now = time.time() if now is None else now
    run = run or _run
    found = find() if find else problems(ctrl, now)
    path = _state_path(ctrl)
    before = json.loads(path.read_text(encoding="utf-8"))["problems"] if path.is_file() else {}
    current: dict[str, dict[str, Any]] = {}
    sent: list[str] = []
    failures: list[str] = []

    def send(title: str, message: str) -> bool:
        script = f"display notification {_quoted(message)} with title {_quoted(title)}"
        try:
            proc = run(["osascript", "-e", script], capture_output=True, text=True, timeout=10)
            error = None if proc.returncode == 0 else proc.stderr.strip() or f"osascript exited {proc.returncode}"
        except Exception as exc:  # reported to the caller, never swallowed
            error = f"{type(exc).__name__}: {exc}"
        if error:
            failures.append(f"{title}: {error}")
            return False
        sent.append(f"{title}: {message}")
        return True

    for item in found:
        old = before.get(item["key"])
        fresh = old is None or old["notified_ts"] is None
        due = fresh or now - old["notified_ts"] >= REMIND_SECONDS
        notified = old["notified_ts"] if old else None
        if due and send("Build problem" if fresh else "Still a build problem", item["message"]):
            notified = now
        current[item["key"]] = {"message": item["message"], "first_ts": old["first_ts"] if old else now,
                                "notified_ts": notified}
    for key, old in before.items():
        if key not in current and old["notified_ts"] is not None:
            send("Build problem cleared", old["message"])
    atomic_write_json(path, {"last_run_ts": now, "problems": current})
    return {"problems": found, "sent": sent, "failures": failures}
