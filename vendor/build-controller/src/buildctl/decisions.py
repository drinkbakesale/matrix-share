"""Operator actions on a task: answer a pending decision, resume, cancel, report defects."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import budget
from .controller import DELETE, Controller, TaskPaths
from .procutil import kill_group, owned_process_alive
from .schemas import validation_errors
from .store import TERMINAL_STATES, add_event
from .util import BuildctlError, atomic_write_json, read_json, utc_now

RESUMABLE = {"unavailable_provider", "permission_denied", "budget_exhausted", "infrastructure_failure",
             "invalid_agent_output", "repair_limit"}  # repair_limit only with an explicit repair grant


def create_decision(conn: Any, paths: TaskPaths, task_id: str, decision_id: str, kind: str,
                    question: dict[str, Any]) -> None:
    conn.execute("INSERT INTO decisions(decision_id, task_id, kind, question_json, status, created_at) "
                 "VALUES (?,?,?,?,?,?)", (decision_id, task_id, kind, json.dumps(question), "pending", utc_now()))
    options = question.get("options")
    atomic_write_json(paths.decisions / f"{decision_id}.json", {
        "decision_id": decision_id, "kind": kind, "question": question,
        "answer_file_example": {"decision_id": decision_id, "choice": options[0] if options else "answer",
                                "text": "your answer"},
    })


def answer(ctrl: Controller, task_id: str, answer_file: Path) -> str:
    task = ctrl.task(task_id)
    waiting_for_user = (task["state"] == "NEEDS_USER" or (task["state"] == "BLOCKED"
                                                           and task["blocked_reason"] == "missing_user_decision"))
    if not waiting_for_user or not task["pending_decision_id"]:
        raise BuildctlError(f"task {task_id} is not waiting for a user decision (state {task['state']})")
    try:
        data = read_json(answer_file)
    except (OSError, ValueError) as exc:
        raise BuildctlError(f"cannot read answer file {answer_file}: {exc}") from exc
    errors = validation_errors("answer", data)
    if errors:
        raise BuildctlError("invalid answer file:\n  - " + "\n  - ".join(errors))
    if data["decision_id"] != task["pending_decision_id"]:
        raise BuildctlError(f"stale answer: it answers {data['decision_id']} but the pending decision is "
                            f"{task['pending_decision_id']}")
    decision = ctrl.store.one("SELECT * FROM decisions WHERE decision_id=?", (data["decision_id"],))
    question = json.loads(decision["question_json"])
    options = question.get("options")
    if options and data["choice"] not in options:
        raise BuildctlError(f"choice must be one of {options}")

    def mark(conn: Any) -> None:
        cursor = conn.execute("UPDATE decisions SET status='answered', answer_json=?, answered_at=? "
                              "WHERE decision_id=? AND status='pending'",
                              (json.dumps(data), utc_now(), data["decision_id"]))
        if cursor.rowcount != 1:
            raise BuildctlError("decision already answered")

    clear = {"blocked_reason": None, "blocked_detail": None, "pending_decision_id": None, "resume_state": None}
    kind = decision["kind"]
    if kind == "planning_questions":
        ok = ctrl.transition(task, "PLANNING", "user_answered", {"decision_id": data["decision_id"]}, before=mark,
                             ctx={"answers": [*task["ctx"].get("answers", []), data["text"]]}, **clear)
    elif kind == "amendment_approval" and data["choice"] == "approve":
        from .stages.amendments import apply_staged
        ok = apply_staged(ctrl, task, question, mark, clear)
    elif kind == "recovery_escalation":
        ok = _answer_escalation(ctrl, task, data, question, mark, clear)
    elif kind == "reviewer_disagreement":
        ok = _answer_disagreement(ctrl, task, data, question, mark, clear)
    elif kind == "completion":
        ok = _answer_completion(ctrl, task, data, mark, clear)
    elif kind in {"amendment_approval", "astra_question"}:
        purpose = "amendment_rejected" if kind == "amendment_approval" else "user_answer"
        ok = ctrl.transition(task, "ASTRA_REVIEWING", "user_answered", {"decision_id": data["decision_id"]},
                             before=mark, ctx={"review_purpose": purpose, "user_answers": [
                                 *task["ctx"].get("user_answers", []), f"[{data['choice']}] {data['text']}"]},
                             **clear)
    else:
        raise BuildctlError(f"unsupported decision kind {kind}")
    if not ok:
        raise BuildctlError("task changed while answering; re-check status and retry")
    return kind


def _answer_escalation(ctrl: Controller, task: dict[str, Any], data: dict[str, Any], question: dict[str, Any],
                       mark: Any, clear: dict[str, Any]) -> bool:
    """The user's answer after three failed cycles. `guidance` opens a new escalation round directed by Astra with the
    user's words; `approve_amendment` applies the staged amendment the user approved; `cancel` cancels the build."""
    from . import episodes as eps
    from .coordinator import calls_used

    choice = data["choice"]
    if choice == "cancel":
        if not ctrl.transition(task, "CANCELLED", "task_cancelled", {"previous": task["state"], "by": "user_answer"},
                               before=mark, **clear):
            return False
        cancel_effects(ctrl, task["task_id"])
        return True
    if choice == "approve_amendment":
        from . import episodes as eps
        from .stages.amendments import apply_staged

        def resolved(conn: Any) -> None:
            # The obstruction is settled by the user's own change; the episode does not stay escalated for a later
            # incident on the same key to reopen with this answer (fresh review of 33e8cb1).
            mark(conn)
            eps.set_episode_status(conn, task["task_id"], question["episode_id"], eps.RESOLVED,
                                   "the user approved the amendment")

        return apply_staged(ctrl, task, {**question, "staged_dir": question["staged_dir"]}, resolved, clear)
    if choice == "waive":
        return _waive(ctrl, task, data, question, mark, clear)
    episode = eps.episode(ctrl.store.conn(), question["episode_id"])
    next_cycle = episode["cycles_started"] + 1

    def before(conn: Any) -> None:
        mark(conn)
        conn.execute("UPDATE recovery_episodes SET escalation_round=escalation_round+1, status='open', closed_at=NULL, "
                     "updated_at=?, version=version+1 WHERE episode_id=?", (utc_now(), episode["episode_id"]))
        # The guided cycle's allowance counts from the calls already spent, as for every other cycle.
        started = eps.start_cycle(conn, eps.episode(conn, episode["episode_id"]), calls_used(conn, task["task_id"]))
        if started != next_cycle:
            raise BuildctlError("the recovery episode changed while answering; re-check status")
        add_event(conn, task["task_id"], "recovery_guidance_received",
                  {"episode_id": episode["episode_id"], "cycle": started, "text": data["text"][:2000]})

    pointer = {"episode_id": episode["episode_id"], "step": "direct", "cycle": next_cycle, "corrections": 0,
               "resume_state": task["resume_state"] or "VERIFYING"}
    return ctrl.transition(task, "RECOVERING", "user_answered", {"decision_id": data["decision_id"]}, before=before,
                           ctx={"recovery": pointer, "user_guidance": [*task["ctx"].get("user_guidance", []),
                                                                        data["text"]],
                                # Per obstruction: an answer is the user's authority for the episode it answered.
                                "episode_guidance": {**(task["ctx"].get("episode_guidance") or {}),
                                                     episode["episode_id"]: [
                                                         *(task["ctx"].get("episode_guidance") or {}).get(
                                                             episode["episode_id"], []), data["text"]]}},
                           **clear)


