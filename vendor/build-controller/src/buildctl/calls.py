"""Agent call lifecycle: budget reservation, durable call records, recovery reuse, provider retry."""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import budget, faults
from .adapters import AgentRequest, AgentResult, make_adapter
from .policy import Policy
from .prompts import SCHEMA_FOR_ROLE
from .store import add_event
from .util import (IntegrityError, atomic_write_json, atomic_write_text, new_id, now_ts, read_json, sha256_file,
                   utc_now)
from .workspace import reset_worktree, save_partial_diff
from .efficiency import admit as admit_provider, release as release_provider


def release_id() -> str:
    from .release import identity

    return identity()["release_id"]

# Only the Claude builder continues its own session across repairs. Every other role is a Codex role (architect,
# reviewers, recovery director and operator) and always starts a fresh `codex exec` session.
RESUMABLE_ROLES = frozenset({"builder", "orchestrator"})
# A builder call made to diagnose (diagnosis_gate.py) returns a diagnosis proposal, not a builder report.
DIAGNOSE = "diagnose"
# Read-only builder-model calls of the severity auditor (triage.py), each with its own output schema.
TRIAGE, CONFIRM_FIX = "severity_triage", "fix_confirmation"
# The build organizer's read-only plan (parallel.py).
PLAN_BUILD = "build_plan"
# Read-only AI call run when the repair ceiling is reached (convergence.py): accept, grant, or escalate.
REPAIR_CEILING_TRIAGE = "repair_ceiling_triage"
OWN_SCHEMA_PURPOSES = {DIAGNOSE: "diagnosis_proposal", TRIAGE: "severity_triage", CONFIRM_FIX: "fix_confirmation",
                       PLAN_BUILD: "build_plan", REPAIR_CEILING_TRIAGE: "repair_ceiling_triage"}
UNIT_PREFIX = "unit:"  # a parallel unit's builder call: never reused as another call, nor another call as one
ORCHESTRATOR_PREFIX = "orchestrator:"  # a parallel wave's persistent Claude session that answers unit questions


def schema_for(role: str, purpose: str) -> str:
    if role == "orchestrator":
        return "unit_answer"
    return OWN_SCHEMA_PURPOSES.get(purpose) or SCHEMA_FOR_ROLE[role]

TRANSIENT = re.compile(r"(?i)(rate.?limit|\b429\b|overloaded|\b529\b|\b503\b|temporarily unavailable)")


@dataclass
class Prepared:
    prompt: str
    cwd: Path
    readable: list[Path] = field(default_factory=list)
    writable: list[Path] = field(default_factory=list)
    context: dict[str, Any] = field(default_factory=dict)
    # Optional shadow decision descriptor (shadow/capture.py): nodes, frozen view and artifacts. Telemetry only.
    shadow: dict[str, Any] | None = None
    # The role's output schema narrowed to this request (schemas.review_request_schema); None means the role's own.
    schema: dict[str, Any] | None = None


@dataclass
class CallOutcome:
    call_id: str | None
    result: AgentResult | None
    attempt_dir: Path | None
    budget_block: str | None = None
    recovered: bool = False
    role: str = ""
    budget_kind: str | None = None
    scheduled_until: float | None = None


def result_from_row(row: dict[str, Any]) -> AgentResult | None:
    path = row.get("result_path")
    if not path or not Path(path).is_file() or sha256_file(path) != row.get("result_hash"):
        return None
    return AgentResult(**read_json(path))


def finalize(ctrl: Any, task_id: str, call_id: str, role: str, stage: str, attempt_dir: Path,
             result: AgentResult, seconds: float) -> None:
    result_hash = atomic_write_json(attempt_dir / "result.json", result.as_dict())
    usage_known = result.usage is not None and result.status in {"ok", "error"}
    with ctrl.store.tx() as conn:
        conn.execute(
            "UPDATE calls SET status='completed', exit_status=?, exit_code=?, error_kind=?, error_detail=?, "
            "result_path=?, result_hash=?, usage_json=?, usage_known=?, reported_model=?, "
            "session_id=COALESCE(?, session_id), finished_at=? WHERE call_id=? AND status='started'",
            (result.status, result.exit_code, result.error_kind, (result.error_detail or "")[:8000],
             str(attempt_dir / "result.json"), result_hash, json.dumps(result.usage) if usage_known else None,
             1 if usage_known else 0, result.reported_model, result.session_id, utc_now(), call_id))
        budget.record_usage(conn, task_id, call_id, role, stage, result.usage if usage_known else None, seconds,
                            "" if usage_known else f"usage unknown ({result.status})")
        if result.error_kind in {"unavailable_provider", "permission_denied"}:
            # A refused call is a dependency probe, not work: recovery-coordinated budgets do not count it.
            conn.execute("UPDATE calls SET budget_pool='probe' WHERE call_id=? AND budget_pool!='probe'", (call_id,))
        add_event(conn, task_id, "call_finished", {"call_id": call_id, "role": role, "status": result.status,
                                                   "error_kind": result.error_kind, "usage_known": usage_known,
                                                   "session_id": result.session_id}, key=f"call_finished:{call_id}")
    budget.check_token_alert(ctrl, task_id, call_id=call_id, role=role)


