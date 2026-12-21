"""Helpers shared by stage handlers."""

from __future__ import annotations

from typing import Any, Callable

from ..adapters import AgentResult
from ..calls import CallOutcome
from ..store import add_event

ERROR_BLOCK = {"permission_denied": "permission_denied", "unavailable_provider": "unavailable_provider"}
REVIEW_STAGES = {"REVIEWING", "ASTRA_REVIEWING"}
ROLE_OF_STAGE = {"REVIEWING": "routine reviewer", "ASTRA_REVIEWING": "Astra reviewer"}
# A network check not started because the builder raised a design question (verifying._prerequisite_result).
DEFERRED_FOR_DESIGN_QUESTION = "deferred_for_design_question"
UNAVAILABLE_CLASSES = {"environment_unavailable", "network_unavailable", "manual_evidence_not_available",
                       DEFERRED_FOR_DESIGN_QUESTION}


def check_call(ctrl: Any, task: dict[str, Any], outcome: CallOutcome) -> AgentResult | None:
    """Return a result whose output needs validation, or None after handling budget/provider/cancel outcomes."""
    if outcome.scheduled_until is not None:
        # Capacity waits are durable dependency waits.  Do not spend a budget
        # entry or turn them into a user-facing failure; the worker will wake
        # the task once the bounded lease/cooldown expires.
        ctrl.transition(task, "WAITING_DEPENDENCY", "provider_capacity_wait",
                        {"role": outcome.role, "wake_ts": outcome.scheduled_until,
                         "reason": "shared provider capacity"},
                        call_ok=False, wake_ts=outcome.scheduled_until,
                        ctx={"waiting": {"reason": "provider_capacity", "component": "provider",
                                          "resume_state": task["state"], "probes": 0}})
        return None
    if outcome.budget_block is not None:
        ctrl.block(task, "budget_exhausted", outcome.budget_block,
                   failure={"budget_kind": outcome.budget_kind, "role": outcome.role})
        return None
    result = outcome.result
    assert result is not None
    if result.status == "cancelled":
        with ctrl.store.tx() as conn:
            add_event(conn, task["task_id"], "late_completion_ignored", {"call_id": outcome.call_id},
                      key=f"late:{outcome.call_id}")
        return None
    if result.status in {"error", "timeout"} and result.error_kind != "malformed_output":
        reason = ERROR_BLOCK.get(result.error_kind or "", "infrastructure_failure")
        ctrl.block(task, reason, f"call {outcome.call_id} ({result.error_kind}): {result.error_detail[:2000]}",
                   consume_call=outcome.call_id,
                   failure={"kind": "timeout" if result.status == "timeout" else "provider_error",
                            "role": outcome.role, "call_id": outcome.call_id, "error_kind": result.error_kind})
        return None
    return result


def format_retry(ctrl: Any, task: dict[str, Any], call_id: str, errors: list[str],
                 before: Callable[[Any], None] | None = None, prior: Any = None) -> bool:
    """Bounded handling of structurally invalid output; never an implicit accept, never unlimited re-rolls. With
    `prior` (the rejected result artifact) the same role corrects its own output instead of starting over."""
    from ..controller import DELETE

    if task["format_retries_used"] < ctrl.config.limits["format_retries"]:
        return ctrl.transition(task, task["state"], "invalid_agent_output_retry",
                               {"call_id": call_id, "errors": errors[:30]}, consume_call=call_id, before=before,
                               ctx={"format_errors": errors[:50], "correction_of": str(prior) if prior else DELETE},
                               format_retries_used=task["format_retries_used"] + 1)
    if task["state"] in REVIEW_STAGES and _coordinated(ctrl, task):
        # A review rejected again after its one correction is a protocol fault between reviewer and controller. It
        # stops here, visibly, with the reasons: recovery cannot repair it. Terra has no runbook that corrects a
        # reviewer's output and Astra's cycles could only order the same review again (2026-09-26..10-02: 22 of 56
        # director calls and 5 of 7 escalations to the user began as a rejected review, after up to three cycles).
        role = ROLE_OF_STAGE[task["state"]]
        # Say what happened to this request, from the counter. The sentence used to be fixed text: on
        # t-20261013-7fcd39c6 a resumed review was refused on its first answer and reported as "corrected once and
        # rejected again" (call-119e2bea37a3), because resume had left the counter spent (decisions.resume).
        corrected = task["format_retries_used"]
        history = ("rejected, corrected once and rejected again" if corrected == 1 else
                   f"rejected, corrected {corrected} times and rejected again" if corrected else
                   "rejected, and this controller is configured to ask for no correction")
        return ctrl.block(
            task, "invalid_agent_output",
            f"review protocol error: the {role}'s output for this request was {history} (call {call_id}). This is "
            f"not a product defect and no recovery cycle was spent on it. Rejected for: " + "; ".join(errors[:20])
            + f". The request and every answer are in the task's attempts directory. `buildctl resume "
            f"{task['task_id']}` asks for the review again as a new request, with a correction of its own. If that "
            f"is refused for these same reasons, the request and the validator disagree: a fault in the controller, "
            f"which another resume will not clear.",
            consume_call=call_id, before=before, hard=True, ctx={"correction_of": DELETE, "format_errors": DELETE})
    return ctrl.block(task, "invalid_agent_output", f"call {call_id}: " + "; ".join(errors[:20]),
                      consume_call=call_id, before=before, failure={"errors": errors[:50], "call_id": call_id})


def _coordinated(ctrl: Any, task: dict[str, Any]) -> bool:
    from ..coordinator import enabled

    return enabled(ctrl.policy(task))


def verification_finding(result: dict[str, Any]) -> dict[str, Any]:
    vid = result["verification_id"]
    test_gap = result["failure_class"] in {"expected_tests_not_collected", "unallowed_skip",
                                           "no_expected_tests_executed"}
    return {
        "id": f"VF-{vid}", "severity": "blocking", "kind": "test_gap" if test_gap else "implementation",
        "source_locations": (result["failed_test_ids"] or [vid])[:20], "evidence_refs": [f"verification:{vid}"],
        "corrective_action": f"{vid} {result['status']} ({result['failure_class']}): {result['detail'][:1500]}",
    }
