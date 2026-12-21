"""Astra's recovery plans: validation against controller authority, and execution as one atomic transition.

A plan is executable only if every action is one the controller can carry out within existing authority, its amendment
(if any) preserves the user's requirements and replaces evidence only with a criteria-preserving equivalent, its resume
stage is reachable from the task's current evidence, and it is not an unchanged repeat of a plan that already failed
without new evidence. Success markers can only be strengthened by the controller, never weakened by the plan.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import diagnosis as dx
from . import episodes as eps
from .controller import DELETE, _Abort
from .identity import stamp
from .schemas import validation_errors
from .store import add_event
from .util import atomic_write_json, sha256_json, utc_now

MARKER = re.compile(r"^(state|left|call_ok|spec_pass|setup_ok|finding_resolved):[A-Za-z0-9_.:,-]+$")
STAGE_ACTIONS = {"amend_contract", "rebuild", "rerun_verification", "review", "replan"}


@dataclass
class CheckedPlan:
    plan: dict[str, Any]
    errors: list[str] = field(default_factory=list)
    success: list[str] = field(default_factory=list)
    plan_hash: str = ""
    staged_amendment: Path | None = None
    requires_user: dict[str, Any] | None = None
    diagnosis: dict[str, Any] | None = None  # the controller's evaluation of plan["diagnosis"]
    # Every error is about the plan's form (schema, or an unreadable diagnosis record), none about its substance: the
    # cycle still ends, but as a protocol failure, not another failed product experiment (coordinator.handle).
    protocol: bool = False


def episode_guidance(task: dict[str, Any], episode_id: str) -> list[str]:
    """The user's answers to this obstruction (decisions._answer_escalation), never answers to another one."""
    return list((task["ctx"].get("episode_guidance") or {}).get(episode_id) or [])


def requirement_changes(old: dict[str, Any], new: dict[str, Any], diff: dict[str, list[str]]) -> str:
    """The exact wording a user is asked to approve: each changed requirement before and after, each dropped one."""
    def text(req: dict[str, Any] | None) -> str:
        if req is None:
            return "(removed)"
        return f"{req.get('behavior', '')} | acceptance: {req.get('acceptance_rule', '')}"[:600]

    before = {r["id"]: r for r in old["requirements"]}
    after = {r["id"]: r for r in new["requirements"]}
    ids = sorted(set(diff["changed"]) | set(diff["removed"]))
    if not ids:
        return "Astra declares it changes a requirement you asked for, but no requirement wording differs."
    return " ".join(f"{rid}: BEFORE {text(before.get(rid))} AFTER {text(after.get(rid))}." for rid in ids)


def plan_hash(plan: dict[str, Any], amendment: dict[str, Any] | None) -> str:
    """What the plan would do, ignoring its wording of the diagnosis: repeating the same actions is the same plan."""
    return sha256_json({"resume": plan["resume_stage"],
                        "actions": [(a["kind"], a.get("runbook") or "", " ".join(a["instruction"].lower().split()))
                                    for a in plan["actions"]],
                        "amendment": sha256_json(amendment) if amendment else None})