def _live_alert(ctrl: Any, task_id: str, call_id: str, role: str) -> Callable[[int], None]:
    """Mid-call token alert: finished calls plus this call's usage so far. Stops checking once it has alerted."""
    done = False

    def on_usage(in_flight: int) -> None:
        nonlocal done
        if not done:
            done = budget.check_token_alert(ctrl, task_id, call_id=call_id, role=role, in_flight=in_flight)

    return on_usage


def _launch(ctrl: Any, task: dict[str, Any], policy: Policy, *, role: str, purpose: str, profile: str,
            prepare: Callable[[Path], Prepared], cancel_event: threading.Event | None,
            resume_session: str | None, pre_snapshot: str | None,
            fresh_session_reason: str | None = None) -> CallOutcome:
    task_id, stage = task["task_id"], task["state"]
    bound = task["models"]["builder" if role == "orchestrator" else role]
    call_id = new_id("call")
    attempt_dir = ctrl.paths(task_id).attempts / call_id
    attempt_dir.mkdir(parents=True)
    prepared = prepare(attempt_dir)
    prompt_path = attempt_dir / "prompt.txt"
    atomic_write_text(prompt_path, prepared.prompt)
    new_session = None if resume_session else str(uuid.uuid4())
    # Builds have no overall time limit; only the per-call timeout bounds a single call.
    deadline = now_ts() + ctrl.config.limits["call_timeout_seconds"]
    pool = budget.pool_for(ctrl.store, task, role)
    req = AgentRequest(call_id=call_id, role=role, provider=bound["provider"], model=bound["model"], profile=profile,
                       cwd=prepared.cwd, attempt_dir=attempt_dir, prompt_path=prompt_path,
                       schema_name=schema_for(role, purpose), deadline_ts=deadline, resume_session_id=resume_session,
                       new_session_id=new_session, readable_dirs=prepared.readable, writable_dirs=prepared.writable,
                       context=prepared.context, schema=prepared.schema)
    atomic_write_json(attempt_dir / "request.json", {
        "call_id": call_id, "role": role, "purpose": purpose, "provider": req.provider, "model": req.model,
        "profile": profile, "cwd": str(req.cwd), "resume_session_id": resume_session,
        "new_session_id": new_session, "readable_dirs": [str(p) for p in req.readable_dirs],
        "writable_dirs": [str(p) for p in req.writable_dirs], "deadline_ts": deadline})
    known_session = resume_session or (new_session if req.provider != "codex" else None)
    with ctrl.store.tx() as conn:
        budget.reserve(conn, task_id, call_id, role, stage, policy["budget"]["reserve_tokens_per_call"])
        conn.execute(
            "INSERT INTO calls(call_id, task_id, role, stage, purpose, provider, model, session_id, resumed, "
            "attempt_dir, status, task_version, pre_snapshot, started_at, budget_pool, release_id) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (call_id, task_id, role, stage, purpose, req.provider, req.model, known_session,
             1 if resume_session else 0, str(attempt_dir), "started", task["version"], pre_snapshot, utc_now(), pool,
             release_id()))
        add_event(conn, task_id, "call_started", {"call_id": call_id, "role": role, "purpose": purpose,
                                                  "provider": req.provider, "model": req.model,
                                                  "resume_session_id": resume_session, "budget_pool": pool,
                                                  **({"fresh_session_reason": fresh_session_reason}
                                                     if fresh_session_reason and not resume_session else {})},
                  key=f"call_started:{call_id}")
    if prepared.shadow:
        # Pre-decision capture with the call's own identity, before the authoritative call runs. Fails open; a reused
        # call (run_agent) never reaches here, so its decision keeps the first launch's capture.
        from .shadow.capture import capture_call

        capture_call(ctrl, task, call_id, role, purpose, prepared)

    def on_start(pid: int, pgid: int, proc_start: str) -> None:
        with ctrl.store.tx() as conn:
            conn.execute("UPDATE calls SET pid=?, pgid=?, proc_start=? WHERE call_id=?",
                         (pid, pgid, proc_start, call_id))

    started = time.time()
    req.on_usage = _live_alert(ctrl, task_id, call_id, role)
    result = None
    try:
        result = make_adapter(req.provider, ctrl.config).run(req, on_start, cancel_event)
        finalize(ctrl, task_id, call_id, role, stage, attempt_dir, result, time.time() - started)
    finally:
        # A killed process leaves a bounded lease in provider_capacity. The next
        # admission reclaims it after expiry, so a dead worker cannot strand capacity.
        release_provider(ctrl, req.provider, req.provider,
                         failed_transient=bool(result and result.error_kind == "unavailable_provider"
                                               and TRANSIENT.search(result.error_detail or "")))
    faults.maybe_crash("after_call_complete", role)
    assert result is not None
    return CallOutcome(call_id, result, attempt_dir, role=role)


