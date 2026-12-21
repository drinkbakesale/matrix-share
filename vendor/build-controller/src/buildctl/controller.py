"""Controller core: task paths, bound policy/contract loading, CAS transitions, findings, dispatch."""

from __future__ import annotations

import json
import sys
import threading
import traceback
from pathlib import Path
from typing import Any, Callable

from . import contracts
from .config import Config
from .policy import Policy
from .stops import parked, session_turn
from .store import ACTIVE_STATES, Store, add_event, cas_update
from .util import BuildctlError, IntegrityError, atomic_write_text, new_id, read_json, utc_now

BLOCKED_REASONS = {
    "missing_user_decision", "unavailable_provider", "permission_denied", "budget_exhausted",
    "infrastructure_failure", "repair_limit", "invalid_agent_output",
}
REPORT_STATES = {"ACCEPTED", "BLOCKED", "CANCELLED", "NEEDS_USER"}
# Decisions about the user's own requirements or a split between reviewers: no model may answer these.
# planning_questions: t-20261016-34b34d43's planner asked for a provider choice and a spend limit; routed to Astra as
# director, which can decide neither, two plans were refused before the user cancelled (lesson L-007).
USER_ONLY_DECISIONS = {"amendment_approval", "reviewer_disagreement", "planning_questions", "completion"}
# Transitions that record a failure or a retry of the consumed call rather than a valid result from it.
CALL_FAILURE_EVENTS = {"invalid_agent_output_retry", "task_blocked", "transition_rejected", "needs_user",
                       "recovery_started", "recovery_cycle_failed", "recovery_retry", "dependency_wait",
                       "candidate_changed_during_review", "recovery_plan_rejected"}
NOT_PROGRESS = {"RECOVERING", "WAITING_DEPENDENCY", "NEEDS_USER", "BLOCKED", "CANCELLED"}
DELETE = object()


class TaskPaths:
    def __init__(self, state_root: Path, task_id: str):
        self.root = state_root / "tasks" / task_id
        self.request = self.root / "request.md"
        self.policy = self.root / "policy.json"
        self.contracts = self.root / "contracts"
        self.attempts = self.root / "attempts"
        self.candidates = self.root / "candidates"
        # Outside the task directory so the builder's cwd is not a sibling of contracts and attempt records.
        self.worktree = state_root / "worktrees" / task_id
        self.base_snapshot = self.root / "base_snapshot"
        self.decisions = self.root / "decisions"
        self.amendments = self.root / "amendments"
        self.report = self.root / "report.md"
        self.errors = self.root / "errors"

    def contract_version(self, version: int) -> Path:
        return self.contracts / f"v{version}"

    def candidate(self, commit: str) -> Path:
        return self.candidates / commit


class _Abort(Exception):
    pass


def merge_ctx(ctx: dict[str, Any], updates: dict[str, Any]) -> dict[str, Any]:
    merged = dict(ctx)
    for key, value in updates.items():
        if value is DELETE:
            merged.pop(key, None)
        else:
            merged[key] = value
    return merged