def _answer_completion(ctrl: Controller, task: dict[str, Any], data: dict[str, Any], mark: Any,
                       clear: dict[str, Any]) -> bool:
    """The user's answer at the repair ceiling (convergence.py): accept as it is, one more round, or stop."""
    choice = data["choice"]
    if choice in {"accept", "stop"}:
        with ctrl.store.tx() as conn:
            mark(conn)
        if choice == "accept":
            accept_by_user(ctrl, task["task_id"], data["text"])
        else:
            cancel(ctrl, task["task_id"])
        return True
    extra = int(task["ctx"].get("convergence_extra_rounds", 0)) + 1
    return ctrl.transition(task, "BUILDING", "user_answered", {"decision_id": data["decision_id"], "choice": "repair",
                                                               "completion_round": True},
                           before=mark, ctx={"builder_mode": "repair", "convergence_extra_rounds": extra,
                                             "format_errors": DELETE, "correction_of": DELETE,
                                             "user_answers": [*task["ctx"].get("user_answers", []),
                                                              f"[repair] {data['text']}"]},
                           format_retries_used=0, **clear)


#: Evidence a person may set aside: a reviewer's judgment and human-supplied evidence. Never an executable check.
WAIVABLE_SPEC_KINDS = {"review_evidence", "manual_evidence"}


