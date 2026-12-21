"""The severity auditor: a review's repair request is audited before it becomes another review round.

Builds were spending round after round on findings that kept getting smaller (2026-10-01..14: 7-38 findings per build,
almost all blocking, most of them "strengthen this test"). When a review asks for repair and policy `severity_triage`
is enabled, a fresh read-only call of the builder model (the diagnostic profile: a new session, Read/Grep/Glob, no
shell, scratch writes only) answers factual questions about each open blocking finding. It decides nothing: `tier`
derives structural / medium / small from those facts in code.

- Any structural finding: the repair takes the existing path (repairs.after_failure), unchanged.
- None structural: the builder fixes them in place. No review round is counted and no pre-edit diagnosis is required
  (diagnosis_gate.actionable). The frozen checks rerun on the fixed candidate; then a second fresh call confirms each
  item, and the build is accepted when every item is confirmed fixed and the acceptance gate holds with the
  raising review's verdicts carried to the new candidate (user decision 2026-10-15: non-structural fixes are accepted
  without another review). Anything short of that goes back to the reviewer, never to a silent accept.

What the auditor was shown and which findings it judged are persisted with the request (ctx.triage, ctx.fix_in_place)
and every tier is computed from the call's own stored output, so a replay after a crash decides the same (lesson L-003).
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from .calls import CONFIRM_FIX, TRIAGE, Prepared, run_agent
from .controller import DELETE
from .prompts import render
from .schemas import validation_errors
from .store import add_event
from .util import atomic_write_json, atomic_write_text, sha256_json, utc_now
from .workspace import git_text

DEFAULT_MAX_FILES = 5
DEFAULT_ROUNDS = 2
# Findings that are structural by kind or origin: no audit can make them a local fix.
STRUCTURAL_KINDS = {"architecture", "infrastructure"}
STRUCTURAL_FACTS = ("changes_public_interface", "changes_stored_data_or_schema", "changes_architecture_or_contract",
                    "core_behavior_broken", "risk_of_data_loss_security_or_money")


def settings(policy: Any) -> dict[str, int] | None:
    block = policy.data.get("severity_triage")
    if not block or not block.get("enabled"):
        return None
    return {"max_files": int(block.get("max_files", DEFAULT_MAX_FILES)),
            "rounds": int(block.get("fix_in_place_rounds", DEFAULT_ROUNDS)),
            "facts_from_review": int(bool(block.get("facts_from_review", True)))}


def review_facts(rows: list[dict[str, Any]], candidate: str | None) -> dict[str, dict[str, Any]] | None:
    """The reviewer's own repair_scope for every open blocking finding, or None when any one lacks it, or wrote it
    against an earlier candidate (a finding carried from an older review, or a reviewer that left it null): then the
    auditor's call answers them all, on the current snapshot."""
    from .schemas import REPAIR_SCOPE
    from jsonschema import Draft202012Validator

    facts = {}
    for row in rows:
        scope = row["body"].get("repair_scope")
        if row.get("last_candidate") != candidate or not isinstance(scope, dict) or list(Draft202012Validator(REPAIR_SCOPE).iter_errors(scope)):
            return None
        facts[row["finding_id"]] = scope
    return facts or None


def tier(facts: dict[str, Any], max_files: int) -> str:
    """structural / medium / small from the auditor's facts. The model never names a tier."""
    if (any(facts[k] for k in STRUCTURAL_FACTS) or facts["fix_scope"] == "multi_module"
            or facts["files_to_change"] > max_files):
        return "structural"
    if facts["fix_scope"] == "test_only" or facts["files_to_change"] <= 1:
        return "small"
    return "medium"


def rounds_key(accept: bool) -> str:
    """Oracle-approval fixes (accept False) have their own budget: spending the review fixes' rounds on test fixes
    sent the later review's repair down the full diagnosis path (fresh review of acf1585)."""
    return "fix_in_place_rounds" if accept else "oracle_fix_in_place_rounds"


