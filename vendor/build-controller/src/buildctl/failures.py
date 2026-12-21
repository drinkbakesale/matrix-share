"""Typed failures: what obstructs a build, which component it obstructs, and who can repair it.

Routing on prose ("infrastructure failure: ...") sent a missing review, a provider timeout and a broken lockfile to the
same builder repair. A failure here carries its kind, the component it obstructs, a normalized cause and a suspected
owner. Its incident key (kind family + component) identifies the obstruction across changed error strings, new
candidates, contract versions, policy rebinds and worker restarts; raw details are kept separately as an artifact.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from typing import Any

from .util import sha256_json

# Kinds (audit plan D). provider_unavailable parks the task; it never becomes a recovery cycle.
KINDS = {
    "provider_transport", "provider_unavailable", "uncertain_execution", "malformed_result", "invalid_bundle",
    "environment_setup", "oracle_harness", "product_defect", "missing_context", "requirement_conflict", "capacity",
    "integrity", "controller_error", "unknown",
}
# Who acts first. `director` is Astra's recovery direction; `operator` is Terra's scoped micro-repair.
OWNERS = {"controller", "operator", "builder", "original_role", "director", "dependency"}
PARKING_KINDS = {"provider_unavailable"}
# Kinds only Astra can direct: Terra has no authority over requirements, evidence methods, context or spending.
DIRECTOR_FIRST = {"requirement_conflict", "missing_context", "capacity"}

_VOLATILE = [
    (re.compile(r"call-[0-9a-f]{12}"), "call-*"), (re.compile(r"\b[0-9a-f]{12,64}\b"), "<hex>"),
    (re.compile(r"sha256:<hex>"), "<hash>"), (re.compile(r"/(?:[\w.@+-]+/)+[\w.@+-]*"), "<path>"),
    (re.compile(r"\b\d+(?:\.\d+)?s\b"), "<n>s"), (re.compile(r"\b\d+\b"), "<n>"), (re.compile(r"\s+"), " "),
]


def normalize(cause: str) -> str:
    """The stable part of a cause: ids, hashes, paths, counts and durations removed."""
    text = cause.lower()
    for pattern, replacement in _VOLATILE:
        text = pattern.sub(replacement, text)
    return text.strip()[:300]


@dataclass
class Failure:
    kind: str
    component: str
    cause: str
    detail: str
    source_stage: str
    owner: str
    confidence: str = "high"
    raw: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.kind not in KINDS:
            raise ValueError(f"unknown failure kind {self.kind}")
        if self.owner not in OWNERS:
            raise ValueError(f"unknown failure owner {self.owner}")

    @property
    def incident_key(self) -> str:
        """One obstruction per component. A changed manifestation of it is the same incident."""
        return self.component

    @property
    def signature(self) -> str:
        return sha256_json({"kind": self.kind, "component": self.component, "cause": normalize(self.cause)})

    def as_dict(self) -> dict[str, Any]:
        return {**asdict(self), "incident_key": self.incident_key, "signature": self.signature}


ROLE_OF_STAGE = {"PLANNING": "architect", "BUILDING": "builder", "REVIEWING": "routine_reviewer",
                 "ASTRA_REVIEWING": "astra_reviewer"}


def classify_block(task: dict[str, Any], reason: str, detail: str, facts: dict[str, Any] | None,
                   decision: tuple[str, dict[str, Any]] | None) -> Failure:
    """Turn a stop request (legacy blocked reason + structured facts) into a typed failure."""
    facts = dict(facts or {})
    stage = task["state"]
    kind = facts.get("kind")
    role = facts.get("role") or ROLE_OF_STAGE.get(stage, stage.lower())
    if reason == "missing_user_decision":
        question_kind = decision[0] if decision else ""
        if question_kind == "planning_questions":
            return Failure("missing_context", "context", "planner needs information", detail, stage, "director", raw=facts)
        if question_kind == "amendment_approval":
            return Failure("requirement_conflict", "requirement", "amendment changes a user requirement", detail, stage,
                           "director", raw={**facts, "decision": decision[1] if decision else None})
        return Failure("requirement_conflict", "decision", "reviewer requested a decision", detail, stage, "director",
                       raw={**facts, "decision": decision[1] if decision else None})
    if reason == "budget_exhausted":
        return Failure("capacity", "capacity", facts.get("budget_kind") or detail, detail, stage, "director", raw=facts)
    if reason == "unavailable_provider":
        return Failure("provider_unavailable", f"dependency:{role}", "provider unavailable", detail, stage,
                       "dependency", raw=facts)
    if reason == "permission_denied":
        return Failure("provider_unavailable", f"dependency:{role}", "permission denied", detail, stage, "dependency",
                       raw=facts)
    if reason == "invalid_agent_output":
        if stage == "PLANNING":
            return Failure("invalid_bundle", "bundle", "planning bundle rejected", detail, stage, "operator", raw=facts)
        return Failure("malformed_result", f"output:{role}", "output rejected by validation", detail, stage,
                       "operator", raw=facts)
    if reason == "repair_limit":
        return Failure("product_defect", "product", "repairs did not converge", detail, stage, "director", raw=facts)
    # infrastructure_failure: the structured facts say which.
    if kind == "timeout" or kind == "uncertain":
        return Failure("uncertain_execution", f"call:{role}", f"call {kind}", detail, stage, "controller", raw=facts)
    if kind == "provider_error":
        return Failure("provider_transport", f"call:{role}", facts.get("error_kind") or "provider error", detail, stage,
                       "controller", raw=facts)
    if kind == "environment_setup":
        profiles = ",".join(sorted(facts.get("profiles") or [])) or "default"
        return Failure("environment_setup", f"setup:{profiles}", facts.get("cause") or "dependency setup failed",
                       detail, stage, "operator", raw=facts)
    if kind == "evidence_unavailable":
        results = facts.get("results") or []
        spec = ",".join(sorted(r["verification_id"] for r in results)) or "unknown"
        manual = all(r.get("failure_class") == "manual_evidence_not_available" for r in results)
        cause = "manual evidence cannot be produced by the controller" if manual else \
            "; ".join(sorted({str(r.get("failure_class")) for r in results}))
        # A manual spec is a contract evidence-method defect only Astra can amend; an unavailable profile is operational.
        return Failure("oracle_harness", f"spec:{spec}", cause, detail, stage, "director" if manual else "operator",
                       raw={"results": [{k: r.get(k) for k in ("verification_id", "failure_class", "requirement_ids",
                                                               "detail")} for r in results]})
    if kind == "external_job":
        from .external_jobs import JOB_UNCERTAIN, QUEUE_UNAVAILABLE

        results = facts.get("results") or []
        spec = ",".join(sorted(r["verification_id"] for r in results)) or "unknown"
        classes = {r.get("failure_class") for r in results}
        raw = {"results": [{k: r.get(k) for k in ("verification_id", "failure_class", "detail")} for r in results]}
        if classes == {QUEUE_UNAVAILABLE}:  # waiting on the queue, not a repair: park with probes
            return Failure("provider_unavailable", "dependency:queue", "the external job queue is not answering",
                           detail, stage, "dependency", raw=raw)
        if JOB_UNCERTAIN in classes:  # the queue lost track of the job: Terra reconciles it (queue runbooks)
            return Failure("uncertain_execution", f"spec:{spec}", "the queue reports the external job uncertain",
                           detail, stage, "operator", raw=raw)
        return Failure("uncertain_execution", f"spec:{spec}", "external job outcome uncertain after the check stopped",
                       detail, stage, "controller", raw=raw)
    if kind == "infrastructure":
        results = facts.get("results") or []
        spec = ",".join(sorted(r["verification_id"] for r in results)) or "unknown"
        return Failure("oracle_harness", f"spec:{spec}", "verification could not execute", detail, stage, "operator",
                       raw={"results": [{k: r.get(k) for k in ("verification_id", "failure_class", "detail")}
                                        for r in results]})
    if kind == "resource_pressure":
        reading = facts.get("reading") or {}
        causes = []
        if not reading.get("temp_writable", True):
            causes.append("temp directory not writable")
        if any("critical floor" in c for c in reading.get("critical") or []):
            causes.append("free disk below the critical floor")
        return Failure("environment_setup", "resources:host", "; ".join(causes) or "host resources exhausted", detail,
                       stage, "operator", raw=facts)
    if kind == "integrity":
        return Failure("integrity", "integrity", "integrity violation", detail, stage, "operator", raw=facts)
    if kind == "controller_error":
        return Failure("controller_error", f"controller:{stage}", facts.get("error_type") or "controller error", detail,
                       stage, "operator", raw=facts)
    if kind in KINDS:
        return Failure(kind, facts.get("component") or f"{kind}:{stage}", facts.get("cause") or kind, detail, stage,
                       facts.get("owner") or "operator", raw=facts)
    return Failure("unknown", f"unknown:{stage}", normalize(detail)[:120] or "unclassified", detail, stage, "operator",
                   confidence="low", raw=facts)