def waiver_scope(ctrl: Controller, task: dict[str, Any]) -> dict[str, Any] | None:
    """What a user waiver after a recovery escalation sets aside, and what would still refuse acceptance; None when
    there is nothing to waive (the obstruction is not a judgment or human evidence).

    t-20261015-cce4b976: the only open item was a requirement for 100 blind human labels; the user changed that rule,
    and recovery spent six Astra cycles refusing because task data cannot change acceptance criteria. The user's own
    `buildctl answer` is that authority. It waives the open blocking findings (reviewer judgments) and the unpassed
    review/manual evidence for their requirements; executable checks, protected paths, stale bindings and pending
    oracle approvals still stop acceptance, exactly as for a user's accept in a reviewer disagreement."""
    from .contracts import required_ids
    from .gates import required_spec_ids, violations
    from .stages.assess import compute_assessment, verification_results
    from .stages.reviewing import review_snapshot

    contract, vrow, _ = ctrl.contract(task)
    findings = ctrl.open_findings(task["task_id"], blocking_only=True)
    binding_hash = task["ctx"].get("binding_hash")
    results = verification_results(ctrl, task["task_id"], binding_hash)[0] if binding_hash else {}
    specs = {s["id"]: s for s in contract["verification_specs"]}
    judged = sorted(sid for sid in required_spec_ids(contract) if specs[sid]["kind"] in WAIVABLE_SPEC_KINDS
                    and (results.get(sid) or {}).get("status") != "passed")
    if not findings and not judged:
        return None
    finding_rids = {r for f in findings for r in f["body"].get("requirement_ids", [])}
    spec_rids = {r for sid in judged for r in specs[sid]["requirement_ids"]} & set(required_ids(contract))
    rids = sorted(finding_rids | spec_rids)
    scope = {"findings": [f["finding_id"] for f in findings], "requirement_ids": rids, "specs": judged,
             "review_id": None, "problems": []}
    row = ctrl.store.one("SELECT id, result_path FROM reviews WHERE task_id=? AND candidate_commit=? AND valid=1 "
                         "AND result_path IS NOT NULL ORDER BY (role='astra_reviewer') DESC, created_at DESC LIMIT 1",
                         (task["task_id"], task["candidate_commit"]))
    if row is None or not binding_hash or not Path(row["result_path"]).is_file():
        scope["problems"] = ["no valid review of the current candidate to accept from"]
        return scope
    scope["review_id"] = row["id"]
    snapshot_dir, _ = review_snapshot(ctrl, task, task["candidate_commit"])
    policy = ctrl.policy(task)
    problems = violations(ctrl, task, policy, contract, vrow, review=read_json(row["result_path"])["parsed"],
                          role="astra_reviewer", binding=task["ctx"]["binding"], results=results,
                          tree_dir=snapshot_dir,
                          assessment=compute_assessment(ctrl, task, policy, contract, vrow["contract_hash"],
                                                        snapshot_dir))
    waived_checks = {f"required verification {sid} is {st}" for sid in judged
                     for st in ("failed", "not_run", "incomplete")}
    waived_prefixes = (("open blocking findings:",) + tuple(f"required requirement {rid} is " for rid in rids)
                       + tuple(f"review evidence {sid} " for sid in judged))
    scope["problems"] = [p for p in problems if p not in waived_checks and not p.startswith(waived_prefixes)]
    return scope


def _waive(ctrl: Controller, task: dict[str, Any], data: dict[str, Any], question: dict[str, Any], mark: Any,
           clear: dict[str, Any]) -> bool:
    """Accept on the user's authority, waiving only judgment and human evidence (`waiver_scope`)."""
    from . import episodes as eps

    scope = waiver_scope(ctrl, task)
    if scope is None:
        raise BuildctlError("nothing to waive: no open finding or unpassed review/manual evidence on this candidate")
    if scope["problems"]:
        raise BuildctlError("cannot waive: the acceptance gate refuses this candidate beyond what a person may set "
                            "aside: " + "; ".join(scope["problems"][:10]) + ". A judgment or human evidence can be "
                            "waived; a failed check cannot.")
    accepted_by = (f"user waiver after recovery escalation: findings {scope['findings']}, "
                   f"requirements {scope['requirement_ids']}")

    def settle(conn: Any) -> None:
        mark(conn)
        for fid in scope["findings"]:
            conn.execute("UPDATE findings SET status='waived', last_candidate=?, updated_at=? WHERE task_id=? AND "
                         "finding_id=? AND status='open'", (task["candidate_commit"], utc_now(), task["task_id"], fid))
        eps.set_episode_status(conn, task["task_id"], question["episode_id"], eps.RESOLVED, "waived by the user")
        add_event(conn, task["task_id"], "requirements_waived", {**{k: scope[k] for k in (
            "findings", "requirement_ids", "specs", "review_id")}, "text": data["text"][:2000]})

    return ctrl.transition(task, "ACCEPTED", "task_accepted",
                           {"accepted_by": accepted_by, "decision_id": data["decision_id"],
                            "binding": task["ctx"]["binding"], "waived": scope["requirement_ids"]},
                           before=settle, accepted_by=accepted_by, **clear)


