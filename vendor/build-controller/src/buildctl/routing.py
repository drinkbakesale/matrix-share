"""Deterministic routing. Risk derives from policy, contract, and the actual candidate diff.

Agent-supplied labels can only raise scrutiny; nothing an agent writes lowers it.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import asdict, dataclass, field
from typing import Any

from .policy import Policy
from .store import Store
from .util import any_glob, glob_match


@dataclass
class Reason:
    code: str
    detail: str
    source: str

    def as_dict(self) -> dict[str, str]:
        return asdict(self)


@dataclass
class Assessment:
    task_class: str
    risk_tags: list[str]
    mandatory_reasons: list[Reason] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {"task_class": self.task_class, "risk_tags": self.risk_tags,
                "mandatory_reasons": [r.as_dict() for r in self.mandatory_reasons]}


def changed_lines(diff: str) -> str:
    return "\n".join(line[1:] for line in diff.splitlines()
                     if line[:1] in {"+", "-"} and not line.startswith(("+++", "---")))


def assess_candidate(policy: Policy, contract: dict[str, Any], changed: list[dict[str, Any]], diff: str,
                     builder_report: dict[str, Any] | None, pending_oracle_specs: list[str]) -> Assessment:
    """Recomputed from the full candidate diff every time; never reused from a prior candidate."""
    mandatory = set(policy["mandatory_astra_risk_tags"])
    tags: set[str] = set()
    reasons: list[Reason] = []

    def tag(name: str, code: str, detail: str, source: str) -> None:
        tags.add(name)
        if name in mandatory:
            reasons.append(Reason(code, f"{detail} -> {name}", source))

    for name in contract["risk_tags"]:
        tag(name, "contract_risk_tag", "contract declares risk tag", "contract")
    for entry in changed:
        for path in [entry["path"], *([entry["orig_path"]] if entry["orig_path"] else [])]:
            matched = False
            for rule in policy["path_rules"]:
                if glob_match(path, rule["glob"]):
                    matched = True
                    for name in rule["risk_tags"]:
                        tag(name, "policy_path_rule", f"{path} matches {rule['glob']}", "policy")
            if not any_glob(path, contract["expected_change_areas"]):
                reasons.append(Reason("unexpected_change_area", f"{path} outside expected_change_areas", "diff"))
            if not matched and not any_glob(path, policy["routine_path_globs"]):
                reasons.append(Reason("unclassified_path", f"{path} matches no policy classification", "diff"))
    text = changed_lines(diff)
    for rule in policy["content_rules"]:
        match = re.search(rule["pattern"], text)
        if match:
            for name in rule["risk_tags"]:
                tag(name, "diff_content_rule", f"changed line matches {match.group(0)!r}", "diff")
    for spec_id in pending_oracle_specs:
        reasons.append(Reason("oracle_materialization_review", f"{spec_id} oracle not yet approved", "contract"))
    for req in contract["requirements"]:
        if req["criticality"] == "required" and req["evidence_kind"] in {"semantic", "visual"}:
            reasons.append(Reason("judgment_evidence", f"{req['id']} requires {req['evidence_kind']} judgment",
                                  "contract"))
    if builder_report:
        for item in builder_report["design_deviations"]:
            reasons.append(Reason("builder_design_deviation", item[:300], "builder_report"))
        for item in builder_report["requested_decisions"]:
            reasons.append(Reason("builder_requested_decision", item[:300], "builder_report"))
    return Assessment("high_risk" if reasons else "routine", sorted(tags), reasons)


def audit_selected(policy: Policy, task_id: str) -> bool:
    """Deterministic in task id + policy salt, so restarting or retrying cannot avoid an audit."""
    digest = hashlib.sha256(f"{policy['audit']['salt']}:{task_id}".encode()).hexdigest()
    return int(digest[:8], 16) % 10000 < round(policy["audit"]["rate_percent"] * 100)


@dataclass
class CertStatus:
    active: bool
    cert_id: str | None
    reason: str


def certification_status(store: Store, *, reviewer_model: str, prompt_fingerprint: str, policy_hash: str,
                         task_class: str) -> CertStatus:
    import json

    rows = store.query("SELECT * FROM reviewer_certifications ORDER BY created_at DESC")
    if not rows:
        return CertStatus(False, None, "no reviewer certification recorded")
    problems = []
    for row in rows:
        mismatch = []
        if row["status"] != "active":
            mismatch.append(f"status {row['status']}")
        if row["reviewer_model"] != reviewer_model:
            mismatch.append(f"certified model {row['reviewer_model']} != configured {reviewer_model}")
        if row["prompt_fingerprint"] != prompt_fingerprint:
            mismatch.append("reviewer prompt/schema fingerprint changed")
        if row["policy_hash"] != policy_hash:
            mismatch.append("policy hash changed")
        if task_class not in json.loads(row["task_classes_json"]):
            mismatch.append(f"task class {task_class} not certified")
        if not mismatch:
            return CertStatus(True, row["cert_id"], "active certification matches")
        problems.append(f"{row['cert_id']}: {'; '.join(mismatch)}")
    return CertStatus(False, None, " | ".join(problems[:5]))


def route_after_verification(policy: Policy, assessment: Assessment) -> str:
    if assessment.mandatory_reasons and not policy["routine_review_before_mandatory_astra"]:
        return "ASTRA_REVIEWING"
    return "REVIEWING"


def routine_review_escalations(review: dict[str, Any]) -> list[Reason]:
    reasons = []
    if review["recommendation"] in {"escalate", "blocked"}:
        reasons.append(Reason("reviewer_recommendation", review["recommendation"], "routine_reviewer"))
    for finding in review["findings"]:
        if finding["kind"] in {"architecture", "semantic"}:
            reasons.append(Reason("reviewer_finding_kind", f"{finding['id']} is {finding['kind']}",
                                  "routine_reviewer"))
        if finding["origin"] == "contract_gap":
            # Only Astra may amend the contract; the routine reviewer's gap is a question for Astra, not a repair.
            reasons.append(Reason("contract_gap", f"{finding['id']}: {finding['corrective_action'][:240]}",
                                  "routine_reviewer"))
    for item in review["design_deviations"]:
        reasons.append(Reason("reviewer_design_deviation", item[:300], "routine_reviewer"))
    for item in review["requested_decisions"]:
        reasons.append(Reason("reviewer_requested_decision", item[:300], "routine_reviewer"))
    for row in review["requirement_findings"]:
        if row["status"] == "unverified":
            reasons.append(Reason("reviewer_unverified_requirement", row["requirement_id"], "routine_reviewer"))
    return reasons


def routine_accept_blockers(policy: Policy, assessment: Assessment, cert: CertStatus,
                            audit: bool) -> list[Reason]:
    """Why a valid routine approval may not accept on its own. Empty means eligible."""
    reasons = list(assessment.mandatory_reasons)
    if not policy.flag("mandatory_reasons_require_astra_acceptance", True):
        reasons.clear()  # operator chose routine-reviewer acceptance for high-risk tasks too
    if not policy["routine_auto_accept"]:
        reasons.append(Reason("shadow_mode", "policy routine_auto_accept=false", "policy"))
    if not cert.active:
        if policy.flag("routine_accept_requires_certification", True):
            reasons.append(Reason("certification_inactive", cert.reason, "certification"))
    if audit:
        reasons.append(Reason("audit_selected", "deterministic audit sample", "policy"))
    return reasons