def _ineligible(task: dict[str, Any], cfg: dict[str, int], rows: list[dict[str, Any]],
                accept: bool = True) -> str | None:
    if not rows:
        return "the review requested repair with no open blocking finding to audit"
    for row in rows:
        body = row["body"]
        if row["finding_id"].startswith("VF-"):
            return f"{row['finding_id']} is a failing check, not a review finding"
        if body.get("kind") in STRUCTURAL_KINDS or body.get("origin") == "contract_gap":
            return f"{row['finding_id']} is {body.get('kind')}/{body.get('origin')}: structural by kind"
    if int(task["ctx"].get(rounds_key(accept)) or 0) >= cfg["rounds"]:
        return f"the {cfg['rounds']} fix-in-place round(s) this build may take are used"
    return None


def request(ctrl: Any, task: dict[str, Any], policy: Any, *, role: str, review: dict[str, Any], review_id: str,
            call_id: str, fingerprint: str, ctx: dict[str, Any], accept: bool = True) -> bool:
    """Called where a review's repair recommendation used to go straight to repairs.after_failure. `accept` False
    (an oracle approval's findings): the fix still skips the diagnosis and the review round, but approving tests never
    accepts a task, so the fixed candidate is approved again and then reviewed as usual instead of confirmed."""
    from .convergence import at_ceiling, ceiling_triage_or_stop
    from .stages.repairs import after_failure

    if at_ceiling(ctrl, task, policy):  # one ceiling for every kind of repair round (convergence.py)
        return ceiling_triage_or_stop(ctrl, task, policy, why=f"the {role.replace('_', ' ')} still asks for repair",
                               consume_call=call_id, ctx=ctx)
    cfg = settings(policy)
    rows = ctrl.open_findings(task["task_id"], blocking_only=True)
    reason = None if cfg is None else _ineligible(task, cfg, rows, accept)
    if cfg is None or reason:
        def skipped(conn: Any) -> None:
            if reason:
                add_event(conn, task["task_id"], "severity_triage_skipped", {"review_id": review_id, "reason": reason},
                          key=f"triage_skipped:{call_id}")
        return after_failure(ctrl, task, policy, source="review", findings=[], fingerprint=fingerprint,
                             consume_call=call_id, before=skipped, ctx_updates=ctx,
                             extra_fields={"format_retries_used": 0})
    requirement_rows, assessments, companions = _review_set(ctrl, task, review, review_id)
    pending = {"review_id": review_id, "role": role, "fingerprint": fingerprint,
               "candidate": task["candidate_commit"],
               "findings": [{"finding_id": r["finding_id"], "body": r["body"]} for r in rows],
               "requirement_rows": requirement_rows, "evidence_assessments": assessments,
               "companion_reviews": companions, "accept": accept}
    facts = review_facts(rows, task["candidate_commit"]) if cfg["facts_from_review"] else None
    if facts is not None:
        # The reviewer answered the auditor's questions in the findings themselves: the tier is the same code over
        # the same facts, without another call.
        tiers = {fid: tier(f, cfg["max_files"]) for fid, f in facts.items()}
        return _decide(ctrl, task, policy, pending, tiers, call_id, source="review", ctx=ctx)
    return ctrl.transition(task, task["state"], "severity_triage_requested",
                           {"review_id": review_id, "findings": [r["finding_id"] for r in rows]},
                           consume_call=call_id, format_retries_used=0, ctx={**ctx, "triage": pending})


