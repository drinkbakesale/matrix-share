"""Validation of agent outputs that could authorize progress. Structure is not truth."""

from __future__ import annotations

from typing import Any

from .contracts import required_ids
from .evidence import EvidenceIndex
from .schemas import validation_errors


def validate_builder_report(report: Any, *, task_id: str, contract_hash: str) -> list[str]:
    errors = validation_errors("builder_report", report)
    if errors:
        return errors
    if report["task_id"] != task_id:
        errors.append(f"builder report task_id {report['task_id']!r} != {task_id!r}")
    if report["contract_hash"] != contract_hash:
        errors.append("builder report is bound to a different contract hash")
    return errors


# Reviews that answer one question (a builder's design question, an escalated point, a diagnostic, a user's answer, a
# gate violation). They owe rows only for the requirements they actually assessed, unless they recommend accept:
# acceptance always needs every required requirement verified. A row the reviewer did not write is never filled in.
# (2026-09-26..10-02: Astra's design_question and escalation reviews were rejected for omitting 8 and 11 rows they had
# not been asked about.)
FOCUSED_PURPOSES = {"design_question", "escalation", "diagnostic", "user_answer", "gate_violation"}


def cited(what: str, ref: str, index: EvidenceIndex, known_findings: set[str]) -> str | None:
    """The validation error for a reference that does not exist, saying what is wrong with it."""
    problem = index.problem(ref, known_findings)
    return None if problem is None else f"{what} cites nonexistent evidence {ref!r}: it {problem}"


def validate_review(review: Any, *, role: str, task_id: str, binding: dict[str, Any],
                    contract: dict[str, Any], index: EvidenceIndex, outstanding_blocking: set[str],
                    known_findings: set[str], purpose: str = "routine_review",
                    evidence_expected: set[str] | None = None, oracles_expected: dict[str, str] | None = None,
                    settled: dict[str, dict[str, Any]] | None = None,
                    adjudicated: dict[str, dict[str, Any]] | None = None) -> list[str]:
    """`evidence_expected`: review_evidence spec ids this reviewer must assess. `oracles_expected`: materialized oracle
    spec id -> files hash awaiting approval (an oracle_approval review assesses only those, not the whole task).
    `settled`: requirement id -> {"commit", "changed"} for requirements this role already verified under this contract,
    with the files changed since that candidate. `adjudicated`: finding id -> {"requirement_ids", "files", "commit",
    "changed"} for findings this role itself declared resolved (see `_binding_errors`)."""
    errors = validation_errors("review_result", review)
    if errors:
        return errors
    errors = _assessment_errors(review, contract, index, known_findings, purpose, evidence_expected or set(),
                                oracles_expected or {})
    if purpose == "oracle_approval":
        return errors + _oracle_review_errors(review, task_id, binding, known_findings)
    errors += _identity_errors(review, task_id, binding)

    all_ids = {r["id"] for r in contract["requirements"]}
    required = set(required_ids(contract))
    seen: set[str] = set()
    for row in review["requirement_findings"]:
        rid = row["requirement_id"]
        if rid in seen:
            errors.append(f"duplicate requirement row {rid}")
        seen.add(rid)
        if rid not in all_ids:
            errors.append(f"unknown requirement id {rid}")
        if row["status"] == "verified" and not row["evidence_refs"]:
            errors.append(f"requirement {rid} marked verified without evidence references")
        if row["status"] == "not_applicable" and rid in required:
            errors.append(f"required requirement {rid} marked not_applicable; that needs a contract revision")
        for ref in row["evidence_refs"]:
            error = cited(f"requirement {rid}", ref, index, known_findings)
            if error:
                errors.append(error)
    if purpose not in FOCUSED_PURPOSES or review["recommendation"] == "accept":
        for rid in sorted(required - seen):
            errors.append(f"missing row for required requirement {rid}")

    finding_ids: set[str] = set()
    for finding in review["findings"]:
        if finding["id"] in finding_ids:
            errors.append(f"duplicate finding id {finding['id']}")
        finding_ids.add(finding["id"])
        for ref in finding["evidence_refs"]:
            error = cited(f"finding {finding['id']}", ref, index, known_findings)
            if error:
                errors.append(error)
    resolved = set(review["resolved_finding_ids"])
    for fid in sorted(resolved - known_findings):
        errors.append(f"resolved_finding_ids contains unknown finding {fid}")
    for fid in sorted(resolved & finding_ids):
        errors.append(f"finding {fid} is both reported and resolved")
    for fid in sorted(outstanding_blocking - finding_ids - resolved):
        errors.append(f"outstanding blocking finding {fid} neither re-reported nor resolved")

    if review["contract_amendment"] is not None and role != "astra_reviewer":
        errors.append("only Astra may propose a contract amendment")
    errors += _binding_errors(review, role, contract, outstanding_blocking, settled or {}, adjudicated or {})

    blocking = [f["id"] for f in review["findings"] if f["severity"] == "blocking"]
    if review["recommendation"] == "accept":
        not_verified = sorted(r["requirement_id"] for r in review["requirement_findings"]
                              if r["requirement_id"] in required and r["status"] != "verified")
        if not_verified:
            errors.append(f"inconsistent: accept with required requirements not verified: {not_verified}")
        if blocking:
            errors.append(f"inconsistent: accept with blocking findings {blocking}")
        for field in ("unverified_items", "requested_decisions", "design_deviations"):
            if review[field]:
                errors.append(f"inconsistent: accept with non-empty {field}")
        if review["contract_amendment"] is not None:
            errors.append("inconsistent: accept while proposing a contract amendment")
    if review["recommendation"] == "repair":
        defects = [r for r in review["requirement_findings"] if r["status"] == "defect"]
        if not blocking and not defects and review["contract_amendment"] is None:
            errors.append("repair recommended without a blocking finding or defect row")
    return errors


