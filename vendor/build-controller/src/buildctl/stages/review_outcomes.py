"""Apply validated reviews: routine approval eligibility, Astra decisions, disagreements, oracle approvals."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from .. import triage
from ..controller import DELETE
from ..gates import required_spec_ids, violations
from ..policy import Policy
from ..prompts import prompt_fingerprint
from ..routing import audit_selected, certification_status, routine_accept_blockers, routine_review_escalations
from ..util import atomic_write_json, utc_now
from .amendments import handle_amendment
from .assess import compute_assessment, verification_results
from .common import UNAVAILABLE_CLASSES, verification_finding
from .repairs import after_failure, review_fingerprint


def _record(ctrl: Any, task: dict[str, Any], review: dict[str, Any], review_id: str,
            record_review: Callable[[Any, bool], None], extra: Callable[[Any], None] | None = None, *,
            contract: dict[str, Any] | None = None, vrow: dict[str, Any] | None = None, role: str = "",
            call_id: str = "") -> None:
    """Idempotent: review row, findings, resolutions and review-produced evidence. Committed before gate evaluation."""
    evidence = _evidence_rows(ctrl, task, review, review_id, contract, role, call_id) if contract else []
    with ctrl.store.tx() as conn:
        record_review(conn, True)
        ctrl.upsert_findings(conn, task["task_id"], review["findings"], review_id, task["candidate_commit"])
        ctrl.resolve_findings(conn, task["task_id"], review["resolved_finding_ids"], task["candidate_commit"])
        # An oracle approval judges test files, not the task: its rows must never settle a requirement.
        if vrow is not None and role and task["ctx"].get("review_purpose") != "oracle_approval":
            for verdict in review.get("requirement_findings") or []:
                conn.execute("INSERT OR IGNORE INTO requirement_verdicts(task_id, review_id, role, requirement_id, "
                             "status, candidate_commit, contract_hash, created_at) VALUES (?,?,?,?,?,?,?,?)",
                             (task["task_id"], review_id, role, verdict["requirement_id"], verdict["status"],
                              task["candidate_commit"], vrow["contract_hash"], utc_now()))
        for row in evidence:
            conn.execute("INSERT OR IGNORE INTO verifications(id, task_id, verification_id, candidate_commit, "
                         "binding_hash, binding_json, status, failure_class, result_path, result_hash, started_at, "
                         "finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", row)
        from ..episodes import observe

        observe(conn, task["task_id"], {f"spec_pass:{row[2]}" for row in evidence if row[6] == "passed"}
                | {f"finding_resolved:{fid}" for fid in review["resolved_finding_ids"]})
        for item in review["evidence_assessments"]:
            if item["subject"] == "oracle" and item["verdict"] == "satisfied" and vrow is not None:
                conn.execute("INSERT OR IGNORE INTO oracle_approvals(task_id, spec_id, files_hash, contract_hash, "
                             "review_id, created_at) VALUES (?,?,?,?,?,?)",
                             (task["task_id"], item["spec_id"], item["files_hash"], vrow["contract_hash"], review_id,
                              utc_now()))
        if extra is not None:
            extra(conn)


def semantic_requirements(contract: dict[str, Any]) -> set[str]:
    """Requirements whose evidence is a judgment: semantic evidence, or verified only by review_evidence specs."""
    kinds = {s["id"]: s["kind"] for s in contract["verification_specs"]}
    return {r["id"] for r in contract["requirements"]
            if r.get("evidence_kind") == "semantic"
            or (r["verification_ids"] and all(kinds.get(v) == "review_evidence" for v in r["verification_ids"]))}


def semantic_disagreement(ctrl: Any, task: dict[str, Any], review: dict[str, Any], contract: dict[str, Any],
                          routine_id: str | None, review_id: str) -> dict[str, Any] | None:
    """The user's question when the routine reviewer accepted this same candidate and Astra's repair rests only on
    judgment calls; None otherwise. Code defects stay Astra's call. Requirements the user already sent to repair on
    Astra's word are Astra's from then on (ctx.astra_settled_requirements)."""
    if not routine_id:
        return None
    routine = ctrl.store.one("SELECT recommendation, candidate_commit FROM reviews WHERE id=?", (routine_id,))
    if not routine or routine["recommendation"] != "accept" or routine["candidate_commit"] != task["candidate_commit"]:
        return None
    judged = semantic_requirements(contract)
    blocking = [f for f in review["findings"] if f["severity"] == "blocking"]
    defects = sorted(r["requirement_id"] for r in review["requirement_findings"] if r["status"] == "defect")
    if not blocking and not defects:
        return None
    for f in blocking:
        if not (f["kind"] == "semantic" or (f["requirement_ids"] and set(f["requirement_ids"]) <= judged)):
            return None
    if not set(defects) <= judged:
        return None
    rids = sorted({r for f in blocking for r in f["requirement_ids"]} | set(defects))
    if rids and set(rids) <= set(task["ctx"].get("astra_settled_requirements") or []):
        return None
    return {"options": ["accept", "repair", "amend"],
            "explain": {"accept": "accept this candidate as it is (acceptance recorded as yours, both reviews kept)",
                        "repair": "send Astra's findings to the builder; Astra decides these requirements from now on",
                        "amend": "ask Astra to amend the contract (say how in `text`)"},
            "requirement_ids": rids, "routine_review_id": routine_id, "astra_review_id": review_id,
            "disagreement_id": f"dis-{review_id}", "fingerprint": review_fingerprint(review),
            "findings": [{"id": f["id"], "requirement_ids": f["requirement_ids"],
                          "corrective_action": f["corrective_action"][:1500]} for f in blocking]}


def _evidence_rows(ctrl: Any, task: dict[str, Any], review: dict[str, Any], review_id: str, contract: dict[str, Any],
                   role: str, call_id: str) -> list[tuple]:
    """Review evidence becomes a bound result like any check: same binding, its producer recorded."""
    specs = {s["id"]: s for s in contract["verification_specs"]}
    binding = task["ctx"]["binding"]
    rows = []
    for item in review["evidence_assessments"]:
        if item["subject"] != "review_evidence":
            continue
        status, failure = {"satisfied": ("passed", None), "not_satisfied": ("failed", "review_evidence_not_satisfied"),
                           "insufficient": ("incomplete", "review_evidence_insufficient")}[item["verdict"]]
        now = utc_now()
        result = {"schema_version": 1, "verification_id": item["spec_id"], "kind": "review_evidence",
                  "requirement_ids": specs[item["spec_id"]]["requirement_ids"], "binding_tuple": binding,
                  "producer": {"role": role, "model": task["models"][role]["model"], "review_id": review_id,
                               "call_id": call_id},
                  "status": status, "failure_class": failure, "detail": item["explanation"][:1500],
                  "criteria": item["criteria"], "evidence_refs": item["evidence_refs"], "command_argv": [],
                  "collected_test_ids": [], "executed_test_ids": [], "skipped_test_ids": [], "failed_test_ids": [],
                  "assertion_results": [], "output_truncated": False, "stdout_artifact": None,
                  "stderr_artifact": None, "report_artifact": None, "started_at": now, "duration": 0.0}
        path = (ctrl.paths(task["task_id"]).candidate(task["candidate_commit"]) / "review_evidence" / review_id
                / f"{item['spec_id']}.json")
        digest = atomic_write_json(path, result)
        rows.append((f"ver-{review_id}-{item['spec_id']}", task["task_id"], item["spec_id"], task["candidate_commit"],
                     task["ctx"]["binding_hash"], json.dumps(binding), status, failure, str(path), digest, now, now))
    return rows


def _astra_first_pass(task: dict[str, Any], contract: dict[str, Any], results: dict[str, dict[str, Any]]) -> list[str]:
    """Required review evidence assigned to Astra that it has never produced on this task, when the routine reviewer
    asks for the first repair. Only then: Astra's review is already owed before acceptance, so this moves a call
    earlier and adds none. Evidence whose prerequisite checks have not passed is not asked for yet."""
    if task["review_repair_rounds"] or task["ctx"].get("first_pass_done"):
        return []
    required = required_spec_ids(contract)
    return sorted(s["id"] for s in contract["verification_specs"]
                  if s["kind"] == "review_evidence" and s.get("reviewer_role") == "astra_reviewer"
                  and s["id"] in required and s["id"] not in results
                  and all(results.get(d, {}).get("status") == "passed" for d in s.get("depends_on", [])))


def _reasons(items: list[Any]) -> list[dict[str, str]]:
    return [item.as_dict() for item in items]


def apply_routine(ctrl: Any, task: dict[str, Any], *, policy: Policy, contract: dict[str, Any], vrow: dict[str, Any],
                  review: dict[str, Any], call_id: str, review_id: str, record_review: Callable[[Any, bool], None],
                  results: dict[str, dict[str, Any]], snapshot_dir: Path, sessions: dict[str, str]) -> None:
    _record(ctrl, task, review, review_id, record_review, contract=contract, vrow=vrow, role="routine_reviewer",
            call_id=call_id)
    results, _ = verification_results(ctrl, task["task_id"], task["ctx"]["binding_hash"])
    ctx = {"sessions": sessions, "format_errors": DELETE, "correction_of": DELETE, "routine_review_id": review_id}
    common = {"consume_call": call_id, "format_retries_used": 0, "repairs_since_review": 0}
    escalations = routine_review_escalations(review)
    if escalations:
        ctrl.transition(task, "ASTRA_REVIEWING", "routine_review_escalated", {"reasons": _reasons(escalations)},
                        ctx={**ctx, "review_purpose": "escalation", "astra_reasons": _reasons(escalations)}, **common)
        return
    if review["recommendation"] == "repair":
        owed = _astra_first_pass(task, contract, results)
        if owed:
            # Astra's assigned coverage has not run on any candidate yet. Run it now, on this candidate, so the builder
            # gets one consolidated repair set: otherwise Astra first sees the work after a repair round and its
            # findings start another (t-20261002-66103e3e: four rounds, each reviewer's findings arriving in turn).
            reasons = [{"code": "first_pass_coverage", "source": "controller",
                        "detail": f"the routine reviewer requested repair; {sid} is assigned to you and has not been "
                                  "assessed. Complete your assigned coverage so one consolidated set of findings goes "
                                  "to the builder; re-report or resolve the routine findings as you see them."}
                       for sid in owed]
            ctrl.transition(task, "ASTRA_REVIEWING", "first_pass_coverage", {"specs": owed},
                            ctx={**ctx, "review_purpose": "review_evidence", "astra_reasons": reasons,
                                 "first_pass_done": True}, **common)
            return
        # The severity auditor decides whether this repair needs another review round (triage.py).
        triage.request(ctrl, task, policy, role="routine_reviewer", review=review, review_id=review_id,
                       call_id=call_id, fingerprint=review_fingerprint(review), ctx=ctx)
        return
    assessment = compute_assessment(ctrl, task, policy, contract, vrow["contract_hash"], snapshot_dir)
    cert = certification_status(ctrl.store, reviewer_model=task["models"]["routine_reviewer"]["model"],
                                prompt_fingerprint=prompt_fingerprint("routine_reviewer"),
                                policy_hash=task["policy_hash"], task_class=assessment.task_class)
    audit = audit_selected(policy, task["task_id"])
    ctx.update(assessment=assessment.as_dict(), audit_selected=audit,
               certification={"active": cert.active, "cert_id": cert.cert_id, "reason": cert.reason})
    for_astra = sorted(s["id"] for s in contract["verification_specs"] if s["kind"] == "review_evidence"
                       and s["reviewer_role"] == "astra_reviewer" and s["id"] in required_spec_ids(contract)
                       and results.get(s["id"], {}).get("status") != "passed")
    if for_astra:
        reasons = [{"code": "review_evidence", "detail": f"{sid} is assigned to Astra", "source": "contract"}
                   for sid in for_astra]
        ctrl.transition(task, "ASTRA_REVIEWING", "review_evidence_requested", {"specs": for_astra},
                        ctx={**ctx, "review_purpose": "review_evidence", "astra_reasons": reasons}, **common)
        return
    blockers = routine_accept_blockers(policy, assessment, cert, audit)
    if blockers:
        codes = {b.code for b in blockers}
        purpose = ("audit" if codes == {"audit_selected"}
                   else "mandatory_review" if assessment.mandatory_reasons else "shadow_review")
        ctrl.transition(task, "ASTRA_REVIEWING", "routine_approval_needs_astra",
                        {"reasons": _reasons(blockers), "certification": cert.reason, "audit": audit},
                        ctx={**ctx, "review_purpose": purpose, "astra_reasons": _reasons(blockers),
                             "audit_cert_id": cert.cert_id}, **common)
        return
    problems = violations(ctrl, task, policy, contract, vrow, review=review, role="routine_reviewer",
                          binding=task["ctx"]["binding"], results=results, tree_dir=snapshot_dir,
                          assessment=assessment, cert=cert, audit=audit)
    if problems:
        target = "VERIFYING" if any(p.startswith("stale") for p in problems) else "ASTRA_REVIEWING"
        ctrl.transition(task, target, "acceptance_gate_violation", {"violations": problems},
                        ctx={**ctx, "review_purpose": "gate_violation",
                             "astra_reasons": [{"code": "gate_violation", "detail": p, "source": "controller"}
                                               for p in problems]}, **common)
        return
    accepted_by = f"routine_reviewer:{task['models']['routine_reviewer']['model']} " + (
        f"cert={cert.cert_id}" if cert.active else "uncertified")
    ctrl.transition(task, "ACCEPTED", "task_accepted", {"accepted_by": accepted_by,
                                                        "binding": task["ctx"]["binding"]},
                    ctx=ctx, accepted_by=accepted_by, **common)


def apply_astra(ctrl: Any, task: dict[str, Any], *, policy: Policy, contract: dict[str, Any], vrow: dict[str, Any],
                review: dict[str, Any], call_id: str, review_id: str, record_review: Callable[[Any, bool], None],
                results: dict[str, dict[str, Any]], snapshot_dir: Path, sessions: dict[str, str],
                attempt_dir: Path) -> None:
    task_id = task["task_id"]
    purpose = task["ctx"].get("review_purpose")
    routine_id = task["ctx"].get("routine_review_id")

    def extra(conn: Any) -> None:
        if routine_id:
            routine = conn.execute("SELECT recommendation FROM reviews WHERE id=?", (routine_id,)).fetchone()
            if routine and routine["recommendation"] != review["recommendation"]:
                conn.execute(
                    "INSERT OR IGNORE INTO disagreements(id, task_id, routine_review_id, astra_review_id, cert_id, "
                    "summary_json, status, created_at) VALUES (?,?,?,?,?,?,?,?)",
                    (f"dis-{review_id}", task_id, routine_id, review_id,
                     task["ctx"].get("audit_cert_id") if purpose == "audit" else None,
                     json.dumps({"routine": routine["recommendation"], "astra": review["recommendation"],
                                 "purpose": purpose, "note": "disagreement is not ground truth; resolve against "
                                                             "source and evidence"}),
                     "unresolved", utc_now()))

    _record(ctrl, task, review, review_id, record_review, extra, contract=contract, vrow=vrow, role="astra_reviewer",
            call_id=call_id)
    results, _ = verification_results(ctrl, task_id, task["ctx"]["binding_hash"])
    ctx = {"sessions": sessions, "format_errors": DELETE, "correction_of": DELETE, "astra_review_id": review_id,
           "routine_review_id": DELETE,
           "user_answers": DELETE}
    common = {"consume_call": call_id, "format_retries_used": 0, "repairs_since_review": 0}
    if review["contract_amendment"] is not None:
        handle_amendment(ctrl, task, policy=policy, contract=contract, vrow=vrow, review=review, call_id=call_id,
                         attempt_dir=attempt_dir, ctx=ctx)
        return
    recommendation = review["recommendation"]
    if recommendation == "accept":
        assessment = compute_assessment(ctrl, task, policy, contract, vrow["contract_hash"], snapshot_dir)
        problems = violations(ctrl, task, policy, contract, vrow, review=review, role="astra_reviewer",
                              binding=task["ctx"]["binding"], results=results, tree_dir=snapshot_dir,
                              assessment=assessment)
        if not problems:
            accepted_by = f"astra_reviewer:{task['models']['astra_reviewer']['model']}"
            ctrl.transition(task, "ACCEPTED", "task_accepted", {"accepted_by": accepted_by, "purpose": purpose,
                                                                "binding": task["ctx"]["binding"]},
                            ctx=ctx, accepted_by=accepted_by, **common)
            return
        if any(p.startswith("stale") for p in problems):
            ctrl.transition(task, "VERIFYING", "acceptance_stale", {"violations": problems}, ctx=ctx, **common)
            return
        failed = [results[v] for v in sorted(required_spec_ids(contract)) if v in results
                  and results[v]["status"] != "passed" and results[v]["failure_class"] not in UNAVAILABLE_CLASSES]
        if failed:
            after_failure(ctrl, task, policy, source="review", findings=[verification_finding(r) for r in failed],
                          fingerprint=review_fingerprint(review), consume_call=call_id, ctx_updates=ctx,
                          extra_fields={"format_retries_used": 0})
            return
        ctrl.block(task, "infrastructure_failure", "Astra recommended accept but the acceptance gate refuses "
                   "(Astra cannot waive required evidence): " + "; ".join(problems), consume_call=call_id, ctx=ctx)
        return
    if recommendation == "repair" and purpose != "diagnostic":
        question = semantic_disagreement(ctrl, task, review, contract, routine_id, review_id)
        if question is not None:
            # Never offer a choice the controller would then refuse: if the acceptance gate already blocks an accept
            # beyond the overruled judgment, say why and offer only repair or amend.
            from ..decisions import _overruled_gate_problems
            refuses = _overruled_gate_problems(ctrl, task, question, astra_review=review)
            if refuses:
                question = {**question, "options": ["repair", "amend"], "accept_unavailable": refuses[:10],
                            "explain": {k: v for k, v in question["explain"].items() if k != "accept"}}
            choices = "repair or amend" if refuses else "accept, repair or amend"
            # A judgment call two reviewers split on is the user's, not another repair round's. hard=True: with the
            # recovery coordinator on, a reviewer question would otherwise be routed to Astra as director, and Astra
            # is one side of this disagreement.
            ctrl.block(task, "missing_user_decision",
                       "reviewers disagree on a judgment call: the routine reviewer accepted this candidate and Astra "
                       f"requests repair of {', '.join(question['requirement_ids']) or 'semantic findings'}. Choose "
                       f"{choices}." + (f" Accept is unavailable: {'; '.join(refuses[:3])}" if refuses else ""),
                       resume_state="ASTRA_REVIEWING", consume_call=call_id,
                       decision=("reviewer_disagreement", question), ctx=ctx, hard=True)
            return
    if recommendation == "repair":
        if purpose == "diagnostic":
            ctrl.transition(task, "BUILDING", "diagnostic_repair", {"findings": [f["id"] for f in review["findings"]]},
                            ctx={**ctx, "builder_mode": "repair",
                                 "diagnostic_fingerprint": task["ctx"].get("last_failure_fingerprint"),
                                 # Astra directed this repair: it is reviewed, not confirmed (triage.py).
                                 "fix_in_place": DELETE, "triage": DELETE}, **common)
            return
        triage.request(ctrl, task, policy, role="astra_reviewer", review=review, review_id=review_id,
                       call_id=call_id, fingerprint=review_fingerprint(review), ctx=ctx)
        return
    infra_only = (review["findings"] and not review["requested_decisions"]
                  and all(f["kind"] == "infrastructure" for f in review["findings"]))
    if recommendation == "blocked" and infra_only:
        # Once the operator fixes the infrastructure, the work must be re-run: resuming into Astra would only
        # re-review the same evidence gathered while the infrastructure was down, and block again.
        ctrl.block(task, "infrastructure_failure", "Astra: " + "; ".join(
            f["corrective_action"] for f in review["findings"])[:3000], resume_state="BUILDING",
            consume_call=call_id, ctx={**ctx, "builder_mode": "repair"})
        return
    question = {"recommendation": recommendation, "requested_decisions": review["requested_decisions"],
                "findings": review["findings"], "unverified_items": review["unverified_items"], "options": None}
    ctrl.block(task, "missing_user_decision", "Astra requires a user decision: "
               + ("; ".join(review["requested_decisions"]) or "see findings")[:2000],
               resume_state="ASTRA_REVIEWING", consume_call=call_id, decision=("astra_question", question), ctx=ctx)


def apply_oracle_review(ctrl: Any, task: dict[str, Any], *, role: str, oracles: dict[str, dict[str, Any]], policy: Policy, contract: dict[str, Any],
                        vrow: dict[str, Any], review: dict[str, Any], call_id: str, review_id: str,
                        record_review: Callable[[Any, bool], None], results: dict[str, dict[str, Any]],
                        snapshot_dir: Path, sessions: dict[str, str]) -> None:
    """A focused approval of materialized oracles. Approving tests never accepts the task: checks rerun first."""
    _record(ctrl, task, review, review_id, record_review, contract=contract, vrow=vrow, role=role, call_id=call_id)
    common = {"consume_call": call_id, "format_retries_used": 0}
    done = {"sessions": sessions, "format_errors": DELETE, "correction_of": DELETE}
    verdicts = {a["spec_id"]: a["verdict"] for a in review["evidence_assessments"] if a["subject"] == "oracle"}
    recommendation = review["recommendation"]
    # The question asked was whether each staged test enforces its prose oracle. When every requested oracle is
    # satisfied and the reviewer asks nothing of the user, the tests are approved, whatever the overall recommendation
    # says: five valid oracle reviews (2026-09-26..10-02) approved every oracle and still returned blocked or repair,
    # because checks and later reviews had not run yet, which is what approval is for. Anything else the reviewer
    # found is recorded above as an open finding and still blocks acceptance (gates.py).
    approved = bool(oracles) and all(verdicts.get(sid) == "satisfied" for sid in oracles)
    if recommendation == "accept" or (approved and not review["requested_decisions"]
                                       and review["contract_amendment"] is None):
        from ..readiness import writing

        if writing(task):  # readiness.py: the tests are approved before the product exists; build it now
            from .verifying import start_product_build

            start_product_build(ctrl, task, "oracle_approved",
                                {"specs": sorted(verdicts), "review_id": review_id,
                                 "reviewer_recommendation": recommendation, "test_first": True},
                                extra_ctx={"sessions": sessions}, **common)
            return
        ctrl.transition(task, "VERIFYING", "oracle_approved",
                        {"specs": sorted(verdicts), "review_id": review_id, "reviewer_recommendation": recommendation},
                        ctx={**done, "oracle_pending": DELETE}, **common)
        return
    if recommendation == "repair":
        # Audited like any review's findings (t-20261016-45f09209: a "your tests cannot fail" repair went to a full
        # round with a pre-edit diagnosis that was refused nine times). Not an acceptance path: accept=False.
        triage.request(ctrl, task, policy, role=role, review=review, review_id=review_id, call_id=call_id,
                       fingerprint=review_fingerprint(review), ctx={**done, "oracle_pending": DELETE}, accept=False)
        return
    reasons = [{"code": "oracle_approval_escalated", "source": role, "detail": f"{sid}: {verdicts.get(sid, 'none')}"}
               for sid in sorted(oracles)]
    if role == "routine_reviewer":
        ctrl.transition(task, "ASTRA_REVIEWING", "oracle_approval_escalated", {"specs": sorted(oracles)},
                        ctx={**done, "review_purpose": "oracle_approval", "astra_reasons": reasons}, **common)
        return
    question = {"recommendation": recommendation, "requested_decisions": review["requested_decisions"],
                "findings": review["findings"], "unverified_items": review["unverified_items"], "options": None}
    ctrl.block(task, "missing_user_decision", "Astra could not approve the materialized oracle: "
               + ("; ".join(review["requested_decisions"]) or "see findings")[:2000], resume_state="ASTRA_REVIEWING",
               consume_call=call_id, decision=("astra_question", question), ctx=done,
               failure={"kind": "oracle_approval", "specs": sorted(oracles)})