# A user's choice is not evidence that either reviewer was right: only `accept` says the routine reviewer's judgment
# stands. `repair` is not a confirmed false acceptance (that would feed reviewer certification before any repair has
# shown Astra right), so it is recorded as ambiguous, like `amend`.
DISAGREEMENT_RESOLUTION = {"accept": "reviewer_correct", "repair": "ambiguous", "amend": "ambiguous"}


def _overruled_gate_problems(ctrl: Controller, task: dict[str, Any], question: dict[str, Any],
                             astra_review: dict[str, Any] | None = None) -> list[str]:
    """The acceptance gate for a user's accept: every violation except the judgment the user is overruling - Astra's
    disputed findings and the review evidence for exactly the disputed requirements. Protected paths, stale bindings,
    executable checks, pending oracle approvals and any other open finding still stop it."""
    from .gates import violations
    from .stages.assess import compute_assessment, verification_results
    from .stages.reviewing import review_snapshot

    contract, vrow, _ = ctrl.contract(task)
    routine = ctrl.store.one("SELECT result_path FROM reviews WHERE id=?", (question["routine_review_id"],))
    if routine is None or not routine["result_path"] or not Path(routine["result_path"]).is_file():
        return [f"the accepting routine review {question['routine_review_id']} is no longer readable"]
    accepting = read_json(routine["result_path"])["parsed"]
    snapshot_dir, _ = review_snapshot(ctrl, task, task["candidate_commit"])
    results, _ = verification_results(ctrl, task["task_id"], task["ctx"]["binding_hash"])
    policy = ctrl.policy(task)
    assessment = compute_assessment(ctrl, task, policy, contract, vrow["contract_hash"], snapshot_dir)
    problems = violations(ctrl, task, policy, contract, vrow, review=accepting, role="astra_reviewer",
                          binding=task["ctx"]["binding"], results=results, tree_dir=snapshot_dir,
                          assessment=assessment)
    disputed_rids = set(question["requirement_ids"])
    disputed_findings = {f["id"] for f in question["findings"]}
    waived_specs = {s["id"] for s in contract["verification_specs"] if s["kind"] == "review_evidence"
                    and set(s["requirement_ids"]) <= disputed_rids}
    # Review evidence the DISPUTED Astra review itself judged unsatisfied is that same judgment, even when the spec
    # also covers requirements Astra did not dispute (t-20261001-fd2fb349: V2 spanned R1-R5, Astra disputed only R4,
    # and the user's accept was refused on the very verdict being overruled). Executable checks are never waived.
    if astra_review is None:  # answering later: the disputed review is on record by then
        astra = ctrl.store.one("SELECT result_path FROM reviews WHERE id=?", (question.get("astra_review_id"),))
        if astra and astra["result_path"] and Path(astra["result_path"]).is_file():
            astra_review = read_json(astra["result_path"])["parsed"]
    judged = {a["spec_id"] for a in (astra_review or {}).get("evidence_assessments", [])
              if a.get("subject") == "review_evidence" and a.get("verdict") != "satisfied"}
    waived_specs |= {s["id"] for s in contract["verification_specs"]
                     if s["kind"] == "review_evidence" and s["id"] in judged}
    open_blocking = [f["finding_id"] for f in ctrl.open_findings(task["task_id"], blocking_only=True)]
    kept = [p for p in problems if not p.startswith("open blocking findings:")
            and not any(p == f"required verification {sid} is {status}" for sid in waived_specs
                        for status in ("failed", "not_run", "incomplete"))]
    others = sorted(set(open_blocking) - disputed_findings)
    if others:
        kept.append(f"open blocking findings outside the disagreement: {others}")
    return kept


