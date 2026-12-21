"""DIAGNOSE before PATCH inside BUILDING, for both builders.

A repair with open actionable findings has two persisted subphases. In `diagnose` no writable builder runs: a worker
makes one restricted diagnostic call (the configured builder model, a fresh session, the diagnostic permission
profile, source exported read-only, cwd a scratch directory) and a session build runs `buildctl diagnosis submit`.
The controller evaluates the proposal (diagnosis_gate.py) and, only when every finding is authorized, issues the
receipts and moves to `patch` in the same transaction. A rejected proposal is a bounded format correction (the
existing format-retry allowance, then the existing invalid-output stop/recovery path), never an open-ended loop.
Initial builds, which have no findings, never enter this module.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from . import diagnosis as dx
from . import diagnosis_gate as gate
from . import diagnosis_ledger as ledger
from .calls import DIAGNOSE, Prepared, run_agent
from .controller import DELETE
from .prompts import render
from .store import add_event
from .util import BuildctlError, sha256_json
from .workspace import head, restore_worktree, save_partial_diff, worktree_revision

# `buildctl diagnosis submit` exit codes.
AUTHORIZED, INVALID_INPUT, DENIED = 0, 2, 3


class DiagnosisRequired(BuildctlError):
    """A repair was delivered without a valid pre-edit diagnosis for every finding."""


def required(ctrl: Any, task: dict[str, Any]) -> bool:
    problems, _ = gate.delivery_problems(ctrl, task)
    return bool(problems)


def section(ctrl: Any, task: dict[str, Any], *, session: bool, base: gate.Baseline | None = None) -> str | None:
    """The DIAGNOSIS part of a builder packet: what each finding requires and what is already authorized."""
    if not gate.enforced(ctrl.policy(task)) or not gate.actionable(ctrl, task):
        return None
    base = base or gate.baseline(ctrl, task)
    conn = ctrl.store.conn()
    lines = [f"DIAGNOSIS (pre-fix revision {base.revision}; evidence root {base.evidence_root}; contract "
             f"{base.contract_hash}):"]
    for s in base.subjects:
        row = ledger.active_receipt(conn, task["task_id"], s.id)
        problem = ledger.receipt_problem(conn, row, task_id=task["task_id"], revision=base.revision,
                                         contract_hash=base.contract_hash, level_needed=s.min_level)
        status = "NOT AUTHORIZED: " + problem if problem else (
            f"AUTHORIZED ({json.loads(row['receipt_json'])['decision'].upper()}, receipt {row['receipt_id']})")
        lines.append(json.dumps({"finding": s.id, "family": s.family, "minimum_level": s.min_level,
                                 "falsified_causes": sorted(s.excluded), "status": status,
                                 "evidence": [{"path": p, "sha256": h} for p, h in sorted(s.evidence.items())]}))
        if row is not None and not problem:
            record = json.loads(Path(row["record_path"]).read_text(encoding="utf-8"))
            decision = json.loads(row["receipt_json"])["decision"]
            summary = (record.get("diagnosis") or {}).get("summary") or record.get("intervention_reason")
            label = "EXPLORATORY experiment (not a confirmed cause)" if decision == "exploratory" else "diagnosed"
            lines.append(f"  {s.id} {label}: {summary}")
    if session:
        lines.append(f"Before editing any file: write a diagnosis proposal (schema: `buildctl diagnosis schema "
                     f"--proposal`) and run `buildctl diagnosis submit {task['task_id']} --file <proposal.json>` on "
                     "the clean worktree. Edits made before its receipt never become a candidate.")
        from .prompts import DIAGNOSIS_FIELDS

        lines.append(DIAGNOSIS_FIELDS.strip())
    return "\n".join(lines)


def _history(ctrl: Any, task: dict[str, Any], base: gate.Baseline) -> str:
    conn = ctrl.store.conn()
    families = sorted({s.family for s in base.subjects})
    return json.dumps({fam: ledger.history(conn, task["task_id"], fam, limit=40) for fam in families}, indent=1)


def diagnose(ctrl: Any, task: dict[str, Any], policy: Any, cancel_event: threading.Event) -> None:
    """The worker's diagnose subphase: one restricted diagnostic call, evaluated by the controller."""
    from .stages.common import check_call, format_retry

    worktree = Path(task["worktree_path"])
    base = gate.baseline(ctrl, task, mode="snapshot")
    export = gate.export_for(ctrl, task, base.revision)
    data = [f"FINDINGS TO DIAGNOSE:\n" + json.dumps([{"id": s.id, "finding": s.body} for s in base.subjects],
                                                   indent=1),
            section(ctrl, task, session=False, base=base) or "",
            "FAMILY LEDGER (earlier observations, tests, computed statuses, interventions):\n"
            + _history(ctrl, task, base)]
    if task["ctx"].get("format_errors"):
        data.append("YOUR PREVIOUS DIAGNOSIS WAS REJECTED BY THE CONTROLLER:\n" + "\n".join(task["ctx"]["format_errors"]))

    def prepare(attempt_dir: Path) -> Prepared:
        out = attempt_dir / "diagnosis_out"
        out.mkdir()
        values = {"task_id": task["task_id"], "revision": base.revision, "export_dir": str(export),
                  "evidence_root": str(base.evidence_root), "output_dir": str(out)}
        context = {"task_id": task["task_id"], "diagnosis_revision": base.revision,
                   "evidence_root": str(base.evidence_root), "export_dir": str(export),
                   "subjects": [{"id": s.id, "minimum_level": s.min_level, "family": s.family,
                              "falsified_causes": sorted(s.excluded),
                                 "evidence": [{"path": p, "sha256": h} for p, h in sorted(s.evidence.items())]}
                                for s in base.subjects]}
        return Prepared(render("diagnosis", values, "\n\n".join(d for d in data if d)), out,
                        readable=[export, base.evidence_root], writable=[out], context=context)

    outcome = run_agent(ctrl, task, policy, role="builder", purpose=DIAGNOSE, profile="diagnostic", prepare=prepare,
                        cancel_event=cancel_event, resume_session=None, pre_snapshot=base.head)
    touched = head(worktree) != base.head or worktree_revision(worktree)[0] != base.revision
    if touched and outcome.attempt_dir is not None:  # save what it did, then restore the exact baseline
        save_partial_diff(worktree, outcome.attempt_dir / "partial.patch")
        restore_worktree(worktree, base.head, base.revision)
        with ctrl.store.tx() as conn:
            add_event(conn, task["task_id"], "worktree_reconciled", {
                "call_id": outcome.call_id, "reset_to": base.revision,
                "partial_patch": str(outcome.attempt_dir / "partial.patch")})
    result = check_call(ctrl, task, outcome)
    if result is None:
        return
    call_id = outcome.call_id
    errors = []
    if touched:
        errors.append("the diagnostic call changed the task source (saved to partial.patch and reset). Diagnosis "
                      "and intervention are separate: a diagnosis never edits source")
    if result.parse_error:
        errors.append(result.parse_error)
    evaluated = gate.Outcome({}, errors) if errors else gate.evaluate_proposal(
        ctrl, task, base, result.parsed, attempt_key=call_id, cancel_event=cancel_event)
    gate.persist_evidence(ctrl, task, base, evaluated, call_id)
    summary = _summary(evaluated)
    if not evaluated.allowed:
        def rejected(conn: Any) -> None:
            add_event(conn, task["task_id"], "diagnosis_rejected", {"call_id": call_id, **summary},
                      key=f"diagnosis_rejected:{call_id}")
        format_retry(ctrl, task, call_id, evaluated.reasons()[:50], before=rejected)
        return
    _authorize(ctrl, task, base, evaluated, attempt_key=call_id, source="worker", consume_call=call_id)