#: Impacts that may block a build. Everything else is a note in the report (user decision, 2026-11-05).
BLOCKING_IMPACTS = {"critical", "major"}


def apply_materiality(review: Any) -> tuple[Any, list[str]]:
    """Only findings that break what the user asked for may block. A blocking finding the reviewer itself rated minor
    or note becomes nonblocking (recorded, never sent to the builder), instead of the review being refused and asked
    again. When that leaves a repair with nothing to repair and the review otherwise accepts, it is an accept.

    2026-10-20..11-05: 196 of 202 findings were blocking, 98 of them test gaps; builds ran 4-5 review-repair rounds
    on edge cases (t-20261021-d650f4a7 A5-1: "core behavior is not broken"). Findings without an impact (reviews
    stored before this rule) are left as they were."""
    if not isinstance(review, dict) or not isinstance(review.get("findings"), list):
        return review, []
    changes: list[str] = []
    findings = []
    for f in review["findings"]:
        if (isinstance(f, dict) and f.get("severity") == "blocking" and f.get("impact") is not None
                and f.get("impact") not in BLOCKING_IMPACTS):
            changes.append(f"{f.get('id')}: {f.get('impact')} impact, recorded as nonblocking")
            f = {**f, "severity": "nonblocking", "repair_scope": None}
        findings.append(f)
    if not changes:
        return review, []
    out = {**review, "findings": findings}
    still_blocking = any(isinstance(f, dict) and f.get("severity") == "blocking" for f in findings)
    rows = out.get("requirement_findings") or []
    if (out.get("recommendation") == "repair" and not still_blocking and out.get("contract_amendment") is None
            and rows and all(isinstance(r, dict) and r.get("status") in {"verified", "not_applicable"} for r in rows)
            and not any(out.get(k) for k in ("unverified_items", "requested_decisions", "design_deviations"))
            and not any(isinstance(a, dict) and a.get("verdict") == "not_satisfied"
                        for a in out.get("evidence_assessments") or [])):
        out["recommendation"] = "accept"
        changes.append("repair with only minor/note findings left: accept, the findings go to the report")
    return out, changes


def location_file(location: str) -> str:
    """`src/a.py:L10-L20`, `file:src/a.py`, `src/a.py` -> `src/a.py`."""
    text = location.strip()
    if text.startswith("file:"):
        text = text[5:]
    return text.split(":", 1)[0].strip()