def _answer_disagreement(ctrl: Controller, task: dict[str, Any], data: dict[str, Any], question: dict[str, Any],
                         mark: Any, clear: dict[str, Any]) -> bool:
    """The user settles a routine-accept / Astra-repair split on judgment calls (stages/review_outcomes.py).

    accept: the candidate is accepted on the user's authority through the acceptance gate, waiving only the judgment
    being overruled (`_overruled_gate_problems`) - a person may overrule a reviewer, not a test result or a controller
    check. repair: Astra's findings go to the builder through the ordinary repair path, and Astra decides these
    requirements from now on. amend: Astra reviews again with the user's text as the reason to amend the contract."""
    from .stages.repairs import after_failure

    choice = data["choice"]
    disputed = sorted({f["id"] for f in question["findings"]})

    def settle(conn: Any) -> None:
        mark(conn)
        if choice == "accept":
            ctrl.resolve_findings(conn, task["task_id"], disputed, task["candidate_commit"])
        if choice == "repair":
            # The repair path may hand the task to the recovery coordinator, whose transition does not clear the
            # answered stop; clear it here so no surface shows a decision that has been answered.
            conn.execute("UPDATE tasks SET blocked_reason=NULL, blocked_detail=NULL, pending_decision_id=NULL, "
                         "resume_state=NULL WHERE task_id=?", (task["task_id"],))
        row = conn.execute("SELECT id FROM disagreements WHERE id=? AND status='unresolved'",
                           (question["disagreement_id"],)).fetchone()
        if row:
            conn.execute("UPDATE disagreements SET status='resolved', resolution=?, material=0, note=?, resolved_at=? "
                         "WHERE id=?", (DISAGREEMENT_RESOLUTION[choice], f"user: {data['text'][:1000]}", utc_now(),
                                        question["disagreement_id"]))
        add_event(conn, task["task_id"], "disagreement_resolved",
                  {"id": question["disagreement_id"], "resolution": DISAGREEMENT_RESOLUTION[choice], "by": "user",
                   "choice": choice})

    if choice == "accept":
        problems = _overruled_gate_problems(ctrl, task, question)
        if problems:
            raise BuildctlError("cannot accept: the acceptance gate refuses this candidate beyond the reviewers' "
                                "disagreement: " + "; ".join(problems[:10]) + ". A reviewer's judgment can be "
                                "overruled; a failed check cannot. Choose repair or amend.")
        accepted_by = "user (reviewer disagreement: routine accepted, Astra requested repair)"
        return ctrl.transition(task, "ACCEPTED", "task_accepted",
                               {"accepted_by": accepted_by, "decision_id": data["decision_id"],
                                "binding": task["ctx"]["binding"]},
                               before=settle, accepted_by=accepted_by, **clear)
    if choice == "repair":
        settled = sorted(set(task["ctx"].get("astra_settled_requirements") or []) | set(question["requirement_ids"]))
        return after_failure(ctrl, task, ctrl.policy(task), source="review", findings=[],
                             fingerprint=question["fingerprint"], before=settle,
                             ctx_updates={"astra_settled_requirements": settled,
                                          "user_answers": [*task["ctx"].get("user_answers", []),
                                                           f"[repair] {data['text']}"]},
                             extra_fields=dict(clear))
    reason = {"code": "user_requested_amendment", "detail": data["text"][:2000], "source": "user"}
    return ctrl.transition(task, "ASTRA_REVIEWING", "user_answered", {"decision_id": data["decision_id"],
                                                                      "choice": "amend"},
                           before=settle, ctx={"review_purpose": "user_answer", "astra_reasons": [reason],
                                               "user_answers": [*task["ctx"].get("user_answers", []),
                                                                f"[amend] {data['text']}"]}, **clear)


def resume(ctrl: Controller, task_id: str, grant_calls: int = 0, grant_seconds: float = 0.0,
           grant_repairs: int = 0) -> str:
    task = ctrl.task(task_id)
    if task["state"] == "WAITING_DEPENDENCY":
        return _resume_waiting(ctrl, task, grant_calls, grant_seconds)
    if task["state"] == "NEEDS_USER":
        raise BuildctlError("the build needs your decision after three failed recovery cycles; use `buildctl answer`")
    if task["state"] != "BLOCKED":
        raise BuildctlError(f"task {task_id} is {task['state']}, not BLOCKED")
    reason = task["blocked_reason"]
    if reason == "missing_user_decision":
        raise BuildctlError("task is waiting for a user decision; use `buildctl answer`")
    if reason not in RESUMABLE:
        raise BuildctlError(f"blocked reason {reason} is not resumable; cancel and resubmit with a revised request")
    if grant_calls < 0 or grant_seconds < 0 or grant_repairs < 0:
        raise BuildctlError("grants must be non-negative")
    # A resume asks again as a new request on every path: no pending correction of an earlier answer survives it.
    target, ctx = task["resume_state"], {"format_errors": DELETE, "correction_of": DELETE}
    if reason == "repair_limit":
        if grant_repairs < 1:
            raise BuildctlError(f"a task blocked by repair_limit resumes only with an explicit repair grant: "
                                f"`buildctl resume {task_id} --grant-repairs N`, where N is the number of further "
                                "repair attempts the user authorizes")
        from .stages.repairs import repair_grants
        grants = repair_grants(task)
        # The failure that blocked the task is already recorded as findings: go straight to one granted repair.
        target = "BUILDING"
        ctx.update(builder_mode="repair",
                   repair_grants={"granted": grants["granted"] + grant_repairs, "used": grants["used"] + 1})
    elif grant_repairs:
        raise BuildctlError(f"--grant-repairs applies only to a task blocked by repair_limit; {task_id} is blocked "
                            f"by {reason}")

    def before(conn: Any) -> None:
        if grant_calls or grant_seconds:
            budget.grant(conn, task_id, grant_calls, grant_seconds, "explicit operator grant on resume")

    # A resume is a new request and gets the correction a new request gets. The counter used to survive the block:
    # on t-20261013-7fcd39c6 the resumed review (call-119e2bea37a3) was refused once and blocked with no correction.
    ok = ctrl.transition(task, target, "task_resumed",
                         {"blocked_reason": reason, "grant_calls": grant_calls, "grant_seconds": grant_seconds,
                          "grant_repairs": grant_repairs},
                         before=before, blocked_reason=None, blocked_detail=None, resume_state=None, ctx=ctx,
                         format_retries_used=0)
    if not ok:
        raise BuildctlError("task changed while resuming; re-check status")
    return target