def _summary(evaluated: gate.Outcome) -> dict[str, Any]:
    return {"allowed": evaluated.allowed, "errors": evaluated.errors[:20],
            "subjects": {sid: {"kind": ev.kind, "decision": ev.decision, "patch_allowed": ev.patch_allowed,
                               "reason_codes": ev.reason_codes, "computed_statuses": ev.statuses}
                         for sid, (_, ev) in sorted(evaluated.evaluations.items())}}


def _authorize(ctrl: Any, task: dict[str, Any], base: gate.Baseline, evaluated: gate.Outcome, *, attempt_key: str,
               source: str, consume_call: str | None) -> list[dict[str, Any]]:
    receipts: list[dict[str, Any]] = []

    def before(conn: Any) -> None:
        receipts.extend(gate.persist(conn, ctrl, task, base, evaluated, attempt_key=attempt_key, source=source))
        add_event(conn, task["task_id"], "diagnosis_receipts",
                  {"receipts": [{k: r[k] for k in ("receipt_id", "subject_id", "decision", "level", "ledger_version")}
                                for r in receipts]})

    ok = ctrl.transition(task, "BUILDING", "diagnosis_authorized",
                         {"source": source, "revision": base.revision, **_summary(evaluated)},
                         consume_call=consume_call, before=before, format_retries_used=0,
                         ctx={"diagnosis": {"phase": "patch", "revision": base.revision, "head": base.head},
                              "format_errors": DELETE, "correction_of": DELETE})
    if not ok:
        raise BuildctlError(f"{task['task_id']} changed while the diagnosis was authorized; submit again")
    return receipts