def late_discoveries(review: dict[str, Any], still_open: set[str], settled: dict[str, dict[str, Any]]) -> list[str]:
    """New blocking findings on requirements this role had verified that cite no file changed since: defects found
    late in code that did not change. They are legitimate (an earlier approval is not proof) and are counted, so a
    reviewer that keeps finding them is visible."""
    out = []
    for f in review["findings"]:
        rids = f["requirement_ids"]
        if (f["severity"] == "blocking" and f["kind"] != "infrastructure" and f["id"] not in still_open and rids
                and all(r in settled for r in rids)):
            changed = set().union(*(settled[r]["changed"] for r in rids))
            if not {location_file(loc) for loc in f["source_locations"]} & changed:
                out.append(f["id"])
    return out


def _binding_errors(review: dict[str, Any], role: str, contract: dict[str, Any], still_open: set[str],
                    settled: dict[str, dict[str, Any]], adjudicated: dict[str, dict[str, Any]]) -> list[str]:
    """Findings are bound to the frozen contract, and an objection this reviewer already closed stays closed.

    A blocking finding must name the required requirements it breaks; an improvement outside the contract is a
    nonblocking follow_up; a contract that is itself inadequate is Astra's to amend.

    Two cases the earlier rule conflated are now separate. (1) A defect newly found in code that did not change is
    admissible: it must cite evidence, and it is recorded as a late discovery. The earlier rule rejected every new
    blocking finding on a verified requirement that cited no changed file, which refused real defects
    (t-20260930-48fe33f6: a calendar-sharing bug in an unchanged file) and taught the reviewer to withdraw the
    observation to get its review accepted. (2) The same objection again is not: a new blocking finding with the
    requirements and locations of a finding this role itself declared resolved, where none of those files changed
    since, repeats a closed decision without new evidence. Reusing the resolved finding's id is the same thing.
    Re-litigating settled work is what kept reviews from converging (2026-09-28 records: t-20260917-123e456a, 26
    reviews over 7 candidates)."""
    errors = []
    required = set(required_ids(contract))
    all_ids = {r["id"] for r in contract["requirements"]}
    for f in review["findings"]:
        fid, origin, rids = f["id"], f["origin"], f["requirement_ids"]
        for rid in rids:
            if rid not in all_ids:
                errors.append(f"finding {fid} names unknown requirement {rid}")
        if f["kind"] == "infrastructure":
            continue  # routed to the operator, not to the builder; not a requirement verdict
        blocking = f["severity"] == "blocking"
        if origin == "follow_up" and blocking:
            errors.append(f"finding {fid} is a follow_up (outside the contract) and cannot be blocking; make it "
                          "nonblocking, or name the required requirement it violates")
        if origin == "contract_gap" and blocking:
            if role != "astra_reviewer":
                errors.append(f"finding {fid}: only Astra may block on a contract gap; report it nonblocking and it "
                              "escalates to Astra")
            elif review["contract_amendment"] is None:
                errors.append(f"finding {fid}: a blocking contract_gap needs a contract_amendment that closes it")
        if blocking and origin in {"requirement_violation", "regression"}:
            if not rids:
                errors.append(f"blocking finding {fid} names no requirement; bind it to the required requirement it "
                              "violates, or make it a nonblocking follow_up")
            elif not set(rids) & required:
                errors.append(f"blocking finding {fid} names only optional requirements {sorted(rids)}")
        if not blocking or fid in still_open:
            continue
        files = {location_file(loc) for loc in f["source_locations"]}
        repeated = next((aid for aid, a in sorted(adjudicated.items()) if not a["changed"] and (
            aid == fid or (rids and set(rids) == set(a["requirement_ids"]) and files and files <= set(a["files"])))),
            None)
        if repeated is not None:
            closed = adjudicated[repeated]
            errors.append(f"new blocking finding {fid} repeats {repeated}, which you declared resolved at "
                          f"{closed['commit'][:12]}: the same requirements ({sorted(closed['requirement_ids'])}) and "
                          f"locations ({sorted(closed['files'])[:10]}), none changed since. Report it only with new "
                          "evidence: cite a location or behavior that finding did not cover")
        elif rids and all(r in settled for r in rids) and not f["evidence_refs"] and not files & set().union(
                *(settled[r]["changed"] for r in rids)):
            since = ", ".join(f"{r} at {settled[r]['commit'][:12]}" for r in rids)
            errors.append(f"new blocking finding {fid} is on requirements you verified earlier ({since}) in files "
                          "unchanged since, and cites no evidence; a defect found late needs evidence_refs showing it")
    return errors