def _resume_waiting(ctrl: Controller, task: dict[str, Any], grant_calls: int, grant_seconds: float) -> str:
    """An operator ends a parked wait early: after a spent-capacity park (with a grant) or an open circuit."""
    if grant_calls < 0 or grant_seconds < 0:
        raise BuildctlError("grants must be non-negative")
    waiting = task["ctx"].get("waiting") or {}
    target = waiting.get("resume_state") or "VERIFYING"

    def before(conn: Any) -> None:
        if grant_calls or grant_seconds:
            budget.grant(conn, task["task_id"], grant_calls, grant_seconds, "explicit operator grant on resume")

    if not ctrl.transition(task, target, "task_resumed", {"waiting_reason": waiting.get("reason"),
                                                          "grant_calls": grant_calls, "grant_seconds": grant_seconds},
                           before=before, wake_ts=None):
        raise BuildctlError("task changed while resuming; re-check status")
    return target


def accept_by_user(ctrl: Controller, task_id: str, reason: str = "", candidate: str | None = None) -> dict[str, Any]:
    return _accept_authority(ctrl, task_id, reason, candidate, "user")


def accept_exception(ctrl: Controller, task_id: str, reason: str = "", *,
                     authority: str = "repair_ceiling_triage") -> dict[str, Any]:
    if authority != "repair_ceiling_triage":
        raise BuildctlError("unknown automated exception authority")
    task = ctrl.task(task_id)
    if not task.get("candidate_commit") or ctrl.open_findings(task_id, blocking_only=True):
        raise BuildctlError("automated exception requires a candidate and no blocking findings")
    return _accept_authority(ctrl, task_id, reason, None, authority)