class Controller:
    def __init__(self, config: Config, read_only: bool = False):
        self.config = config
        if not read_only:
            config.state_root.mkdir(parents=True, exist_ok=True)
        self.store = Store(config.state_root / "controller.sqlite", read_only=read_only)

    def paths(self, task_id: str) -> TaskPaths:
        return TaskPaths(self.config.state_root, task_id)

    def task(self, task_id: str) -> dict[str, Any]:
        task = self.store.task(task_id)
        if task is None:
            raise BuildctlError(f"unknown task {task_id}")
        return task

    def policy(self, task: dict[str, Any]) -> Policy:
        policy = Policy(read_json(self.paths(task["task_id"]).policy))
        if policy.hash != task["policy_hash"]:
            raise IntegrityError("task policy snapshot no longer matches its recorded hash")
        return policy

    def contract(self, task: dict[str, Any], version: int | None = None) -> tuple[dict[str, Any], dict[str, Any], str]:
        version = version or task["contract_version"]
        if version is None:
            raise BuildctlError(f"task {task['task_id']} has no contract yet")
        row = self.store.one("SELECT * FROM contract_versions WHERE task_id=? AND version=?",
                             (task["task_id"], version))
        if row is None:
            raise IntegrityError(f"contract version {version} record missing")
        version_dir = Path(row["dir_path"])
        contracts.verify_frozen(version_dir, json.loads(row["files_json"]))
        contract = read_json(version_dir / "contract.json")
        if contracts.contract_hash(contract) != row["contract_hash"]:
            raise IntegrityError("frozen contract hash mismatch")
        return contract, row, (version_dir / "architecture.md").read_text(encoding="utf-8")

    def notify(self) -> None:
        from .worker import notify
        notify(self.config.state_root)

    # ----- transitions ---------------------------------------------------------------------------
    def transition(self, task: dict[str, Any], to_state: str, event: str, payload: dict[str, Any] | None = None, *,
                   consume_call: str | None = None, before: Callable[[Any], None] | None = None,
                   ctx: dict[str, Any] | None = None, call_ok: bool | None = None,
                   markers: list[str] | None = None, **fields: Any) -> bool:
        """Atomic: consume the triggering call (once), progress markers for recovery episodes, side records, CAS
        state change, event. `call_ok` says whether the consumed call produced a valid result (default: inferred
        from the event)."""
        body = {"from": task["state"], "to": to_state, **(payload or {})}
        if ctx is not None:
            fields["ctx_json"] = json.dumps(merge_ctx(task["ctx"], ctx), sort_keys=True)
        if task.get("wake_ts") is not None and "wake_ts" not in fields:
            fields["wake_ts"] = None
        try:
            with self.store.tx() as conn:
                role = None
                if consume_call is not None:
                    cursor = conn.execute("UPDATE calls SET status='consumed' WHERE call_id=? AND status='completed'",
                                          (consume_call,))
                    if cursor.rowcount != 1:
                        raise _Abort(f"call {consume_call} already consumed or not completed")
                    row = conn.execute("SELECT role FROM calls WHERE call_id=?", (consume_call,)).fetchone()
                    role = row["role"] if row else None
                self._observe(conn, task, to_state, event, role, call_ok, markers)
                if before is not None:
                    before(conn)
                if task["state"] in {"BLOCKED", "NEEDS_USER"} and to_state not in {"BLOCKED", "NEEDS_USER"}:
                    self._pause_clock(conn, task)
                elif (session_turn(task) or parked(task)) and to_state != task["state"]:
                    self._pause_clock(conn, task)  # the chat building, or an operator grant, is the user's time
                if not cas_update(conn, task["task_id"], task["version"], event, body, state=to_state, **fields):
                    raise _Abort("task version changed (concurrent transition, cancellation or duplicate)")
        except _Abort as exc:
            with self.store.tx() as conn:
                add_event(conn, task["task_id"], "transition_rejected",
                          {"attempted": to_state, "event": event, "reason": str(exc), "call_id": consume_call})
            return False
        from .faults import maybe_crash

        maybe_crash(f"after_transition:{event}")  # test-only: a crash right after this outcome committed
        if to_state in REPORT_STATES:
            self.write_report(task["task_id"])
            # Only stops that need the user notify: a finished (ACCEPTED) or cancelled build does not (user decision
            # 2026-11-10: no alerts when tasks complete).
            if (self.config.notify and to_state not in {"CANCELLED", "ACCEPTED"}
                    and event not in {"policy_rebound", "environment_restored"}):
                from .notify import notify_stop
                notify_stop(self, task["task_id"], to_state, body)
        elif to_state == "WAITING_DEPENDENCY" and parked(self.task(task["task_id"])):
            # Nothing is scheduled to end this wait: it is a stop, reported like one.
            self.write_report(task["task_id"])
            if self.config.notify:
                from .notify import notify_stop
                notify_stop(self, task["task_id"], "PARKED", body)
        # A repair this transition confirmed (a finding resolved on a new candidate, a recovery cycle that succeeded)
        # was captured as a lesson draft in the transaction; hand it to the repository now, not when the task ends.
        # After the report and the notification, and it never raises: a draft must not cost a stop its report.
        from .lesson_drafts import export_pending

        export_pending(self, task["task_id"])
        if to_state in ACTIVE_STATES or to_state == "WAITING_DEPENDENCY":
            self.notify()
        return True

    @staticmethod
    def _observe(conn: Any, task: dict[str, Any], to_state: str, event: str, role: str | None,
                 call_ok: bool | None, markers: list[str] | None) -> None:
        """Progress this transition demonstrates, recorded against open recovery episodes before anything the
        transition itself opens (so a cycle never counts the transition that started it)."""
        from .episodes import observe

        seen = {f"state:{to_state}", *(markers or [])}
        if to_state not in NOT_PROGRESS and task["state"] != to_state:
            seen.add(f"left:{task['state']}")
        if role and (call_ok if call_ok is not None else event not in CALL_FAILURE_EVENTS):
            seen.add(f"call_ok:{role}")
        observe(conn, task["task_id"], seen)

    def _pause_clock(self, conn: Any, task: dict[str, Any]) -> None:
        """Waiting for the user must not consume the build's time budget: a question asked at 18:00 and answered
        the next morning used to kill the task with "budget exhausted"."""
        import time
        from datetime import datetime

        from . import budget
        from .coordinator import enabled

        waited = max(0.0, time.time() - datetime.fromisoformat(task["updated_at"]).timestamp())
        if waited <= 1:
            return
        why = task["blocked_reason"] or ("building in the chat" if session_turn(task) else "parked for an operator")
        note = f"clock paused for {int(waited)}s spent {task['state']} ({why})"
        try:
            coordinated = enabled(self.policy(task))
        except BuildctlError:
            coordinated = False  # an unreadable policy snapshot keeps the legacy accounting
        if coordinated:
            budget.record_time(conn, task["task_id"], "user_wait", waited, note)
        else:
            budget.grant(conn, task["task_id"], 0, waited, note)

    def block(self, task: dict[str, Any], reason: str, detail: str, *, resume_state: str | None = None,
              consume_call: str | None = None, before: Callable[[Any], None] | None = None,
              decision: tuple[str, dict[str, Any]] | None = None, ctx: dict[str, Any] | None = None,
              failure: dict[str, Any] | None = None, hard: bool = False) -> bool:
        """Stop a task, unless its policy's recovery coordinator owns the fault. `failure` carries the structured
        facts behind `detail` (which check, which role, which profile) so the fault is routed on facts, not prose.
        `hard` bypasses recovery: only for a fault inside recovery itself, which must stay visible."""
        if reason not in BLOCKED_REASONS:
            raise ValueError(f"unknown blocked reason {reason}")
        # A question only the user may answer goes to the user, never to a recovery director: t-20261002-0c619695's
        # amendment carrying the user's own decision was routed to Astra as director, who may not approve a change to
        # a user requirement, and the build was forced back onto the contract the user had just overruled.
        if decision is not None and decision[0] in USER_ONLY_DECISIONS:
            hard = True
        if not hard:
            from .coordinator import enabled, handle
            from .failures import classify_block

            try:
                policy = self.policy(task)
            except Exception:  # a task whose policy cannot be read must stop, not be recovered
                policy = None
            if policy is not None and enabled(policy):
                typed = classify_block(task, reason, detail, failure, decision)
                return handle(self, task, typed, resume_state=resume_state, consume_call=consume_call,
                              before=before, ctx=ctx)
            # Only a structural question or an exhausted repair may stop a build; everything else is recovered here.
            from .stop_gate import recover

            recovered = recover(self, task, reason, detail, resume_state=resume_state, consume_call=consume_call,
                                before=before, decision=decision, ctx=ctx)
            if recovered is not None:
                return recovered
        decision_id = new_id("dec") if decision else None

        def _before(conn: Any) -> None:
            if before is not None:
                before(conn)
            if decision is not None:
                from .decisions import create_decision
                create_decision(conn, self.paths(task["task_id"]), task["task_id"], decision_id, *decision)

        return self.transition(task, "BLOCKED", "task_blocked", {"reason": reason, "detail": detail[:4000],
                                                                 "decision_id": decision_id},
                               consume_call=consume_call, before=_before, ctx=ctx, blocked_reason=reason,
                               blocked_detail=detail[:8000], resume_state=resume_state or task["state"],
                               pending_decision_id=decision_id)

    # ----- findings --------------------------------------------------------------------------------
    @staticmethod
    def upsert_findings(conn: Any, task_id: str, findings: list[dict[str, Any]], source: str,
                        candidate: str | None) -> None:
        now = utc_now()
        for finding in findings:
            existing = conn.execute("SELECT 1 FROM findings WHERE task_id=? AND finding_id=?",
                                    (task_id, finding["id"])).fetchone()
            if existing:
                conn.execute("UPDATE findings SET source=?, severity=?, kind=?, body_json=?, status='open', "
                             "last_candidate=?, updated_at=? WHERE task_id=? AND finding_id=?",
                             (source, finding["severity"], finding["kind"], json.dumps(finding), candidate, now,
                              task_id, finding["id"]))
            else:
                conn.execute("INSERT INTO findings(task_id, finding_id, source, severity, kind, body_json, status, "
                             "first_candidate, last_candidate, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                             (task_id, finding["id"], source, finding["severity"], finding["kind"],
                              json.dumps(finding), "open", candidate, candidate, now))

    @staticmethod
    def resolve_findings(conn: Any, task_id: str, ids: list[str], candidate: str | None) -> None:
        """Resolve open findings. One resolved on a later candidate than it was raised on was fixed by a repair: that
        is when a lesson draft is captured, in this same transaction (lesson_drafts.py)."""
        from .lesson_drafts import capture_resolution

        for finding_id in ids:
            row = conn.execute("SELECT * FROM findings WHERE task_id=? AND finding_id=? AND status='open'",
                               (task_id, finding_id)).fetchone()
            cursor = conn.execute("UPDATE findings SET status='resolved', last_candidate=?, updated_at=? "
                                  "WHERE task_id=? AND finding_id=? AND status='open'",
                                  (candidate, utc_now(), task_id, finding_id))
            if cursor.rowcount == 1 and row is not None:
                capture_resolution(conn, task_id, row, candidate)

    def open_findings(self, task_id: str, blocking_only: bool = False) -> list[dict[str, Any]]:
        sql = "SELECT * FROM findings WHERE task_id=? AND status='open'"
        if blocking_only:
            sql += " AND severity='blocking'"
        rows = self.store.query(sql + " ORDER BY finding_id", (task_id,))
        for row in rows:
            row["body"] = json.loads(row["body_json"])
        return rows

    def finding_ids(self, task_id: str) -> set[str]:
        return {r["finding_id"] for r in self.store.query("SELECT finding_id FROM findings WHERE task_id=?",
                                                          (task_id,))}

    # ----- dispatch ----------------------------------------------------------------------------------
    def advance(self, task_id: str, cancel_event: threading.Event) -> None:
        from .recovery import reconcile
        from .stages import HANDLERS

        task = self.task(task_id)
        if not self.runnable(task):
            return
        try:
            reconcile(self, task)
            task = self.task(task_id)
            if self.runnable(task) and not self._preflight_failed(task):
                HANDLERS[task["state"]](self, task, cancel_event)
        except Exception as exc:  # recorded loudly, never swallowed into progress
            self._fault(task_id, exc)

    def _preflight_failed(self, task: dict[str, Any]) -> bool:
        """A heavy stage on a host with no disk or no writable temp directory fails in ways no code repair fixes."""
        from . import resources

        if task["state"] not in resources.HEAVY_STATES:
            return False
        reading = resources.read(self.config.state_root, self.config)
        if not reading.critical:
            return False
        self.block(task, "infrastructure_failure", "resource preflight failed before " + task["state"] + ": "
                   + "; ".join(reading.critical), failure={"kind": "resource_pressure", "reading": reading.as_dict()})
        return True

    @staticmethod
    def runnable(task: dict[str, Any]) -> bool:
        from .util import now_ts

        if session_turn(task):
            return False  # the chat builds; `buildctl check` moves the task on
        if task["state"] in ACTIVE_STATES:
            return True
        return task["state"] == "WAITING_DEPENDENCY" and task.get("wake_ts") is not None and task["wake_ts"] <= now_ts()

    def _fault(self, task_id: str, exc: Exception) -> None:
        task = self.task(task_id)
        # A fault inside recovery itself is not routed back into recovery: that could loop without spending anything.
        hard = task["state"] in {"RECOVERING", "WAITING_DEPENDENCY"}
        if isinstance(exc, IntegrityError):
            self.block(task, "infrastructure_failure", f"integrity violation: {exc}", hard=hard,
                       failure={"kind": "integrity", "error_type": type(exc).__name__})
            return
        if isinstance(exc, BuildctlError):
            self.block(task, "infrastructure_failure", str(exc), hard=hard,
                       failure={"kind": "controller_error", "error_type": type(exc).__name__})
            return
        trace = traceback.format_exc()
        path = self.paths(task_id).errors / f"{new_id('err')}.txt"
        atomic_write_text(path, trace)
        print(trace, file=sys.stderr)
        self.block(task, "infrastructure_failure",
                   f"unexpected controller error {type(exc).__name__}: {exc}; traceback at {path}", hard=hard,
                   failure={"kind": "controller_error", "error_type": type(exc).__name__, "traceback": str(path)})

    def write_report(self, task_id: str, raise_errors: bool = False) -> None:
        """Render the report. After a committed transition a rendering failure is recorded and printed,
        not allowed to kill a worker serving other tasks; `buildctl report` passes raise_errors=True."""
        from .report import render_report
        try:
            atomic_write_text(self.paths(task_id).report, render_report(self, task_id))
        except Exception as exc:
            with self.store.tx() as conn:
                add_event(conn, task_id, "report_failed", {"error": f"{type(exc).__name__}: {exc}"})
            print(f"buildctl: report for {task_id} failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            if raise_errors:
                raise
