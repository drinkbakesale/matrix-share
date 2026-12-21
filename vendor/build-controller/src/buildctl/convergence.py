"""One repair ceiling for the whole build (docs/ARCHITECTURE_FIXES_2026-11-05.md, phase 3; user decision 2026-11-05).

A repair round is any pass that sends findings back to the builder after a review: an ordinary review repair, a fix in
place, Astra's diagnostic repair, or a product recovery cycle. They used to have separate allowances, and moving from
one mechanism to the next reset the count, so a build never reached a finish line (t-20261028-73278072: 110 calls,
review rounds up to A13-A17). Now they share one count. At the ceiling the build stops once and asks the user:
accept it as it is, allow one more round, or stop. Builder fixes of its own failing checks inside a round, and
environment retries, are not rounds.

When policy `repair_ceiling_triage.enabled` is true, a read-only AI call runs before the user question. It may:
- accept: finish the build as-is (open findings are minor/cosmetic)
- grant: automatically add one more repair round and continue
- escalate: ask the user (the existing completion_stop question)

The count is derived from recorded events and cycles only, so a replayed call computes the same number (L-003)."""

from __future__ import annotations

import json
import threading
from typing import Any

DEFAULT_MAX_REPAIR_ROUNDS = 2
COMPLETION_OPTIONS = ["accept", "repair", "stop"]


def diagnostic_distinction_required(ctrl: Any, task_id: str) -> bool:
    """Whether an additional repair must carry a new tested hypothesis.

    The diagnosis ledger owns the threshold; this view only exposes it to the
    ceiling scheduler so it cannot silently repeat the same repair approach.
    """
    from .diagnosis_ledger import family, family_for, min_level

    for finding in ctrl.open_findings(task_id, blocking_only=True):
        key = family_for(finding["finding_id"], finding["body"])
        row = family(ctrl.store.conn(), task_id, key)
        if int(row.get("interventions", 0)) >= 2 or min_level(ctrl.store.conn(), task_id, key) >= 2:
            return True
    return False


def max_rounds(task: dict[str, Any], policy: Any) -> int:
    block = (policy.data.get("convergence") or {}) if policy is not None else {}
    extra = int((task.get("ctx") or {}).get("convergence_extra_rounds", 0))
    return int(block.get("max_repair_rounds", DEFAULT_MAX_REPAIR_ROUNDS)) + extra


def rounds_used(ctrl: Any, task_id: str) -> int:
    rounds = 0
    for row in ctrl.store.query("SELECT type, payload_json FROM events WHERE task_id=? AND type IN "
                                "('repair_requested', 'fix_in_place_requested', 'diagnostic_repair', 'user_answered')",
                                (task_id,)):
        payload = json.loads(row["payload_json"])
        if row["type"] == "user_answered":
            rounds += 1 if payload.get("completion_round") else 0  # the extra round the user allowed
        elif row["type"] != "repair_requested" or (payload.get("source") == "review"
                                                   and "recovery_cycle" not in payload):
            rounds += 1
    cycles = ctrl.store.one("SELECT COUNT(*) AS n FROM recovery_cycles c JOIN recovery_episodes e ON "
                            "e.episode_id=c.episode_id WHERE e.task_id=? AND e.kind='product_defect'", (task_id,))
    return rounds + int(cycles["n"])


def at_ceiling(ctrl: Any, task: dict[str, Any], policy: Any) -> bool:
    return rounds_used(ctrl, task["task_id"]) >= max_rounds(task, policy)


def completion_stop(ctrl: Any, task: dict[str, Any], policy: Any, *, why: str, consume_call: str | None = None,
                    before: Any = None, ctx: dict[str, Any] | None = None) -> bool:
    """The one question at the ceiling. Accept is always honoured (decisions.accept_by_user), so it is always offered
    (L-006); the decision is the user's alone and never goes to a recovery director (L-007)."""
    used, limit = rounds_used(ctrl, task["task_id"]), max_rounds(task, policy)
    findings = [{"id": f["finding_id"], "kind": f["kind"],
                 "summary": str(f["body"].get("corrective_action") or f["body"].get("summary") or "")[:300]}
                for f in ctrl.open_findings(task["task_id"], blocking_only=True)]
    question = {"options": list(COMPLETION_OPTIONS), "rounds_used": used, "max_repair_rounds": limit, "why": why,
                "open_findings": findings,
                "explain": {"accept": "finish the build as it is; the open findings are kept in the report",
                            "repair": "allow one more repair round, then this question comes back if it is still open",
                            "stop": "cancel the build"}}
    return ctrl.block(task, "missing_user_decision",
                      f"{used} repair round(s) used of {limit}: {why}. Accept it as it is, allow one more repair "
                      "round, or stop.", resume_state="BUILDING", consume_call=consume_call, before=before,
                      decision=("completion", question), ctx=ctx, hard=True)


def _ceiling_triage_enabled(policy: Any) -> bool:
    # Default on; opt out with repair_ceiling_triage: {enabled: false}
    block = (policy.data.get("repair_ceiling_triage") or {}) if policy is not None else {}
    return bool(block.get("enabled", True))