def _identity_errors(review: dict[str, Any], task_id: str, binding: dict[str, Any]) -> list[str]:
    errors = []
    if review["task_id"] != task_id:
        errors.append(f"review task_id {review['task_id']!r} != {task_id!r}")
    if review["binding"] != binding:
        stale = sorted(k for k in binding if review["binding"].get(k) != binding[k])
        errors.append(f"review binding is stale or mismatched in: {', '.join(stale)}")
    return errors


def _assessment_errors(review: dict[str, Any], contract: dict[str, Any], index: EvidenceIndex, known: set[str],
                       purpose: str, evidence_expected: set[str], oracles_expected: dict[str, str]) -> list[str]:
    """Evidence produced during review must be the evidence this reviewer was asked for, cite real artifacts, and be
    internally consistent. The controller never fills in a missing assessment."""
    errors: list[str] = []
    specs = {s["id"]: s for s in contract["verification_specs"]}
    seen: set[tuple[str, str]] = set()
    for item in review["evidence_assessments"]:
        key, sid = (item["spec_id"], item["subject"]), item["spec_id"]
        if key in seen:
            errors.append(f"duplicate evidence assessment {sid} ({item['subject']})")
        seen.add(key)
        spec = specs.get(sid)
        if item["subject"] == "oracle":
            if sid not in oracles_expected:
                errors.append(f"oracle assessment {sid} was not requested: no materialized oracle awaits approval")
            elif item["files_hash"] != oracles_expected[sid]:
                errors.append(f"oracle assessment {sid} names files hash {item['files_hash']!r}, but the staged oracle "
                              f"is {oracles_expected[sid]}")
        elif spec is None or spec["kind"] != "review_evidence":
            errors.append(f"evidence assessment {sid} does not name a review_evidence verification")
        elif sid not in evidence_expected:
            errors.append(f"evidence assessment {sid} is assigned to another reviewer")
        refs = [*item["evidence_refs"], *(r for c in item["criteria"] for r in c["evidence_refs"])]
        for ref in refs:
            error = cited(f"evidence assessment {sid}", ref, index, known)
            if error:
                errors.append(error)
        if item["verdict"] == "satisfied":
            if not item["evidence_refs"]:
                errors.append(f"evidence assessment {sid} is satisfied without evidence references")
            if any(c["status"] != "met" for c in item["criteria"]):
                errors.append(f"inconsistent: evidence assessment {sid} is satisfied with unmet criteria")
    verdicts = {item["spec_id"]: item["verdict"] for item in review["evidence_assessments"]}
    blocking = [f for f in review["findings"] if f["severity"] == "blocking"]
    if review["recommendation"] == "accept":
        required = set(required_ids(contract))
        wanted = (set(oracles_expected) if purpose == "oracle_approval" else
                  {sid for sid in evidence_expected if sid in specs and required & set(specs[sid]["requirement_ids"])})
        for sid in sorted(wanted):
            if verdicts.get(sid) != "satisfied":
                errors.append(f"inconsistent: accept without a satisfied assessment for {sid}")
    if any(v == "not_satisfied" for v in verdicts.values()) and review["recommendation"] == "repair" and not blocking:
        errors.append("an unsatisfied evidence assessment needs a blocking finding the builder can act on")
    return errors


def _oracle_review_errors(review: dict[str, Any], task_id: str, binding: dict[str, Any], known: set[str]) -> list[str]:
    """An oracle approval judges test files against prose, not the task: no requirement rows are required."""
    errors = _identity_errors(review, task_id, binding)
    if review["contract_amendment"] is not None and review["recommendation"] == "accept":
        errors.append("inconsistent: oracle approval while proposing a contract amendment")
    unknown = sorted(set(review["resolved_finding_ids"]) - known)
    if unknown:
        errors.append(f"resolved_finding_ids contains unknown findings {unknown}")
    if review["recommendation"] == "repair" and not any(f["severity"] == "blocking" for f in review["findings"]):
        errors.append("repair recommended without a blocking finding naming what the test must change")
    return errors