def _review_set(ctrl: Any, task: dict[str, Any], review: dict[str, Any], review_id: str
                ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    """The requirement rows and review-evidence verdicts of every valid review of this exact candidate binding, the
    raising review's first. A routine review and the Astra review it escalated to or requested evidence from judge
    one candidate between them: t-20261015-a158fd60's escalation review answered 5 of 12 requirements and its
    evidence review assessed V4 while the routine review had settled V3, so carrying the raising review alone refused
    both fixed candidates. Each requirement or spec takes its verdict from the newest review that gave one."""
    def evidence(parsed: dict[str, Any]) -> list[dict[str, Any]]:
        return [a for a in parsed.get("evidence_assessments", []) if a["subject"] == "review_evidence"]

    rows = {r["requirement_id"]: r for r in review["requirement_findings"]}
    assessed = {a["spec_id"]: a for a in evidence(review)}
    companions = []
    binding_hash = task["ctx"].get("binding_hash")
    for row in ctrl.store.query("SELECT id, result_path FROM reviews WHERE task_id=? AND candidate_commit=? AND "
                                "binding_hash=? AND valid=1 AND id<>? AND result_path IS NOT NULL "
                                "ORDER BY created_at DESC", (task["task_id"], task["candidate_commit"], binding_hash,
                                                             review_id)):
        path = Path(row["result_path"])
        if not path.is_file():
            continue
        stored = json.loads(path.read_text(encoding="utf-8"))
        parsed = stored.get("parsed", stored)
        used = False
        for r in parsed.get("requirement_findings", []):
            if r["requirement_id"] not in rows:
                rows[r["requirement_id"]], used = r, True
        for a in evidence(parsed):
            if a["spec_id"] not in assessed:
                assessed[a["spec_id"]], used = a, True
        if used:
            companions.append(row["id"])
    return list(rows.values()), list(assessed.values()), companions


def _packet(ctrl: Any, task: dict[str, Any], findings: list[dict[str, Any]]) -> list[str]:
    contract, _, architecture = ctrl.contract(task)
    data = [f"ARCHITECTURE:\n{architecture}",
            "CONTRACT REQUIREMENTS:\n" + json.dumps([{k: r.get(k) for k in ("id", "behavior", "criticality",
                                                                             "acceptance_rule")}
                                                     for r in contract["requirements"]], indent=1),
            "FINDINGS:\n" + json.dumps([f["body"] for f in findings], indent=1)]
    if task["ctx"].get("format_errors"):
        data.append("YOUR PREVIOUS OUTPUT WAS REJECTED BY THE CONTROLLER:\n" + "\n".join(task["ctx"]["format_errors"]))
    return data


def _ids_problems(listed: list[str], answered: list[str]) -> list[str]:
    problems = []
    if len(answered) != len(set(answered)):
        problems.append("a finding is answered more than once")
    if set(answered) != set(listed):
        problems.append(f"answer every listed finding and no other: listed {sorted(listed)}, answered "
                        f"{sorted(set(answered))}")
    return problems


def _rejected(ctrl: Any, task: dict[str, Any], call_id: str, errors: list[str], what: str) -> None:
    from .stages.common import format_retry

    if task["format_retries_used"] < ctrl.config.limits["format_retries"]:
        format_retry(ctrl, task, call_id, errors)
        return
    ctrl.block(task, "invalid_agent_output", f"the severity auditor's {what} (call {call_id}) was rejected after its "
               "correction: " + "; ".join(errors[:20]) + f". `buildctl resume {task['task_id']}` asks again.",
               consume_call=call_id, hard=True, ctx={"format_errors": DELETE, "correction_of": DELETE})


def _call(ctrl: Any, task: dict[str, Any], *, purpose: str, values: dict[str, str], data: list[str],
          readable: list[Path], ids: list[str], files: dict[str, str] | None, cancel_event: threading.Event) -> Any:
    def prepare(attempt_dir: Path) -> Prepared:
        out = attempt_dir / "audit_out"
        out.mkdir()
        for name, text in (files or {}).items():
            atomic_write_text(attempt_dir / name, text)
        rendered = {k: str(attempt_dir / v) if k.endswith("_path") and v in (files or {}) else v
                    for k, v in values.items()}
        return Prepared(render(purpose, {**rendered, "output_dir": str(out)}, "\n\n".join(data)), out,
                        readable=[*readable, attempt_dir], writable=[out],
                        context={"task_id": task["task_id"], "finding_ids": ids})

    return run_agent(ctrl, task, ctrl.policy(task), role="builder", purpose=purpose, profile="diagnostic",
                     prepare=prepare, cancel_event=cancel_event)


def run_triage(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event, snapshot_dir: Path) -> None:
    from .stages.common import check_call

    policy, pending = ctrl.policy(task), task["ctx"]["triage"]
    cfg = settings(policy) or {"max_files": DEFAULT_MAX_FILES, "rounds": DEFAULT_ROUNDS}
    ids = [f["finding_id"] for f in pending["findings"]]
    cdir = ctrl.paths(task["task_id"]).candidate(task["candidate_commit"])
    outcome = _call(ctrl, task, purpose=TRIAGE,
                    values={"task_id": task["task_id"], "snapshot_dir": str(snapshot_dir),
                            "diff_path": str(cdir / "diff.patch")},
                    data=_packet(ctrl, task, pending["findings"]), readable=[snapshot_dir, cdir], ids=ids, files=None,
                    cancel_event=cancel_event)
    result = check_call(ctrl, task, outcome)
    if result is None:
        return
    parsed = result.parsed
    errors = [result.parse_error] if result.parse_error else validation_errors("severity_triage", parsed)
    if not errors:
        errors = _ids_problems(ids, [a["finding_id"] for a in parsed["assessments"]])
    if errors:
        _rejected(ctrl, task, outcome.call_id, errors, "assessment")
        return
    facts = {a["finding_id"]: a for a in parsed["assessments"]}
    tiers = {fid: tier(facts[fid], cfg["max_files"]) for fid in ids}
    atomic_write_json(outcome.attempt_dir / "triage_outcome.json", {"tiers": tiers, "max_files": cfg["max_files"],
                                                                    "review_id": pending["review_id"]})
    _decide(ctrl, task, policy, pending, tiers, outcome.call_id, source="auditor", ctx={"triage": DELETE})


def _decide(ctrl: Any, task: dict[str, Any], policy: Any, pending: dict[str, Any], tiers: dict[str, str],
            call_id: str, *, source: str, ctx: dict[str, Any]) -> bool:
    """Any structural tier: the full repair path. Otherwise fix in place. `source` says whose facts the tiers came
    from: the auditor's call, or the reviewer's own repair_scope (then `call_id` is the review call)."""
    from .stages.repairs import after_failure

    payload = {"review_id": pending["review_id"], "call_id": call_id, "tiers": tiers, "facts_from": source}
    if any(t == "structural" for t in tiers.values()):
        def structural(conn: Any) -> None:
            add_event(conn, task["task_id"], "severity_triage_structural", payload, key=f"triage:{call_id}")
        return after_failure(ctrl, task, policy, source="review", findings=[], fingerprint=pending["fingerprint"],
                             consume_call=call_id, before=structural, ctx_updates=ctx,
                             extra_fields={"format_retries_used": 0})
    fix = {"review_id": pending["review_id"], "role": pending["role"], "from_candidate": pending["candidate"],
           "contract_hash": ctrl.contract(task)[1]["contract_hash"],
           "triage_call": call_id, "facts_from": source, "requirement_rows": pending["requirement_rows"],
           "evidence_assessments": pending["evidence_assessments"],
           "companion_reviews": pending.get("companion_reviews", []), "accept": pending.get("accept", True),
           "items": [{"finding_id": f["finding_id"], "tier": tiers[f["finding_id"]], "body": f["body"],
                      "requirement_ids": list(f["body"].get("requirement_ids") or [])} for f in pending["findings"]]}
    return ctrl.transition(task, "BUILDING", "fix_in_place_requested", payload, consume_call=call_id,
                           format_retries_used=0, repairs_since_review=0,
                           ctx={**ctx, "fix_in_place": fix, "builder_mode": "repair",
                                rounds_key(fix["accept"]): int(task["ctx"].get(rounds_key(fix["accept"])) or 0) + 1,
                                "last_failure_fingerprint": pending["fingerprint"], "format_errors": DELETE,
                                "correction_of": DELETE})


def fix_in_place_ids(task: dict[str, Any]) -> set[str]:
    return {i["finding_id"] for i in (task["ctx"].get("fix_in_place") or {}).get("items", [])}


def builder_section(task: dict[str, Any]) -> str | None:
    fix = task["ctx"].get("fix_in_place")
    if not fix:
        return None
    after = ("an auditor confirms each fix and the build is accepted without another review round"
             if fix.get("accept", True) else
             "the changed tests are approved again and the candidate is reviewed as usual; no repair round is counted")
    who = "the reviewer's own scope facts show" if fix.get("facts_from") == "review" else "an independent audit found"
    return (f"FIX IN PLACE: {who} none of these findings structural. Fix each one directly, as its "
            f"corrective_action says; no diagnosis is needed for them. After the frozen checks pass, {after}:\n"
            + json.dumps([{"finding_id": i["finding_id"], "tier": i["tier"]} for i in fix["items"]]))


def _back_to_review(ctrl: Any, task: dict[str, Any], call_id: str, event: str, detail: dict[str, Any],
                    astra: bool) -> None:
    reason = {"code": event, "source": "controller", "detail": json.dumps(detail)[:1500]}
    ctrl.transition(task, "ASTRA_REVIEWING" if astra else "REVIEWING", event, detail, consume_call=call_id,
                    format_retries_used=0,
                    ctx={"fix_in_place": DELETE, "review_purpose": "mandatory_review" if astra else "routine_review",
                         "astra_reasons": [reason] if astra else [], "format_errors": DELETE, "correction_of": DELETE})


def _carried_evidence(task: dict[str, Any], contract: dict[str, Any], fix: dict[str, Any], call_id: str,
                      binding: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """The raising review's evidence verdicts, carried to the fixed candidate: a satisfied verdict, or one whose
    requirements a confirmed fix-in-place item addressed. Anything else cannot be carried."""
    specs = {s["id"]: s for s in contract["verification_specs"]}
    fixed_reqs = {r for i in fix["items"] for r in i["requirement_ids"]}
    carried, problems = {}, []
    now = utc_now()
    for item in fix["evidence_assessments"]:
        spec = specs.get(item["spec_id"])
        if spec is None:
            continue
        if item["verdict"] != "satisfied" and not set(spec["requirement_ids"]) & fixed_reqs:
            problems.append(f"review evidence {item['spec_id']} was {item['verdict']} and no fixed item addresses it")
            continue
        carried[item["spec_id"]] = {
            "schema_version": 1, "verification_id": item["spec_id"], "kind": "review_evidence",
            "requirement_ids": spec["requirement_ids"], "binding_tuple": binding,
            "producer": {"role": fix["role"], "model": task["models"][fix["role"]]["model"],
                         "review_id": fix["review_id"], "carried_by": call_id},
            "status": "passed", "failure_class": None,
            "detail": f"carried from {fix['review_id']} ({item['verdict']}) after fix-in-place confirmed by {call_id}",
            "criteria": item["criteria"], "evidence_refs": item["evidence_refs"], "command_argv": [],
            "collected_test_ids": [], "executed_test_ids": [], "skipped_test_ids": [], "failed_test_ids": [],
            "assertion_results": [], "output_truncated": False, "stdout_artifact": None, "stderr_artifact": None,
            "report_artifact": None, "started_at": now, "duration": 0.0}
    return carried, problems


def run_confirm(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event, snapshot_dir: Path) -> None:
    from .gates import violations
    from .prompts import prompt_fingerprint
    from .routing import audit_selected, certification_status
    from .stages.assess import compute_assessment, verification_results
    from .stages.common import check_call

    policy, fix = ctrl.policy(task), task["ctx"]["fix_in_place"]
    task_id, commit = task["task_id"], task["candidate_commit"]
    ids = [i["finding_id"] for i in fix["items"]]
    fix_diff = git_text(["diff", fix["from_candidate"], commit], task["repo_path"]) + "\n"
    outcome = _call(ctrl, task, purpose=CONFIRM_FIX,
                    values={"task_id": task_id, "snapshot_dir": str(snapshot_dir), "fix_diff_path": "fix.diff"},
                    data=_packet(ctrl, task, [{"body": i["body"]} for i in fix["items"]]), readable=[snapshot_dir],
                    ids=ids, files={"fix.diff": fix_diff}, cancel_event=cancel_event)
    result = check_call(ctrl, task, outcome)
    if result is None:
        return
    call_id, parsed = outcome.call_id, result.parsed
    errors = [result.parse_error] if result.parse_error else validation_errors("fix_confirmation", parsed)
    if not errors:
        errors = _ids_problems(ids, [i["finding_id"] for i in parsed["items"]])
    if errors:
        _rejected(ctrl, task, call_id, errors, "confirmation")
        return
    fixed = {i["finding_id"]: i["fixed"] for i in parsed["items"]}
    astra = fix["role"] == "astra_reviewer"
    # Every item, whatever its tier: an unconfirmed fix may never verify a requirement or carry evidence (fresh review
    # H1). The tier decides only whether a finding is fixed in place at all.
    unconfirmed = sorted(i["finding_id"] for i in fix["items"] if not fixed[i["finding_id"]])
    if unconfirmed:
        _back_to_review(ctrl, task, call_id, "fix_in_place_unconfirmed", {"unconfirmed": unconfirmed}, astra)
        return
    contract, vrow, _ = ctrl.contract(task)
    if vrow["contract_hash"] != fix["contract_hash"]:
        _back_to_review(ctrl, task, call_id, "fix_in_place_not_acceptable",
                        {"violations": ["the contract changed since the findings were audited"]}, astra)
        return
    binding = task["ctx"]["binding"]
    carried, problems = _carried_evidence(task, contract, fix, call_id, binding)
    fixed_reqs = {r for i in fix["items"] for r in i["requirement_ids"]}
    rows = [{**r, "status": "verified", "explanation": f"fixed in place: {r['explanation']}"[:4000]}
            if r["status"] == "defect" and r["requirement_id"] in fixed_reqs else r for r in fix["requirement_rows"]]
    results, _ = verification_results(ctrl, task_id, task["ctx"]["binding_hash"])
    assessment = compute_assessment(ctrl, task, policy, contract, vrow["contract_hash"], snapshot_dir)
    cert = audit = None
    if not astra:
        cert = certification_status(ctrl.store, reviewer_model=task["models"]["routine_reviewer"]["model"],
                                    prompt_fingerprint=prompt_fingerprint("routine_reviewer"),
                                    policy_hash=task["policy_hash"], task_class=assessment.task_class)
        audit = audit_selected(policy, task_id)
    gate = violations(ctrl, task, policy, contract, vrow, review={"binding": binding, "requirement_findings": rows},
                      role=fix["role"], binding=binding, results={**results, **carried}, tree_dir=snapshot_dir,
                      assessment=assessment, cert=cert, audit=bool(audit))
    # The listed findings are still open until this acceptance resolves them; any other open blocker still blocks.
    others = sorted(f["finding_id"] for f in ctrl.open_findings(task_id, blocking_only=True)
                    if f["finding_id"] not in set(ids))
    problems += [p for p in gate if not p.startswith("open blocking findings:")]
    if others:
        problems.append(f"open blocking findings beyond the fixed items: {others}")
    if any(p.startswith("stale") for p in problems):
        ctrl.transition(task, "VERIFYING", "acceptance_stale", {"violations": problems}, consume_call=call_id,
                        format_retries_used=0)
        return
    if problems:
        needs_astra = astra or any(p.startswith("Astra review required") for p in problems)
        _back_to_review(ctrl, task, call_id, "fix_in_place_not_acceptable", {"violations": problems[:20]},
                        needs_astra)
        return
    model = task["models"][fix["role"]]["model"]
    accepted_by = f"fix_in_place:{fix['role']}:{model} review={fix['review_id']} confirmed={call_id}"
    if fix.get("companion_reviews"):
        # Rows or verdicts the raising review left out came from these reviews of the same candidate (_review_set).
        accepted_by += f" with={','.join(fix['companion_reviews'])}"

    def persist(conn: Any) -> None:
        ctrl.resolve_findings(conn, task_id, ids, commit)
        cdir = ctrl.paths(task_id).candidate(commit) / "review_evidence" / f"fip-{call_id}"
        for spec_id, body in carried.items():
            path = cdir / f"{spec_id}.json"
            digest = atomic_write_json(path, body)
            conn.execute("INSERT OR IGNORE INTO verifications(id, task_id, verification_id, candidate_commit, "
                         "binding_hash, binding_json, status, failure_class, result_path, result_hash, started_at, "
                         "finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                         (f"ver-fip-{call_id}-{spec_id}", task_id, spec_id, commit, task["ctx"]["binding_hash"],
                          json.dumps(binding), "passed", None, str(path), digest, body["started_at"],
                          body["started_at"]))
        from .episodes import observe

        observe(conn, task_id, {f"finding_resolved:{fid}" for fid in ids})

    ctrl.transition(task, "ACCEPTED", "task_accepted",
                    {"accepted_by": accepted_by, "purpose": "fix_in_place", "binding": binding,
                     "fixed": {i["finding_id"]: i["tier"] for i in fix["items"]},
                     "confirmed": fixed, "carried_evidence": sorted(carried), "requirement_rows": sha256_json(rows),
                     "companion_reviews": fix.get("companion_reviews", [])},
                    consume_call=call_id, before=persist, accepted_by=accepted_by, format_retries_used=0,
                    ctx={"fix_in_place": DELETE})