def reconcile_builder_worktree(ctrl: Any, task: dict[str, Any], call_id: str | None, attempt_dir: Path | None,
                               pre_snapshot: str | None) -> None:
    """A builder call that did not finish cleanly leaves unknown edits: save them, reset to the call's snapshot."""
    worktree = Path(task["worktree_path"]) if task.get("worktree_path") else None
    if not pre_snapshot or worktree is None or not worktree.exists() or attempt_dir is None:
        return
    save_partial_diff(worktree, attempt_dir / "partial.patch")
    reset_worktree(worktree, pre_snapshot)
    with ctrl.store.tx() as conn:
        add_event(conn, task["task_id"], "worktree_reconciled", {
            "call_id": call_id, "reset_to": pre_snapshot, "partial_patch": str(attempt_dir / "partial.patch")})


def run_agent(ctrl: Any, task: dict[str, Any], policy: Policy, *, role: str, purpose: str, profile: str,
              prepare: Callable[[Path], Prepared], cancel_event: threading.Event | None,
              resume_session: str | None = None, pre_snapshot: str | None = None,
              fresh_session_reason: str | None = None) -> CallOutcome:
    """Reuse a completed-but-unconsumed call for this exact task version, else launch within budget."""
    if resume_session is not None and (role not in RESUMABLE_ROLES or
            task["models"]["builder" if role == "orchestrator" else role]["provider"] == "codex"):
        # User rule (2026-09-18): every Codex call is a new `codex exec` session carrying only its bounded packet,
        # so a build's Codex cost never grows with earlier calls' history. No purpose or policy may resume one.
        raise IntegrityError(f"{role} ({purpose}) asked to resume session {resume_session}; only the Claude builder "
                             "resumes its session, Codex calls are always fresh")
    pending = ctrl.store.one(
        "SELECT * FROM calls WHERE task_id=? AND stage=? AND status='completed' AND task_version=? "
        "ORDER BY started_at DESC LIMIT 1", (task["task_id"], task["state"], task["version"]))
    if pending is not None and pending["purpose"] != purpose and (
            pending["purpose"] in OWN_SCHEMA_PURPOSES or purpose in OWN_SCHEMA_PURPOSES
            or pending["purpose"].startswith(UNIT_PREFIX) or purpose.startswith(UNIT_PREFIX)
            or pending["purpose"].startswith(ORCHESTRATOR_PREFIX) or purpose.startswith(ORCHESTRATOR_PREFIX)):
        pending = None  # a diagnosis, audit or unit is never reused as another kind of call, nor another call as one
    if pending is not None:
        result = result_from_row(pending)
        with ctrl.store.tx() as conn:
            if result is None:
                conn.execute("UPDATE calls SET status='uncertain', error_kind='result_artifact_missing_or_corrupt' "
                             "WHERE call_id=? AND status='completed'", (pending["call_id"],))
            add_event(conn, task["task_id"], "call_result_reused" if result else "call_result_unusable",
                      {"call_id": pending["call_id"]}, key=f"reuse:{pending['call_id']}:{task['version']}")
        if result is not None:
            return CallOutcome(pending["call_id"], result, Path(pending["attempt_dir"]), recovered=True,
                               role=pending["role"])
        if pending["role"] == "builder":
            reconcile_builder_worktree(ctrl, task, pending["call_id"], Path(pending["attempt_dir"]),
                                       pending["pre_snapshot"])
    retries = 0
    while True:
        exhausted = budget.exhaustion_kind(ctrl.store, task, policy, now_ts(), budget.pool_for(ctrl.store, task, role))
        if exhausted:
            return CallOutcome(None, None, None, budget_block=exhausted[1], role=role, budget_kind=exhausted[0])
        binding = task["models"]["builder" if role == "orchestrator" else role]
        provider = binding["provider"]
        account_key = provider
        # Shared cooldown is the admission guard. Existing worker/task leases
        # handle concurrency; a wall-clock active-call lease must not expire
        # during a legitimate long model call.
        allowed, retry_at = admit_provider(ctrl, provider, account_key, max_active=10**9)
        if not allowed:
            with ctrl.store.tx() as conn:
                add_event(conn, task["task_id"], "provider_capacity_wait",
                          {"provider": provider, "model": binding["model"], "wake_ts": retry_at})
            return CallOutcome(None, None, None, budget_block="provider_capacity", role=role,
                               scheduled_until=retry_at)
        try:
            outcome = _launch(ctrl, task, policy, role=role, purpose=purpose, profile=profile, prepare=prepare,
                              cancel_event=cancel_event, resume_session=resume_session, pre_snapshot=pre_snapshot,
                              fresh_session_reason=fresh_session_reason)
        except BaseException:
            release_provider(ctrl, provider, account_key)
            raise
        result = outcome.result
        assert result is not None
        transient = (result.status == "error" and result.error_kind == "unavailable_provider"
                     and TRANSIENT.search(result.error_detail or ""))
        if transient and retries < ctrl.config.limits["provider_retries"]:
            retries += 1
            with ctrl.store.tx() as conn:
                conn.execute("UPDATE calls SET status='consumed' WHERE call_id=? AND status='completed'",
                             (outcome.call_id,))
                add_event(conn, task["task_id"], "provider_retry", {"call_id": outcome.call_id, "retry": retries,
                                                                    "detail": result.error_detail[:500]})
            continue
        return outcome