def check(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], cycle: int, plan: Any,
          out_dir: Path, call_id: str, max_actions: int, cancel_event: Any = None) -> CheckedPlan:
    stamp(plan, {"task_id": task["task_id"], "episode_id": episode["episode_id"], "cycle": cycle})  # identity.py
    if isinstance(plan, dict):
        dx.relative_evidence_paths(plan.get("diagnosis"), None)  # bare digests are prefixed before the schema
    errors = validation_errors("recovery_plan", plan)
    if errors:
        return CheckedPlan(plan if isinstance(plan, dict) else {}, errors, protocol=True)
    checked = CheckedPlan(plan)
    from .diagnosis_recovery import evaluate, refusal

    # The plan's actions run only on an authorized diagnosis. A plan that only asks the user keeps an unresolved one.
    evaluation = evaluate(ctrl, task, episode, plan["diagnosis"], attempt_key=call_id, cancel_event=cancel_event)
    checked.diagnosis = evaluation.as_dict()
    form_errors: list[str] = []
    if plan["requires_user"] is None and not evaluation.patch_allowed:
        errors += refusal(evaluation)
        if evaluation.kind == "invalid":
            form_errors = list(errors)
    if plan["task_id"] != task["task_id"] or plan["episode_id"] != episode["episode_id"] or plan["cycle"] != cycle:
        errors.append(f"plan must name task {task['task_id']}, episode {episode['episode_id']}, cycle {cycle}")
    seen: set[str] = set()
    for action in plan["actions"]:
        if action["id"] in seen:
            errors.append(f"duplicate action id {action['id']}")
        missing = [d for d in action["depends_on"] if d not in seen]
        if missing:
            errors.append(f"action {action['id']} depends on {missing}, which do not come before it")
        seen.add(action["id"])
        if action["kind"] not in STAGE_ACTIONS:
            from .runbooks import check_action

            errors += check_action(ctrl, task, policy, action)
    if len(plan["actions"]) > max_actions:
        errors.append(f"a cycle may run at most {max_actions} actions")
    if plan["requires_user"] is not None:
        checked.requires_user = plan["requires_user"]
    if not plan["actions"]:
        # Reporting that no available action clears the obstruction is a valid result, not a malformed plan: 7 of 10
        # rejected plans (2026-09-26..10-02) were Astra saying exactly that, and the schema demanded a dummy action.
        if plan["requires_user"] is None:
            errors.append("a plan with no actions must set requires_user: say what only the user can decide or "
                          "provide, and why nothing the controller can run clears the obstruction")
        checked.plan_hash = plan_hash(plan, None)
        checked.errors = errors
        checked.protocol = bool(form_errors) and errors == form_errors
        return checked
    errors += _resume_errors(task, plan)
    amendment = None
    if plan["contract_amendment"] is not None:
        if task["contract_version"] is None:
            errors.append("there is no frozen contract to amend yet; replan instead")
        else:
            from .stages.amendments import stage_amendment

            contract, vrow, _ = ctrl.contract(task)
            staged, new, diff, amendment_errors = stage_amendment(
                ctrl, task, policy=policy, contract=contract, vrow=vrow, amendment_dir=out_dir / "amendment",
                call_id=call_id)
            errors += [f"contract amendment invalid: {e}" for e in amendment_errors]
            user_change = new is not None and (plan["contract_amendment"]["changes_user_requirement"]
                                               or diff["removed"] or diff["changed"])
            if user_change and staged is not None and episode["escalation_round"] > 0 \
                    and episode_guidance(task, episode["episode_id"]):
                # The user answered this obstruction; an amendment applying the answer is the user's to approve, as
                # the exact change, not recovery's to refuse (t-20261015-cce4b976) or to apply unseen.
                checked.requires_user = {
                    "question": f"Apply your answer as contract v{new['contract_version']}? "
                                + requirement_changes(contract, new, diff)
                                + f" Astra's rationale: {plan['contract_amendment']['rationale'][:300]}. "
                                "approve_amendment applies exactly this and the build continues on it.",
                    "options": ["approve_amendment", "guidance", "cancel"],
                    "why_no_authorized_alternative": "a change to requirements the user asked for is applied only "
                                                     "on the user's approval of the exact text",
                    "staged_dir": str(staged)}
            elif user_change:
                errors.append("the amendment changes requirements the user asked for "
                              f"(reworded {diff['changed']}, dropped {diff['removed']}); recovery cannot do that. "
                              "Find an approach that preserves them, or set requires_user")
            checked.staged_amendment, amendment = staged, new
    elif any(a["kind"] == "amend_contract" for a in plan["actions"]):
        errors.append("an amend_contract action needs contract_amendment and amendment/ files")
    checked.plan_hash = plan_hash(plan, amendment)
    failed = [c for c in eps.cycles(ctrl.store.conn(), episode["episode_id"])
              if c["status"] == eps.FAILED and c["plan_hash"] == checked.plan_hash]
    if failed and not plan["new_evidence"]:
        errors.append(f"this is the plan that already failed in cycle {failed[-1]['ordinal']}; a new cycle needs a "
                      "materially different approach, or new evidence listed in new_evidence")
    bad = [m for m in plan["success_markers"] if not MARKER.match(m)]
    if bad:
        errors.append(f"unknown success markers {bad}: use state:, left:, call_ok:, spec_pass: or setup_ok:")
    checked.success = sorted(set(plan["success_markers"]) | set(episode["success"]))
    if errors and (checked.requires_user or {}).get("staged_dir"):
        # A staged change for the user's approval goes to the user only from a plan that is otherwise sound; with
        # other errors the director gets its correction first (fresh review of 33e8cb1).
        checked.requires_user = None
    checked.errors = errors
    checked.protocol = bool(form_errors) and errors == form_errors
    return checked


