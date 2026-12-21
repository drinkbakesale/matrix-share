"""Operational runbooks: the only operational actions recovery can execute.

A model proposes; this module decides. Each runbook declares the capability it needs, the targets it touches, a
precondition, the action, a postcondition that is checked after it runs, and how its effects are reconciled. A proposal
naming an unknown runbook, malformed params, an unauthorized capability or target, or a failed precondition is refused
and recorded, never executed. No runbook deletes anything outside controller-owned state, restarts a service that is
healthy or still owns running work, or resubmits external work whose outcome is uncertain.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from jsonschema import Draft202012Validator

from . import authority

_run = subprocess.run  # module-level so tests can replace side effects without touching subprocess itself
_sleep = time.sleep


def _fetch(url: str, token: str) -> dict[str, Any]:
    from .health import _fetch_state

    return _fetch_state(url, token)


@dataclass
class Context:
    ctrl: Any
    task: dict[str, Any]
    policy: Any


@dataclass
class Runbook:
    id: str
    capability: str
    summary: str
    params: dict[str, Any]
    targets: Callable[[Context, dict[str, Any]], list[str]]
    precondition: Callable[[Context, dict[str, Any]], str | None]
    action: Callable[[Context, dict[str, Any]], dict[str, Any]]
    postcondition: Callable[[Context, dict[str, Any], dict[str, Any]], str | None]
    reconcile: str


def _queue_env(ctx: Context) -> tuple[str, str]:
    path = ctx.ctrl.config.watch.get("pod_dispatch_env") or ""
    values = {}
    if path and Path(path).is_file():
        from .health import _read_env

        values = _read_env(Path(path))
    url = values.get("POD_DISPATCH_URL") or os.environ.get("POD_DISPATCH_URL", "")
    token = values.get("DISPATCH_TOKEN") or os.environ.get("DISPATCH_TOKEN", "")
    return url, token


def _queue_state(ctx: Context) -> tuple[dict[str, Any] | None, str]:
    url, token = _queue_env(ctx)
    if not url or not token:
        return None, "the GPU queue URL or token is not configured for the controller"
    try:
        return _fetch(url, token), ""
    except Exception as exc:  # the failure to answer is the observation
        return None, f"the GPU queue at {url} is not answering ({type(exc).__name__})"


# ----- temp_dir.ensure ---------------------------------------------------------------------------------------------
def _temp_action(ctx: Context, params: dict[str, Any]) -> dict[str, Any]:
    root = Path(tempfile.gettempdir())
    with tempfile.NamedTemporaryFile(prefix="bc-probe-", dir=root, delete=True) as handle:
        handle.write(b"ok")
        handle.flush()
    return {"temp_root": str(root), "free_bytes": shutil.disk_usage(root).free}


def _temp_post(ctx: Context, params: dict[str, Any], result: dict[str, Any]) -> str | None:
    return None if result["free_bytes"] > 256 * 2**20 else f"only {result['free_bytes']} bytes free in the temp root"


# ----- queue.health / queue.reconcile_job ------------------------------------------------------------------------------
def _queue_health(ctx: Context, params: dict[str, Any]) -> dict[str, Any]:
    state, problem = _queue_state(ctx)
    if state is None:
        return {"answering": False, "problem": problem}
    worker = state.get("worker") or {}
    return {"answering": True, "mode": state.get("mode"), "paused": bool(state.get("paused")),
            "worker": worker.get("id"), "worker_seen": worker.get("seen"),
            "running": [j.get("id") for j in state.get("jobs") or [] if j.get("status") == "running"],
            "uncertain": [j.get("id") for j in state.get("jobs") or [] if j.get("status") == "uncertain"]}


def _answered(ctx: Context, params: dict[str, Any], result: dict[str, Any]) -> str | None:
    return None if result.get("answering") else result.get("problem") or "the queue did not answer"


def _reconcile_job(ctx: Context, params: dict[str, Any]) -> dict[str, Any]:
    state, problem = _queue_state(ctx)
    if state is None:
        return {"answering": False, "problem": problem}
    jobs = [j for j in state.get("jobs") or [] if j.get("idempotency_key") == params["idempotency_key"]]
    return {"answering": True, "jobs": [{k: j.get(k) for k in ("id", "status", "title")} for j in jobs],
            "note": "observed only; an uncertain job is never resubmitted"}


# ----- service.restart ---------------------------------------------------------------------------------------------
def _restart_pre(ctx: Context, params: dict[str, Any]) -> str | None:
    health = _queue_health(ctx, {})
    if health.get("answering") and not health.get("paused"):
        return "the service is healthy; a restart would only interrupt it"
    if health.get("running") or health.get("uncertain"):
        return f"the service still owns work {health.get('running') or health.get('uncertain')}; not restarting it"
    return None


def _restart(ctx: Context, params: dict[str, Any]) -> dict[str, Any]:
    proc = _run(["launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{params['label']}"], capture_output=True,
                text=True, timeout=30)
    for _ in range(int(params.get("wait_seconds", 20))):
        if _queue_health(ctx, {}).get("answering"):
            break
        _sleep(1)
    return {"exit_code": proc.returncode, "stderr": (proc.stderr or "")[-500:], **_queue_health(ctx, {})}


# ----- artifacts.cleanup -------------------------------------------------------------------------------------------
def _linked_entries(checkout: Path, entries: Path) -> set[str]:
    """Dependency cache entries a checkout links to (its tree, or the packages inside a directory of links)."""
    found: set[str] = set()
    for child in checkout.iterdir() if checkout.is_dir() else []:
        links = [child] if child.is_symlink() else [g for g in child.iterdir() if g.is_symlink()] if child.is_dir() else []
        for link in links:
            target = Path(os.path.realpath(link))
            if entries in target.parents:
                found.add(target.relative_to(entries).parts[0])
    return found


def _size(root: Path) -> int:
    return sum(p.stat().st_size for p in root.rglob("*") if p.is_file() and not p.is_symlink())


def _cleanup(ctx: Context, params: dict[str, Any]) -> dict[str, Any]:
    """Remove controller-owned artifacts older than the retention that nothing live uses: verification checkouts no
    live task's binding references, and dependency cache entries no remaining checkout links to. Results, logs and
    reports stay. Nothing outside the state root is touched, and nothing is followed through a link."""
    from .deps import READY, locked, remove_entry
    from .store import ACTIVE_STATES, SCHEDULED_STATES
    from .workspace import remove_tree

    state_root = Path(ctx.ctrl.config.state_root).resolve()
    cutoff = time.time() - float(params["older_than_seconds"])
    keep, verifying = set(), set()
    live = sorted(ACTIVE_STATES | SCHEDULED_STATES | {"NEEDS_USER", "BLOCKED"})
    for row in ctx.ctrl.store.query(f"SELECT task_id, state, ctx_json FROM tasks WHERE state IN "
                                    f"({','.join('?' * len(live))})", live):
        task_ctx = json.loads(row["ctx_json"])
        if task_ctx.get("verification_run_id"):
            keep.add(task_ctx["verification_run_id"])
        if row["state"] == "VERIFYING":
            verifying.add(row["task_id"])  # its current run is not in its ctx until the run finishes
    removed, kept, freed = [], [], 0
    for checkout in sorted(state_root.glob("tasks/*/candidates/*/verification/vrun-*/checkout")):
        owner = checkout.relative_to(state_root).parts[1]
        resolved = checkout.resolve()
        if checkout.is_symlink() or state_root not in resolved.parents:
            continue
        if checkout.parent.name in keep or owner in verifying or checkout.stat().st_mtime > cutoff:
            kept.append(checkout)
            continue
        size = _size(checkout)
        remove_tree(checkout)
        removed.append(str(checkout))
        freed += size
    entries_removed: list[str] = []
    entries = state_root / "dep-cache" / "entries"
    if entries.is_dir() and not verifying:  # a running verification may be linking an entry right now
        linked = set().union(*(_linked_entries(c, entries) for c in kept)) if kept else set()
        for entry in sorted(entries.iterdir()):
            marker = entry / READY
            stamp = (marker if marker.is_file() else entry).stat().st_mtime
            if entry.is_symlink() or entry.name in linked or stamp > cutoff:
                continue
            try:
                with locked(entries.parent / "locks" / f"{entry.name}.lock", blocking=False):
                    size = _size(entry)
                    remove_entry(entry, entries)
            except BlockingIOError:
                continue  # being populated
            entries_removed.append(entry.name)
            freed += size
    return {"removed": removed[:200], "removed_count": len(removed), "freed_bytes": freed, "kept_runs": sorted(keep),
            "skipped_verifying_tasks": sorted(verifying), "dependency_entries_removed": entries_removed}


# ----- deps.evict_entry --------------------------------------------------------------------------------------------
def _deps_entry(ctx: Context, params: dict[str, Any]) -> tuple[Path, Path]:
    from .deps import cache_root_for

    root = cache_root_for(ctx.ctrl.config, ctx.policy.data.get("environment") or {})
    return root, root / "entries" / params["entry"]


def _evict_pre(ctx: Context, params: dict[str, Any]) -> str | None:
    root, entry = _deps_entry(ctx, params)
    if not (entry.exists() or entry.is_symlink()):
        return f"there is no dependency cache entry {params['entry']} under {root}"
    running = [r["task_id"] for r in ctx.ctrl.store.query("SELECT task_id FROM tasks WHERE state='VERIFYING'")]
    if running:
        return f"verification is running for {running} and may be using the entry; it is not evicted under them"
    return None


def _evict(ctx: Context, params: dict[str, Any]) -> dict[str, Any]:
    """Remove one cache entry (a corrupt tree, or an install that succeeded but is unusable) so the next verification
    repopulates it from the recipe. Refuses while the entry is being populated."""
    from .deps import READY, locked, remove_entry

    root, entry = _deps_entry(ctx, params)
    with locked(root / "locks" / f"{params['entry']}.lock", blocking=False):
        was_ready = (entry / READY).is_file()
        remove_entry(entry, root / "entries")
    return {"entry": str(entry), "was_ready": was_ready, "exists": entry.exists() or entry.is_symlink()}


def _always_ok(ctx: Context, params: dict[str, Any], result: dict[str, Any] | None = None) -> str | None:
    return None


def _no_targets(ctx: Context, params: dict[str, Any]) -> list[str]:
    return []


REGISTRY: dict[str, Runbook] = {rb.id: rb for rb in [
    Runbook("temp_dir.ensure", authority.OBSERVE, "Check the temp root is writable and has space.",
            {"type": "object", "additionalProperties": False, "properties": {}},
            _no_targets, _always_ok, _temp_action, _temp_post, "nothing to reconcile: only a temporary probe file"),
    Runbook("queue.health", authority.OBSERVE, "Read the GPU queue state (mode, pause, worker, running/uncertain jobs).",
            {"type": "object", "additionalProperties": False, "properties": {}},
            _no_targets, _always_ok, _queue_health, _answered, "read-only"),
    Runbook("queue.reconcile_job", authority.OBSERVE,
            "Find external GPU jobs by idempotency key; report their status without resubmitting anything.",
            {"type": "object", "additionalProperties": False, "required": ["idempotency_key"],
             "properties": {"idempotency_key": {"type": "string", "minLength": 8, "maxLength": 200}}},
            _no_targets, _always_ok, _reconcile_job, _answered, "read-only"),
    Runbook("service.restart", "service_restart",
            "Restart one named launchd service that is unhealthy and owns no running work.",
            {"type": "object", "additionalProperties": False, "required": ["label"],
             "properties": {"label": {"type": "string", "pattern": r"^[A-Za-z0-9_.-]{1,120}$"},
                            "wait_seconds": {"type": "integer", "minimum": 1, "maximum": 120}}},
            lambda ctx, params: [params["label"]], _restart_pre, _restart, _answered,
            "work owned by the service was checked before the restart; uncertain jobs are left for reconciliation"),
    Runbook("artifacts.cleanup", "controller_environment",
            "Delete expired controller-owned verification checkouts and dependency cache entries nothing live uses.",
            {"type": "object", "additionalProperties": False, "required": ["older_than_seconds"],
             "properties": {"older_than_seconds": {"type": "number", "minimum": 3600}}},
            lambda ctx, params: [str(ctx.ctrl.config.state_root)], _always_ok, _cleanup, _always_ok,
            "only reproducible checkouts are removed; results, logs, reports and active runs stay"),
    Runbook("deps.evict_entry", "controller_environment",
            "Remove one dependency cache entry so the next verification reinstalls it from the project's recipe.",
            {"type": "object", "additionalProperties": False, "required": ["entry"],
             "properties": {"entry": {"type": "string", "pattern": r"^[A-Za-z0-9_.-]{1,80}-[0-9a-f]{40}$"}}},
            lambda ctx, params: [str(_deps_entry(ctx, params)[0])], _evict_pre, _evict,
            lambda ctx, params, result: "the entry still exists" if result["exists"] else None,
            "an evicted entry is rebuilt from the same recipe and inputs on the next verification"),
]}


def catalog() -> list[dict[str, Any]]:
    return [{"runbook": rb.id, "capability": rb.capability, "summary": rb.summary, "params": rb.params,
             "reconcile": rb.reconcile} for rb in REGISTRY.values()]


def _parse(action: dict[str, Any]) -> tuple[Runbook | None, dict[str, Any], list[str]]:
    runbook = REGISTRY.get(action.get("runbook") or "")
    if runbook is None:
        return None, {}, [f"runbook {action.get('runbook')!r} is not one the controller can execute"]
    try:
        params = json.loads(action.get("params_json") or "{}")
    except ValueError as exc:
        return runbook, {}, [f"runbook {runbook.id} params_json is not JSON: {exc}"]
    errors = [f"runbook {runbook.id} params: {e.message}" for e in Draft202012Validator(runbook.params).iter_errors(params)]
    return runbook, params if isinstance(params, dict) else {}, errors


def check_action(ctrl: Any, task: dict[str, Any], policy: Any, action: dict[str, Any]) -> list[str]:
    """Plan-time check of a non-stage action: registered runbook, valid params, covering authorization."""
    if action["kind"] == "maintenance_task":
        from .maintenance import check

        return check(ctrl, task, policy, action)
    runbook, params, errors = _parse(action)
    if runbook is None or errors:
        return errors
    decision = authority.decide(policy, runbook.capability, runbook.targets(Context(ctrl, task, policy), params),
                                _uses(ctrl, task, runbook.id))
    return [] if decision.authorized else [decision.reason]


def _uses(ctrl: Any, task: dict[str, Any], runbook_id: str) -> int:
    row = ctrl.store.one("SELECT COUNT(*) AS n FROM recovery_actions a JOIN recovery_episodes e ON "
                         "e.episode_id=a.episode_id WHERE e.task_id=? AND a.kind=? AND a.status='validated'",
                         (task["task_id"], f"runbook:{runbook_id}"))
    return int(row["n"]) if row else 0


@dataclass
class Outcome:
    runbook: str
    status: str  # validated | failed | refused
    result: dict[str, Any]
    authorization: dict[str, Any]
    detail: str


def run_action(ctrl: Any, task: dict[str, Any], policy: Any, action: dict[str, Any]) -> Outcome:
    """Authorize, check the precondition, run, then verify the postcondition. Never raises for a refused action."""
    runbook, params, errors = _parse(action)
    if runbook is None or errors:
        return Outcome(action.get("runbook") or "?", "refused", {}, {}, "; ".join(errors))
    ctx = Context(ctrl, task, policy)
    decision = authority.decide(policy, runbook.capability, runbook.targets(ctx, params), _uses(ctrl, task, runbook.id))
    if not decision.authorized:
        return Outcome(runbook.id, "refused", {}, decision.as_dict(), decision.reason)
    blocked = runbook.precondition(ctx, params)
    if blocked:
        return Outcome(runbook.id, "refused", {}, decision.as_dict(), f"precondition not met: {blocked}")
    try:
        result = runbook.action(ctx, params)
    except Exception as exc:  # recorded as the runbook's failure, with its type
        return Outcome(runbook.id, "failed", {"error": f"{type(exc).__name__}: {exc}"}, decision.as_dict(),
                       f"{runbook.id} raised {type(exc).__name__}")
    problem = runbook.postcondition(ctx, params, result)
    return Outcome(runbook.id, "failed" if problem else "validated", result, decision.as_dict(),
                   problem or "postcondition verified")
