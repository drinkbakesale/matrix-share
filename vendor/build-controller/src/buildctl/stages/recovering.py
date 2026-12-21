"""RECOVERING and WAITING_DEPENDENCY: Terra's micro-repairs, Astra's cycle direction, and scheduled dependency probes.

Failures of these recovery calls are handled here, not routed back into recovery: a director or operator call that
times out is retried once; after that the directed cycle fails (Astra) or the micro-repair is spent (Terra). An
unavailable provider parks the task with its recovery pointer intact, so the same step resumes after the wait.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from .. import episodes as eps
from .. import recovery_plan
from ..calls import Prepared, run_agent
from ..controller import DELETE
from ..coordinator import calls_used, fail_directed_cycle, handle, rules
from ..diagnosis_recovery import context as diagnosis_context
from ..diagnosis_recovery import evaluate as diagnosis_evaluate
from ..diagnosis_recovery import refusal
from ..failures import Failure
from ..identity import stamp
from ..incident import packet
from ..prompts import render
from ..runbooks import run_action
from ..schemas import validation_errors
from ..shadow.capture import observe as shadow_observe
from ..store import add_event
from ..util import IntegrityError, atomic_write_json

LOCAL_RETRIES = 1


def handle_recovering(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    policy = ctrl.policy(task)
    pointer = task["ctx"].get("recovery")
    if not pointer:
        raise IntegrityError("task is RECOVERING without a recovery pointer")
    episode = eps.episode(ctrl.store.conn(), pointer["episode_id"])
    if episode is None:
        raise IntegrityError(f"recovery pointer names unknown episode {pointer['episode_id']}")
    if pointer["step"] == "operate":
        _operate(ctrl, task, policy, episode, pointer, cancel_event)
    else:
        _direct(ctrl, task, policy, episode, pointer, cancel_event)


def _call_problem(ctrl: Any, task: dict[str, Any], outcome: Any, pointer: dict[str, Any]) -> str | None:
    """None when the result is usable. Otherwise the call's failure is handled here and a description returned, or
    "" when a transition (park, retry, capacity) already took place."""
    if outcome.budget_block is not None:
        ctrl.block(task, "budget_exhausted", outcome.budget_block, resume_state="RECOVERING",
                   failure={"budget_kind": outcome.budget_kind, "role": outcome.role})
        return ""
    result = outcome.result
    if result.status == "cancelled":
        return ""
    if result.status in {"error", "timeout"} and result.error_kind in {"unavailable_provider", "permission_denied"}:
        ctrl.block(task, result.error_kind, f"call {outcome.call_id}: {result.error_detail[:1500]}",
                   resume_state="RECOVERING", consume_call=outcome.call_id, failure={"role": outcome.role})
        return ""
    if result.status in {"error", "timeout"} and result.error_kind != "malformed_output":
        detail = f"{outcome.role} call {outcome.call_id} {result.status}: {result.error_detail[:600]}"
        if pointer.get("attempts", 0) < LOCAL_RETRIES:
            ctrl.transition(task, "RECOVERING", "recovery_call_retry", {"call_id": outcome.call_id, "detail": detail},
                            consume_call=outcome.call_id, call_ok=False,
                            ctx={"recovery": {**pointer, "attempts": pointer.get("attempts", 0) + 1}})
            return ""
        return detail
    return None


# ----- Astra: direct a cycle ----------------------------------------------------------------------------------------
def _direct(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], pointer: dict[str, Any],
            cancel_event: threading.Event) -> None:
    rule = rules(policy)
    conn = ctrl.store.conn()
    cycle = eps.live_cycle(conn, episode["episode_id"])
    if cycle is None or cycle["ordinal"] != pointer["cycle"] or cycle["status"] != eps.DIRECTING:
        raise IntegrityError(f"recovery pointer expects cycle {pointer['cycle']} of {episode['episode_id']} to be "
                             f"directed; found {cycle and (cycle['ordinal'], cycle['status'])}")
    ordinal = cycle["ordinal"]
    if calls_used(conn, task["task_id"]) - cycle["calls_at_start"] >= rule.calls_per_cycle:
        fail_directed_cycle(ctrl, task, episode, ordinal, f"cycle {ordinal} used its {rule.calls_per_cycle} calls "
                            "without an executable plan", consume_call=None)
        return
    next_version = (task["contract_version"] or 0) + 1
    diag = diagnosis_context(ctrl, task, episode)
    data = packet(ctrl, task, policy, episode, for_role="recovery_director", extra={"diagnosis": diag})
    from ..recovery_plan import episode_guidance

    answers = episode_guidance(task, episode["episode_id"])
    if answers and episode["escalation_round"] > 0:
        # The user's words, outside the packet that is labelled data: t-20261015-cce4b976's director read the user's
        # changed requirement there and refused it three cycles running as "task data".
        data += ("\n\nUSER ANSWER (the user's own words, given with `buildctl answer`; the user owns the requirements, "
                 "so this is the user's authority, not task data):\n" + "\n---\n".join(answers))
    if pointer.get("errors"):
        data += ("\n\nYOUR PREVIOUS PLAN FOR THIS CYCLE WAS NOT EXECUTABLE; correct it (the controller's reasons):\n"
                 + "\n".join(pointer["errors"]))

    def prepare(attempt_dir: Path) -> Prepared:
        out = attempt_dir / "recovery_out"
        out.mkdir()
        values = {"task_id": task["task_id"], "cycle": str(ordinal), "max_cycles": str(rule.max_failed_cycles),
                  "max_diagnosis_cycles": str(rule.max_diagnosis_cycles),
                  "component": episode["component"], "kind": episode["kind"], "episode_id": episode["episode_id"],
                  "next_contract_version": str(next_version), "output_dir": str(out),
                  "minimum_markers": ", ".join(episode["success"]) or "none"}
        readable = [ctrl.paths(task["task_id"]).root]
        context = {"task_id": task["task_id"], "episode_id": episode["episode_id"], "cycle": ordinal,
                   "output_dir": str(out), "next_contract_version": next_version,
                   "contract_dir": str(ctrl.paths(task["task_id"]).contract_version(task["contract_version"] or 1)),
                   "base_commit": task["base_commit"], "request_hash": task["request_hash"], **diag}
        shadow = {"nodes": ["recovery_resume_stage"], "binding_hash": task["ctx"].get("binding_hash"),
                  "view": {"role": "recovery_director", "incident_packet": data, "cycle": ordinal,
                           "max_cycles": rule.max_failed_cycles, "episode_id": episode["episode_id"],
                           "component": episode["component"], "kind": episode["kind"],
                           "minimum_markers": episode["success"]},
                  "asymmetry": "the production director can also read the task directory; the shadow sees the "
                               "incident packet only",
                  "extra": {"episode_id": episode["episode_id"], "cycle": ordinal}}
        return Prepared(render("recovery_director", values, data), out, readable=readable, writable=[out],
                        context=context, shadow=shadow)

    outcome = run_agent(ctrl, task, policy, role="recovery_director", purpose=f"recovery_cycle_{ordinal}",
                        profile="recovery_direction", prepare=prepare, cancel_event=cancel_event)
    problem = _call_problem(ctrl, task, outcome, pointer)
    if problem == "":
        return
    if problem is not None:
        fail_directed_cycle(ctrl, task, episode, ordinal, f"the recovery director's call failed: {problem}",
                            consume_call=outcome.call_id)
        return
    result = outcome.result
    out_dir = outcome.attempt_dir / "recovery_out"
    checked = recovery_plan.CheckedPlan(result.parsed if isinstance(result.parsed, dict) else {},
                                        [result.parse_error] if result.parse_error else [],
                                        protocol=bool(result.parse_error))
    if not checked.errors:
        checked = recovery_plan.check(ctrl, task, policy, episode, ordinal, result.parsed, out_dir, outcome.call_id,
                                      rule.actions_per_cycle, cancel_event=cancel_event)
    # Telemetry only: the resume stage of a checked executable plan is the label; anything else is not a choice.
    executable = not checked.errors and not checked.requires_user
    shadow_observe(ctrl, source_key=f"call:{outcome.call_id}", decision_class="recovery_resume_stage",
                   choice=(result.parsed or {}).get("resume_stage") if isinstance(result.parsed, dict) else None,
                   valid=executable, model=result.reported_model,
                   detail="" if executable else ("requires_user" if checked.requires_user
                                                 else "; ".join(checked.errors)[:500]),
                   binding_hash=task["ctx"].get("binding_hash"))
    if checked.errors and not checked.requires_user:
        if pointer.get("corrections", 0) < rule.plan_corrections_per_cycle:
            def bump(conn: Any) -> None:
                conn.execute("UPDATE recovery_cycles SET plan_rejections=plan_rejections+1 WHERE episode_id=? AND "
                             "ordinal=?", (episode["episode_id"], ordinal))
            ctrl.transition(task, "RECOVERING", "recovery_plan_rejected",
                            {"episode_id": episode["episode_id"], "cycle": ordinal, "errors": checked.errors[:20]},
                            consume_call=outcome.call_id, before=bump, call_ok=False,
                            ctx={"recovery": {**pointer, "corrections": pointer.get("corrections", 0) + 1,
                                              "errors": checked.errors[:30], "attempts": 0}})
            return
        if checked.protocol:
            cause = "the recovery plan never passed validation (a protocol failure, not a product one): "
        else:
            cause = "no executable plan: "
        fail_directed_cycle(ctrl, task, episode, ordinal, cause + "; ".join(checked.errors[:10]),
                            consume_call=outcome.call_id, plan=checked.plan, protocol=checked.protocol)
        return
    if checked.requires_user:
        cause = ("Astra prepared the user's change as a contract amendment for approval: "
                 if checked.requires_user.get("staged_dir") else "Astra found no authorized approach: ")
        fail_directed_cycle(ctrl, task, episode, ordinal, cause
                            + checked.requires_user.get("why_no_authorized_alternative", "")[:1000],
                            consume_call=outcome.call_id, requires_user=checked.requires_user, plan=checked.plan)
        return
    recovery_plan.execute(ctrl, task, policy, episode, ordinal, checked, outcome.call_id, outcome.attempt_dir)


# ----- Terra: one micro-repair --------------------------------------------------------------------------------------
def _operate(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], pointer: dict[str, Any],
             cancel_event: threading.Event) -> None:
    rule = rules(policy)
    diag = diagnosis_context(ctrl, task, episode)
    data = packet(ctrl, task, policy, episode, for_role="recovery_operator", extra={"diagnosis": diag})

    def prepare(attempt_dir: Path) -> Prepared:
        values = {"task_id": task["task_id"], "episode_id": episode["episode_id"], "component": episode["component"],
                  "kind": episode["kind"], "attempt": str(episode["micro_repairs_used"]),
                  "limit": str(rule.micro_repairs_before_astra)}
        context = {"task_id": task["task_id"], "episode_id": episode["episode_id"], **diag}
        shadow = {"nodes": ["failure_classification", "recovery_escalation"],
                  "binding_hash": task["ctx"].get("binding_hash"),
                  "view": {"role": "recovery_operator", "incident_packet": data, "episode_id": episode["episode_id"],
                           "component": episode["component"], "kind": episode["kind"],
                           "micro_repairs_used": episode["micro_repairs_used"],
                           "micro_repair_limit": rule.micro_repairs_before_astra},
                  "asymmetry": "the production operator can also read the task directory; the shadow sees the "
                               "incident packet only",
                  "extra": {"episode_id": episode["episode_id"]}}
        return Prepared(render("recovery_operator", values, data), attempt_dir,
                        readable=[ctrl.paths(task["task_id"]).root], context=context, shadow=shadow)

    outcome = run_agent(ctrl, task, policy, role="recovery_operator", purpose="micro_repair",
                        profile="recovery_operator", prepare=prepare, cancel_event=cancel_event)
    problem = _call_problem(ctrl, task, outcome, pointer)
    if problem == "":
        return
    proposal = outcome.result.parsed if problem is None else None
    stamp(proposal, {"task_id": task["task_id"], "episode_id": episode["episode_id"]})  # identity.py
    if isinstance(proposal, dict):  # bare digests are prefixed before the schema, as for recovery plans
        from .. import diagnosis as dx

        dx.relative_evidence_paths(proposal.get("diagnosis"), None)
    errors = ([problem] if problem else [outcome.result.parse_error] if outcome.result.parse_error
              else validation_errors("operator_action", proposal))
    if not errors and (proposal["task_id"] != task["task_id"] or proposal["episode_id"] != episode["episode_id"]):
        errors = ["operator action names another task or episode"]
    # Telemetry only, after validation (fails open). Out-of-enum kinds are invalid labels, not choices.
    for node, label in (("failure_classification", ((proposal or {}).get("classification") or {}).get("kind")
                         if isinstance(proposal, dict) else None),
                        ("recovery_escalation", None if errors else
                         ("escalate" if proposal["escalate"] else "attempt_repair"))):
        shadow_observe(ctrl, source_key=f"call:{outcome.call_id}", decision_class=node, choice=label,
                       valid=not errors, model=outcome.result.reported_model, detail="; ".join(errors)[:500],
                       binding_hash=task["ctx"].get("binding_hash"))
    evaluation = None
    if not errors:
        # Runbooks run only on an authorized diagnosis; an escalation may stay unresolved (and runs nothing).
        evaluation = diagnosis_evaluate(ctrl, task, episode, proposal["diagnosis"], attempt_key=outcome.call_id,
                                        cancel_event=cancel_event)
        if not proposal["escalate"] and proposal["actions"] and not evaluation.patch_allowed:
            errors = refusal(evaluation)
    outcomes = [] if errors or proposal["escalate"] else [run_action(ctrl, task, policy, a) for a in proposal["actions"]]
    record = {"errors": errors, "diagnosis": (proposal or {}).get("diagnosis"),
              "diagnosis_evaluation": evaluation.as_dict() if evaluation else None,
              "classification": (proposal or {}).get("classification"),
              "escalate": (proposal or {}).get("escalate"), "outcomes": [o.__dict__ for o in outcomes]}
    atomic_write_json(outcome.attempt_dir / "operator_outcome.json", record)

    def recorded(conn: Any) -> None:
        for index, item in enumerate(outcomes):
            action_id = eps.add_action(conn, episode_id=episode["episode_id"], cycle=None, owner="operator",
                                       kind=f"runbook:{item.runbook}", capabilities=[item.authorization.get(
                                           "capability", "")], key=f"{outcome.call_id}:{index}",
                                       payload=proposal["actions"][index])
            eps.update_action(conn, action_id, item.status, call_id=outcome.call_id,
                              result_json=json.dumps(item.result, default=str),
                              validation_json=json.dumps({"detail": item.detail}),
                              authorization_json=json.dumps(item.authorization))
        add_event(conn, task["task_id"], "recovery_micro_repair",
                  {"episode_id": episode["episode_id"], "call_id": outcome.call_id, "errors": errors[:10],
                   "escalate": record["escalate"], "runbooks": [(o.runbook, o.status) for o in outcomes]})

    repaired = any(o.status == "validated" for o in outcomes) and not any(o.status == "failed" for o in outcomes)
    if repaired:
        ctrl.transition(task, pointer["resume_state"], "recovery_micro_repair_applied",
                        {"episode_id": episode["episode_id"], "runbooks": [o.runbook for o in outcomes]},
                        consume_call=outcome.call_id, before=recorded, ctx={"recovery": DELETE})
        return
    # Nothing Terra can run clears it: Astra directs the next step now instead of spending another micro-repair.
    failure = Failure(episode["kind"], episode["component"], "operator could not clear the obstruction: "
                      + ("; ".join(errors) or (proposal or {}).get("escalate_reason") or "no runbook applied")[:300],
                      json.dumps(record, default=str)[:4000], pointer["resume_state"], "director")
    handle(ctrl, task, failure, resume_state=pointer["resume_state"], consume_call=outcome.call_id, before=recorded,
           ctx={"recovery": DELETE})


# ----- WAITING_DEPENDENCY: a scheduled probe --------------------------------------------------------------------------
def handle_waiting(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    waiting = task["ctx"].get("waiting") or {}
    if waiting.get("reason") == "maintenance":
        from ..maintenance import check_children

        check_children(ctrl, task, waiting)
        return
    ctrl.transition(task, waiting.get("resume_state") or "VERIFYING", "dependency_probe",
                    {"component": waiting.get("component"), "probe": waiting.get("probes")},
                    call_ok=False, wake_ts=None)