def _resume_errors(task: dict[str, Any], plan: dict[str, Any]) -> list[str]:
    resume, amended = plan["resume_stage"], plan["contract_amendment"] is not None
    kinds = {a["kind"] for a in plan["actions"]}
    if resume == "PLANNING":
        return [] if task["contract_version"] is None else [
            "the contract is already frozen: amend it (resume VERIFYING or BUILDING) instead of replanning"]
    if task["contract_version"] is None:
        return [f"there is no contract yet, so the task cannot resume at {resume}; resume PLANNING"]
    if resume == "BUILDING":
        return [] if task.get("worktree_path") else ["there is no task worktree yet to rebuild in"]
    if not task["candidate_commit"]:
        return [f"there is no candidate yet, so the task cannot resume at {resume}; resume BUILDING"]
    if resume in {"REVIEWING", "ASTRA_REVIEWING"} and (amended or "rebuild" in kinds or not task["ctx"].get("binding")):
        return [f"{resume} needs current verification evidence; resume VERIFYING after changing the contract or code"]
    return []


def execute(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], cycle: int,
            checked: CheckedPlan, call_id: str, attempt_dir: Path) -> bool:
    """Record the plan, mark the cycle executing and move the task to the plan's resume stage in one transaction."""
    from .diagnosis_recovery import as_json, summary

    plan, resume = checked.plan, checked.plan["resume_stage"]
    plan_path = attempt_dir / "recovery_plan.json"
    atomic_write_json(plan_path, plan)
    ran = _run_operational_actions(ctrl, task, policy, episode, cycle, plan, call_id)
    if ran is not None:
        from .coordinator import fail_directed_cycle

        return fail_directed_cycle(ctrl, task, episode, cycle, f"plan action failed: {ran}", consume_call=call_id,
                                   plan=plan)
    children = _spawn_maintenance(ctrl, task, policy, episode, cycle, plan)
    # The plan's instructions reach the builder and the reviewer as RECOVERY DIRECTION (ctx.recovery_guidance), not as
    # a finding. They used to be stored as a blocking RC-* "implementation" finding, which a reviewer then had to
    # resolve or re-report: an instruction bundle ("repair, verify, review") whose last steps had not happened yet.
    binding = task["ctx"].get("binding")

    def hook(conn: Any) -> None:
        cursor = conn.execute(
            "UPDATE recovery_cycles SET status='executing', director_call_id=?, plan_hash=?, plan_path=?, diagnosis=?, "
            "diagnosis_json=?, approach=?, actions_json=?, resume_stage=?, success_json=?, base_binding_json=?, "
            "builder_attempts=? WHERE episode_id=? AND ordinal=? AND status='directing'",
            (call_id, checked.plan_hash, str(plan_path), summary(plan["diagnosis"]), as_json(plan["diagnosis"]),
             plan["approach"][:4000],
             json.dumps(plan["actions"]), resume, json.dumps(checked.success), json.dumps(binding),
             1 if resume == "BUILDING" else 0, episode["episode_id"], cycle))
        if cursor.rowcount != 1:
            raise _Abort(f"cycle {cycle} of {episode['episode_id']} is no longer being directed")
        for action in plan["actions"]:
            eps.add_action(conn, episode_id=episode["episode_id"], cycle=cycle, owner="director", kind=action["kind"],
                           key=f"{episode['episode_id']}:{cycle}:{action['id']}", capabilities=[],
                           payload=action)
        add_event(conn, task["task_id"], "recovery_cycle_executing",
                  {"episode_id": episode["episode_id"], "cycle": cycle, "resume": resume,
                   "plan_hash": checked.plan_hash, "actions": [a["kind"] for a in plan["actions"]],
                   "success": checked.success, "at": utc_now()})

    ctx: dict[str, Any] = {"recovery": DELETE, "format_errors": DELETE, "correction_of": DELETE,
                           "recovery_guidance": {"episode_id": episode["episode_id"], "cycle": cycle,
                                                 "approach": plan["approach"], "actions": plan["actions"]}}
    fields: dict[str, Any] = {"format_retries_used": 0}
    if resume == "BUILDING":
        ctx["builder_mode"] = "repair"
    elif resume in {"REVIEWING", "ASTRA_REVIEWING"}:
        ctx.update(review_purpose="recovery_review", astra_reasons=[
            {"code": "recovery_cycle", "source": "recovery_director", "detail": plan["approach"][:1500]}])
    payload = {"episode_id": episode["episode_id"], "cycle": cycle, "resume": resume}
    if children:
        from .util import now_ts

        ctx["waiting"] = {"reason": "maintenance", "children": children, "resume_state": resume,
                          "episode_id": episode["episode_id"], "interval_seconds": 300, "since": utc_now()}
        return ctrl.transition(task, "WAITING_DEPENDENCY", "recovery_plan_executing", {**payload, "children": children},
                               consume_call=call_id, before=hook, ctx=ctx, wake_ts=now_ts() + 60, **fields)
    if checked.staged_amendment is not None:
        from .stages.amendments import apply_amendment

        amendment = plan["contract_amendment"]
        return apply_amendment(ctrl, task, policy, checked.staged_amendment,
                               {"kind": "recovery_amendment", "episode_id": episode["episode_id"], "cycle": cycle,
                                "director_call": call_id, "rationale": amendment["rationale"],
                                "affected_requirement_ids": amendment["affected_requirement_ids"]},
                               consume_call=call_id, before=hook, ctx=ctx, extra_fields=fields, to_state=resume)
    return ctrl.transition(task, resume, "recovery_plan_executing", payload, consume_call=call_id, before=hook,
                           ctx=ctx, **fields)