def _accept_authority(ctrl: Controller, task_id: str, reason: str, candidate: str | None,
                      authority: str) -> dict[str, Any]:
    """The user's word ends the build as accepted, from any state, whatever the controller's own judgment says.

    No pending decision, passing review, check, oracle approval, budget or reviewer agreement is required, and an
    earlier answer (from this chat or another) cannot stand in the way: the user's latest explicit instruction wins.
    Nothing is rewritten as having passed. The open findings, unanswered decision and spend at that moment are recorded
    with the acceptance, the decision is marked superseded, recovery ends, and the task's running calls and checks are
    stopped. A worker still holding the task cannot reopen it: its next transition fails the version check."""
    import time

    from . import episodes as eps
    from .workspace import git

    for _attempt in range(20):
        task = ctrl.task(task_id)
        if task["state"] == "ACCEPTED":
            raise BuildctlError(f"task {task_id} is already accepted ({task['accepted_by']})")
        chosen = candidate or task["candidate_commit"]
        if chosen:
            try:
                chosen = git(["rev-parse", "--verify", f"{chosen}^{{commit}}"], task["repo_path"]).decode().strip()
            except BuildctlError as exc:
                raise BuildctlError(f"{chosen!r} is not a commit in {task['repo_path']}: {exc}") from exc
        findings = [{"finding_id": f["finding_id"], "severity": f["severity"], "kind": f["kind"],
                     "summary": str(f["body"].get("corrective_action") or f["body"].get("summary") or f["body"].get("title") or "")[:300]}
                    for f in ctrl.open_findings(task_id)]
        spent = ctrl.store.one("SELECT COUNT(*) AS n FROM budget_entries WHERE task_id=? AND kind='reservation'",
                               (task_id,))["n"]
        note = reason.strip()[:2000]
        accepted_by = authority + (f": {note[:300]}" if note else "")
        record = {"acceptance_mode": authority, "previous_state": task["state"], "candidate_commit": chosen,
                  "open_findings": findings, "superseded_decision": task["pending_decision_id"],
                  "blocked_reason": task["blocked_reason"], "calls_spent": spent, "reason": note}

        def settle(conn: Any, task: dict[str, Any] = task) -> None:
            if task["pending_decision_id"]:
                conn.execute("UPDATE decisions SET status='superseded', answer_json=?, answered_at=? "
                             "WHERE decision_id=? AND status='pending'",
                             (json.dumps({"superseded_by": "user_acceptance", "text": note}), utc_now(),
                              task["pending_decision_id"]))
            for ep in eps.open_episodes(conn, task_id):
                cycle = eps.live_cycle(conn, ep["episode_id"])
                if cycle is not None:
                    eps.close_cycle(conn, task_id, ep["episode_id"], cycle["ordinal"], eps.ABANDONED,
                                    "the user accepted the build")
                conn.execute("UPDATE recovery_actions SET status='cancelled', updated_at=? WHERE episode_id=? "
                             "AND status IN ('pending','claimed')", (utc_now(), ep["episode_id"]))
                eps.set_episode_status(conn, task_id, ep["episode_id"], eps.CANCELLED, "the user accepted the build")
            conn.execute("INSERT OR REPLACE INTO outcome_overrides(task_id,disposition,accepted_by,reason,created_at,candidate_commit,contract_version) "
                         "VALUES (?,?,?,?,?,?,?)", (task_id, "active", accepted_by, note, utc_now(), chosen, task.get('contract_version')))
            add_event(conn, task_id, "user_acceptance_recorded" if authority == "user" else "exception_acceptance_recorded", record)

        if ctrl.transition(task, "ACCEPTED", "task_accepted", {"accepted_by": accepted_by, **record}, before=settle,
                           accepted_by=accepted_by, candidate_commit=chosen, blocked_reason=None, blocked_detail=None,
                           pending_decision_id=None, resume_state=None, wake_ts=None):
            stopped = _stop_owned_work(ctrl, task_id, "user_acceptance_processes_stopped")
            return {"task_id": task_id, "accepted_by": accepted_by, "candidate_commit": chosen,
                    "open_findings": [f["finding_id"] for f in findings], "previous_state": record["previous_state"],
                    "stopped": stopped}
        time.sleep(0.25)  # a worker moved the task between our read and our write: read again and retry
    raise BuildctlError(f"task {task_id} kept changing while accepting it; retry `buildctl accept {task_id} --by-user`")


def _stop_owned_work(ctrl: Controller, task_id: str, event: str) -> dict[str, int]:
    """Stop the task's running model calls and checks. Its state is already final; this only frees the machine."""
    killed = {"calls": 0, "verifications": 0}
    for row in ctrl.store.query("SELECT * FROM calls WHERE task_id=? AND status='started'", (task_id,)):
        if owned_process_alive(row["pid"], row["proc_start"]):
            kill_group(row["pgid"])
            killed["calls"] += 1
    for row in ctrl.store.query("SELECT * FROM verifications WHERE task_id=? AND status='running'", (task_id,)):
        if owned_process_alive(row["pid"], row["proc_start"]):
            kill_group(row["pgid"])
            killed["verifications"] += 1
    with ctrl.store.tx() as conn:
        add_event(conn, task_id, event, killed)
    ctrl.write_report(task_id)
    return killed


def cancel(ctrl: Controller, task_id: str) -> dict[str, int]:
    task = ctrl.task(task_id)
    if task["state"] in TERMINAL_STATES:
        raise BuildctlError(f"task {task_id} is already {task['state']}")
    if not ctrl.transition(task, "CANCELLED", "task_cancelled", {"previous": task["state"]}, wake_ts=None):
        raise BuildctlError("task changed while cancelling; retry")
    return cancel_effects(ctrl, task_id)


