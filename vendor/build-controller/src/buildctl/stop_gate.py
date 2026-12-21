"""What may stop a build, and what the controller fixes by itself.

The user's rule (2026-09-15): only two things stop a build. A structural question they must answer, or a repair that
was tried and failed again. Everything else — a lockfile the install cannot satisfy, an oracle that will not parse, a
provider hiccup, malformed agent output, an exhausted allowance — is the controller's problem: it retries the stage
once, then hands the fault to the builder as an ordinary repair, which is already bounded and ends in `repair_limit`.

Nothing here is silent. Every recovery is an event on the task and shows in `buildctl inbox`.
"""

from __future__ import annotations

from typing import Any

from .store import add_event

# Faults the controller may work through. `missing_user_decision` and `repair_limit` are deliberately absent.
SELF_HEALING = {"infrastructure_failure", "unavailable_provider", "invalid_agent_output", "permission_denied"}
RETRYABLE_STATES = {"PLANNING", "CONTRACT_READY", "BUILDING", "VERIFYING", "REVIEWING", "ASTRA_REVIEWING"}
# Opt-in, like every other optional policy key: without `auto_recovery`, a build stops exactly as it used to.
# These fill in the parts an operator's `auto_recovery` block leaves out.
DEFAULTS = {"retries_per_reason": 1, "builder_repairs": 1, "only_structural_questions": True,
            "budget_auto_grants": {"times": 2, "calls": 6, "seconds": 7200}}

AUTHORIZED = ("[authorized] The user has delegated this decision: you are authorized to choose and proceed. Do not "
              "ask again about environment, tooling, harness or other work the controller can route. Ask only when "
              "the user's own requirements would change.")


def limits(policy: Any) -> dict[str, Any]:
    return {**DEFAULTS, **(policy.data.get("auto_recovery") or {})}


def _finding(reason: str, detail: str) -> dict[str, Any]:
    return {"id": f"INFRA-{reason}", "severity": "blocking", "kind": "infrastructure", "source_locations": [],
            "evidence_refs": [], "corrective_action": detail[:1500]}


def recover(ctrl: Any, task: dict[str, Any], reason: str, detail: str, *, resume_state: str | None,
            consume_call: str | None, before: Any, decision: tuple[str, dict[str, Any]] | None,
            ctx: dict[str, Any] | None) -> bool | None:
    """Return the outcome of a recovery transition, or None to let the task stop."""
    try:
        policy = ctrl.policy(task)
    except Exception:  # a task whose policy cannot be read must stop, not be retried
        return None
    if not policy.data.get("auto_recovery"):
        return None  # opt-in: without the policy key a build stops exactly as it did before
    rules = limits(policy)
    base = dict(ctx or {})
    counts = dict(task["ctx"].get("recovery") or {})
    used = int(counts.get(reason, 0))
    counts[reason] = used + 1
    note = {"reason": reason, "attempt": used + 1, "detail": detail[:600]}

    def record(action: str) -> Any:
        def _before(conn: Any) -> None:
            if before is not None:
                before(conn)
            add_event(conn, task["task_id"], "auto_recovery", {**note, "action": action})
        return _before

    if reason == "missing_user_decision":
        if not (decision and decision[0] == "astra_question" and rules["only_structural_questions"]):
            return None  # a planning question or an amendment to the user's own requirements: they decide
        answers = [*task["ctx"].get("user_answers", []), f"[authorize] {AUTHORIZED}"]
        return ctrl.transition(task, "ASTRA_REVIEWING", "question_authorized", note, consume_call=consume_call,
                               before=record("authorized"), blocked_reason=None, blocked_detail=None,
                               resume_state=None, pending_decision_id=None,
                               ctx={**base, "recovery": counts, "review_purpose": "user_answer",
                                    "user_answers": answers})

    if reason == "budget_exhausted":
        grants = rules["budget_auto_grants"]
        if used >= int(grants.get("times", 0)):
            return None  # spending more is the user's call
        from . import budget

        def _grant(conn: Any) -> None:
            record("budget_extended")(conn)
            budget.grant(conn, task["task_id"], int(grants.get("calls", 0)), float(grants.get("seconds", 0)),
                         f"automatic extension {used + 1} of {grants.get('times')} (policy auto_recovery)")

        target = resume_state or task["state"]
        if target not in RETRYABLE_STATES:
            return None
        return ctrl.transition(task, target, "budget_extended", note, consume_call=consume_call, before=_grant,
                               ctx={**base, "recovery": counts})

    if reason not in SELF_HEALING:
        return None

    target = resume_state or task["state"]
    if used < int(rules["retries_per_reason"]) and target in RETRYABLE_STATES:
        return ctrl.transition(task, target, "auto_retry", note, consume_call=consume_call,
                               before=record("retried"), ctx={**base, "recovery": counts, "format_errors": None})

    if used < int(rules["retries_per_reason"]) + int(rules["builder_repairs"]) and task["candidate_commit"]:
        # The builder can fix a lockfile, an oracle or a broken check; the repair ladder is already bounded and
        # ends in repair_limit, which is the second thing allowed to stop a build.
        from .stages.repairs import after_failure
        from .util import sha256_json

        return after_failure(ctrl, task, policy, source="verification", findings=[_finding(reason, detail)],
                             fingerprint=sha256_json({"infrastructure": reason, "detail": detail[:600]}),
                             consume_call=consume_call, before=record("sent_to_builder"),
                             ctx_updates={**base, "recovery": counts})
    return None