def _run_operational_actions(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], cycle: int,
                             plan: dict[str, Any], call_id: str) -> str | None:
    """Run the plan's runbooks in order, once each (idempotency key per action). The first refusal or failed
    postcondition stops the plan and is returned; recorded outcomes are never re-executed after a crash."""
    from .runbooks import run_action

    for action in plan["actions"]:
        if action["kind"] != "runbook":
            continue
        key = f"{episode['episode_id']}:{cycle}:{action['id']}:run"
        done = ctrl.store.one("SELECT status, validation_json FROM recovery_actions WHERE idempotency_key=?", (key,))
        if done is not None and done["status"] in {"validated", "failed", "refused"}:
            if done["status"] != "validated":
                return f"{action['runbook']}: {json.loads(done['validation_json'] or '{}').get('detail')}"
            continue
        outcome = run_action(ctrl, task, policy, action)
        with ctrl.store.tx() as conn:
            action_id = eps.add_action(conn, episode_id=episode["episode_id"], cycle=cycle, owner="controller",
                                       kind=f"runbook:{outcome.runbook}", key=key,
                                       capabilities=[outcome.authorization.get("capability", "")], payload=action)
            eps.update_action(conn, action_id, outcome.status, call_id=call_id,
                              result_json=json.dumps(outcome.result, default=str),
                              validation_json=json.dumps({"detail": outcome.detail}),
                              authorization_json=json.dumps(outcome.authorization))
            add_event(conn, task["task_id"], "authorization_applied" if outcome.authorization.get("authorized")
                      else "authorization_refused", {"runbook": outcome.runbook, "cycle": cycle,
                                                     "decision": outcome.authorization, "status": outcome.status})
        if outcome.status != "validated":
            return f"{outcome.runbook}: {outcome.detail}"
    return None


def _spawn_maintenance(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], cycle: int,
                       plan: dict[str, Any]) -> list[str]:
    from .maintenance import spawn

    return [spawn(ctrl, task, policy, action, episode["episode_id"], cycle)
            for action in plan["actions"] if action["kind"] == "maintenance_task"]