def cancel_effects(ctrl: Controller, task_id: str) -> dict[str, int]:
    killed = {"calls": 0, "verifications": 0}
    for row in ctrl.store.query("SELECT * FROM calls WHERE task_id=? AND status='started'", (task_id,)):
        if owned_process_alive(row["pid"], row["proc_start"]):
            kill_group(row["pgid"])
            killed["calls"] += 1
    for row in ctrl.store.query("SELECT * FROM verifications WHERE task_id=? AND status='running'", (task_id,)):
        if owned_process_alive(row["pid"], row["proc_start"]):
            kill_group(row["pgid"])
            killed["verifications"] += 1
    from .episodes import cancel_all

    with ctrl.store.tx() as conn:
        # Live recovery ends with the task; executed actions and uncertain external effects stay recorded as they were.
        killed["recovery_episodes"] = cancel_all(conn, task_id)
        add_event(conn, task_id, "cancel_processes_stopped", killed)
    ctrl.write_report(task_id)
    return killed


def resolve_disagreement(ctrl: Controller, disagreement_id: str, resolution: str, material: bool, note: str) -> None:
    from .certification import suspend

    if resolution not in {"confirmed_false_accept", "reviewer_correct", "ambiguous"}:
        raise BuildctlError("resolution must be confirmed_false_accept, reviewer_correct or ambiguous")
    row = ctrl.store.one("SELECT * FROM disagreements WHERE id=?", (disagreement_id,))
    if row is None:
        raise BuildctlError(f"unknown disagreement {disagreement_id}")
    with ctrl.store.tx() as conn:
        conn.execute("UPDATE disagreements SET status='resolved', resolution=?, material=?, note=?, resolved_at=? "
                     "WHERE id=?", (resolution, 1 if material else 0, note, utc_now(), disagreement_id))
        add_event(conn, row["task_id"], "disagreement_resolved",
                  {"id": disagreement_id, "resolution": resolution, "material": material})
    if resolution == "confirmed_false_accept" and material:
        certs = [row["cert_id"]] if row["cert_id"] else []
        if not certs:
            certs = [r["cert_id"] for r in ctrl.store.query(
                "SELECT cert_id FROM reviewer_certifications WHERE status='active'")]
        for cert_id in certs:
            suspend(ctrl.store, cert_id, f"confirmed material false acceptance ({disagreement_id})")


def report_defect(ctrl: Controller, task_id: str, material: bool, note: str) -> list[str]:
    """Record a defect found after acceptance; a material one suspends the accepting certification."""
    from .certification import suspend

    task = ctrl.task(task_id)
    if task["state"] != "ACCEPTED":
        raise BuildctlError("report-defect applies to accepted tasks")
    with ctrl.store.tx() as conn:
        add_event(conn, task_id, "post_acceptance_defect", {"material": material, "note": note[:4000],
                                                             "accepted_by": task["accepted_by"]})
    suspended = []
    accepted_by = task["accepted_by"] or ""
    if material and "cert=" in accepted_by:
        cert_id = accepted_by.split("cert=", 1)[1].split()[0]
        suspend(ctrl.store, cert_id, f"confirmed material false acceptance on {task_id}: {note[:200]}")
        suspended.append(cert_id)
    return suspended


def rebind_policy(ctrl: Controller, task_id: str, note: str) -> tuple[str, str]:
    """Move a blocked task onto the installed policy. Recorded as an event; evidence bound to the old policy goes
    stale, so the next review first reruns the controller checks (no model call)."""
    from .policy import load_policy

    task = ctrl.task(task_id)
    if task["state"] not in {"BLOCKED", "NEEDS_USER"}:
        raise BuildctlError(f"policy rebinding requires a blocked task (or one that needs the user); {task_id} is "
                            f"{task['state']} and keeps its policy until it stops")
    if not note.strip():
        raise BuildctlError("an operator authorization note is required")
    old = ctrl.policy(task)
    new = load_policy(ctrl.config.policy_file)
    if new.hash == old.hash:
        raise BuildctlError(f"{task_id} already uses the installed policy ({new['policy_version']})")
    if task["contract_version"]:
        contract, _, _ = ctrl.contract(task)
        missing = sorted({s["environment_profile"] for s in contract["verification_specs"]
                          if new.profile(s["environment_profile"]) is None})
        if missing:
            raise BuildctlError(f"the installed policy lacks environment profiles this task's contract uses: {missing}")
    path = ctrl.paths(task_id).policy
    payload = {"old_policy_hash": old.hash, "new_policy_hash": new.hash, "old_version": old["policy_version"],
               "new_version": new["policy_version"], "note": note[:2000]}
    if not ctrl.transition(task, task["state"], "policy_rebound", payload,
                           before=lambda _conn: atomic_write_json(path, new.data), policy_hash=new.hash,
                           ctx={"binding": DELETE, "binding_hash": DELETE}):
        atomic_write_json(path, old.data)
        raise BuildctlError("task changed while rebinding its policy; its previous policy file was restored")
    return old["policy_version"], new["policy_version"]