def ceiling_triage_or_stop(ctrl: Any, task: dict[str, Any], policy: Any, *, why: str,
                           consume_call: str | None = None, before: Any = None,
                           ctx: dict[str, Any] | None = None) -> bool:
    """AI triage before the repair-ceiling user question. Runs a read-only call that decides:
    - accept: finish the build as-is (findings are minor)
    - grant: add one more repair round automatically
    - escalate: fall through to completion_stop (ask the user)
    Opt out with policy repair_ceiling_triage: {enabled: false}."""
    if not _ceiling_triage_enabled(policy):
        return completion_stop(ctrl, task, policy, why=why, consume_call=consume_call, before=before, ctx=ctx)

    from pathlib import Path

    from .calls import REPAIR_CEILING_TRIAGE, run_agent, Prepared
    from .prompts import render
    from .schemas import validation_errors
    from .store import add_event

    task_id = task["task_id"]
    used, limit = rounds_used(ctrl, task["task_id"]), max_rounds(task, policy)
    findings = ctrl.open_findings(task_id, blocking_only=True)
    distinction_required = diagnostic_distinction_required(ctrl, task_id)

    cancel_event = threading.Event()

    def prepare(attempt_dir: Path) -> Prepared:
        out = attempt_dir / "ceiling_triage_out"
        out.mkdir()
        data = json.dumps({
            "task_id": task_id,
            "failure_reason": why,
            "rounds_used": used,
            "max_repair_rounds": limit,
            "open_findings": [{"finding_id": f["finding_id"], "severity": f["severity"], "kind": f["kind"],
                                "summary": str(f["body"].get("corrective_action") or f["body"].get("summary") or "")[:400],
                                "source_locations": f["body"].get("source_locations") or []}
                               for f in findings],
            "diagnostic_distinction_required": distinction_required,
        }, indent=1)
        prompt = render(REPAIR_CEILING_TRIAGE, {
            "task_id": task_id,
            "rounds_used": str(used),
            "max_rounds": str(limit),
            "output_dir": str(out),
        }, data)
        return Prepared(prompt, out, readable=[], writable=[out],
                        context={"task_id": task_id})

    outcome = run_agent(ctrl, task, policy, role="builder", purpose=REPAIR_CEILING_TRIAGE,
                        profile="diagnostic", prepare=prepare, cancel_event=cancel_event)

    from .stages.common import check_call

    result = check_call(ctrl, task, outcome)
    if result is None:
        return False

    parsed = result.parsed
    errors = ([result.parse_error] if result.parse_error
              else validation_errors("repair_ceiling_triage", parsed))
    if errors:
        # Triage call rejected: fall back to asking the user, do not block on bad output.
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "ceiling_triage_rejected",
                      {"call_id": outcome.call_id, "errors": errors[:5]},
                      key=f"ceiling_triage_rejected:{outcome.call_id}")
        return completion_stop(ctrl, task, policy, why=why, consume_call=consume_call, before=before, ctx=ctx)

    decision = parsed["decision"]
    reasoning = parsed.get("reasoning", "")

    # Machine triage cannot manufacture an exception around blocking work. A
    # malformed/overly broad accept is converted to the owner decision path.
    if decision == "accept":
        candidate = task.get("candidate_commit")
        if not candidate or ctrl.open_findings(task_id, blocking_only=True):
            decision = "escalate"
            reasoning = ("triage accept rejected: candidate missing or blocking findings remain; " + reasoning)[:500]

    def _record_triage(conn: Any) -> None:
        if before is not None:
            before(conn)
        add_event(conn, task_id, "ceiling_triage_decided",
                  {"call_id": outcome.call_id, "decision": decision, "reasoning": reasoning[:300]},
                  key=f"ceiling_triage:{outcome.call_id}")

    if decision == "accept":
        from .decisions import accept_exception
        with ctrl.store.tx() as conn:
            _record_triage(conn)
        accept_exception(ctrl, task_id,
                         reason=f"repair ceiling triage: {reasoning}"[:500],
                         authority="repair_ceiling_triage")
        return True

    if decision == "grant" and distinction_required:
        reasoning = ("a new tested hypothesis is required before another repair: " + reasoning)[:500]
        decision = "escalate"

    if decision == "grant":
        from .controller import DELETE
        extra = int(task["ctx"].get("convergence_extra_rounds", 0)) + 1
        return ctrl.transition(task, "BUILDING", "ceiling_triage_granted",
                               {"call_id": outcome.call_id, "reasoning": reasoning[:300],
                                "rounds_used": used, "extra_rounds": extra},
                               consume_call=consume_call, before=_record_triage,
                               ctx={**(ctx or {}), "builder_mode": "repair",
                                    "convergence_extra_rounds": extra,
                                    "format_errors": DELETE, "correction_of": DELETE},
                               format_retries_used=0)

    # escalate
    return completion_stop(ctrl, task, policy, why=why, consume_call=consume_call, before=_record_triage, ctx=ctx)