def submit(ctrl: Any, task_id: str, proposal_path: str) -> tuple[int, dict[str, Any]]:
    """A session build's pre-edit diagnosis. Same evaluation and receipts as a worker's; the chat's worktree is
    never modified here."""
    from .session import require_turn

    task = require_turn(ctrl, task_id)
    proposal, error = dx.load_json_file(Path(proposal_path).expanduser())
    payload: dict[str, Any] = {"schema_version": dx.RECORD_VERSION, "validation_scope": "authorization",
                               "task_id": task_id, "patch_allowed": False}
    if error:
        return INVALID_INPUT, {**payload, "errors": [error], "reason_codes": ["unreadable_input"]}
    if not gate.actionable(ctrl, task):
        return INVALID_INPUT, {**payload, "errors": ["this build has no open findings to diagnose"],
                               "reason_codes": ["nothing_to_diagnose"]}
    base = gate.baseline(ctrl, task, mode="clean")
    attempt_key = "session-" + sha256_json([task_id, base.revision, proposal])[7:27]
    evaluated = gate.evaluate_proposal(ctrl, task, base, proposal, attempt_key=attempt_key, cancel_event=None)
    gate.persist_evidence(ctrl, task, base, evaluated, attempt_key)
    summary = _summary(evaluated)
    payload.update(revision=base.revision, errors=evaluated.reasons(), subjects=summary["subjects"])
    if not evaluated.allowed:
        codes = sorted({c for s in summary["subjects"].values() for c in s["reason_codes"]}
                       | ({"coverage_or_baseline"} if evaluated.errors else set()))
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "diagnosis_rejected", {"source": "session", **summary},
                      key=f"diagnosis_rejected:{attempt_key}")
        return DENIED, {**payload, "reason_codes": codes}
    receipts = _authorize(ctrl, task, base, evaluated, attempt_key=attempt_key, source="session", consume_call=None)
    return AUTHORIZED, {**payload, "patch_allowed": True, "reason_codes": [],
                        "receipts": [r["receipt_id"] for r in receipts]}


def undiagnosed_message(task: dict[str, Any], problems: list[str]) -> list[str]:
    worktree = task.get("worktree_path")
    return [f"repair not diagnosed before editing: {p}" for p in problems] + [
        f"Your edits in {worktree} are untouched. A diagnosis must precede the edits it authorizes: set them aside "
        f"(for example `git -C {worktree} stash push -u -m pre-diagnosis`), run `buildctl diagnosis submit "
        f"{task['task_id']} --file <proposal.json>` on the clean worktree, then reapply them and run check again."]
