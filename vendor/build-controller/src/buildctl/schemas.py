"""Versioned strict JSON schemas.

Controller validation uses the full schemas (bounded sizes, patterns). Provider-facing
copies strip keywords some structured-output implementations reject; the controller
re-validates every provider result against the full schema regardless.
"""

from __future__ import annotations

import copy
from typing import Any

from jsonschema import Draft202012Validator

from . import diagnosis as _dx
from .util import schema_error_lines, sha256_json

SCHEMA_VERSION = 1

ID = {"type": "string", "pattern": r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$"}
SHORT = {"type": "string", "maxLength": 4000}
NONEMPTY = {"type": "string", "minLength": 1, "maxLength": 20000}
TEXT = {"type": "string", "maxLength": 60000}
HASH = {"type": "string", "pattern": r"^sha256:[0-9a-f]{64}$"}
COMMIT = {"type": "string", "pattern": r"^[0-9a-f]{40}$"}
VERSION = {"type": "integer", "enum": [SCHEMA_VERSION]}


def arr(items: dict, max_items: int = 200, min_items: int = 0) -> dict:
    schema = {"type": "array", "items": items, "maxItems": max_items}
    if min_items:
        schema["minItems"] = min_items
    return schema


def obj(props: dict, optional: dict | None = None) -> dict:
    """A closed object. `optional` properties may be absent; everything in `props` is required."""
    return {"type": "object", "properties": {**props, **(optional or {})}, "required": list(props),
            "additionalProperties": False}


def enum(*values: str) -> dict:
    return {"type": "string", "enum": list(values)}


BINDING = obj({
    "task_id": {"type": "string", "maxLength": 80},
    "candidate_commit": COMMIT,
    "contract_hash": HASH,
    "verification_suite_hash": HASH,
    "environment_fingerprint": HASH,
    "policy_hash": HASH,
})

BUILDER_REPORT = obj({
    "schema_version": VERSION,
    "task_id": {"type": "string", "maxLength": 80},
    "contract_hash": HASH,
    "status": enum("ready", "needs_design", "blocked"),
    "summary": TEXT,
    "changed_files": arr({"type": "string", "maxLength": 1000}, 2000),
    "requirement_claims": arr(obj({"requirement_id": ID, "claim": SHORT})),
    "development_checks": arr(obj({
        "command": SHORT,
        "outcome": enum("passed", "failed", "not_run"),
        "detail": SHORT,
    })),
    "known_failures": arr(SHORT),
    "unverified_items": arr(SHORT),
    "design_deviations": arr(SHORT),
    "requested_decisions": arr(SHORT),
    "artifact_refs": arr(SHORT),
})

AMENDMENT = obj({
    "rationale": TEXT,
    "changes_user_requirement": {"type": "boolean"},
    "affected_requirement_ids": arr(ID),
})

# Facts about the smallest correct fix of one blocking finding, from which triage.tier derives structural / medium /
# small in code. The severity auditor answers them in its own call; a reviewer may answer them in the finding itself
# (`repair_scope`), which spares that call (2026-10-19..23: 39 audit calls, 156 model-minutes, 17 of them only to
# conclude "structural").
REPAIR_FACTS = {
    # Where the fix lives: tests only, code inside one module, or code across modules.
    "fix_scope": enum("test_only", "local_code", "multi_module"),
    "files_to_change": {"type": "integer", "minimum": 0, "maximum": 500},
    "changes_public_interface": {"type": "boolean"},
    "changes_stored_data_or_schema": {"type": "boolean"},
    "changes_architecture_or_contract": {"type": "boolean"},
    "core_behavior_broken": {"type": "boolean"},
    "risk_of_data_loss_security_or_money": {"type": "boolean"},
}
REPAIR_SCOPE = obj(REPAIR_FACTS)

REVIEW_RESULT = obj({
    "schema_version": VERSION,
    "task_id": {"type": "string", "maxLength": 80},
    "binding": BINDING,
    "recommendation": enum("accept", "repair", "escalate", "blocked"),
    "requirement_findings": arr(obj({
        "requirement_id": ID,
        "status": enum("verified", "defect", "unverified", "not_applicable"),
        "evidence_refs": arr(SHORT, 50),
        "explanation": SHORT,
    })),
    "findings": arr(obj({
        "id": ID,
        "severity": enum("blocking", "nonblocking"),
        "kind": enum("implementation", "test_gap", "architecture", "semantic", "infrastructure"),
        # What the finding is bound to. A blocking finding breaks a frozen requirement (requirement_violation, or
        # regression when a changed location broke it); contract_gap says the contract itself is inadequate (Astra,
        # with an amendment); follow_up is an improvement outside the contract and never blocks.
        "requirement_ids": arr(ID, 50),
        "origin": enum("requirement_violation", "regression", "contract_gap", "follow_up"),
        "source_locations": arr(SHORT, 50),
        "evidence_refs": arr(SHORT, 50),
        "corrective_action": SHORT,
    }, optional={
        # Optional so reviews stored before 2026-10-25 still validate; providers are always asked for it (null for a
        # nonblocking finding), see _PROVIDER_REQUIRED.
        "repair_scope": {"anyOf": [{"type": "null"}, REPAIR_SCOPE]},
        # What the defect costs the user (2026-11-05). Only critical and major may block: a minor or note finding is
        # recorded for the report and never sent to the builder (review.apply_materiality). Optional for stored
        # reviews; providers are always asked for it.
        "impact": enum("critical", "major", "minor", "note"),
    })),
    "resolved_finding_ids": arr(ID),
    "design_deviations": arr(SHORT),
    "unverified_items": arr(SHORT),
    "requested_decisions": arr(SHORT),
    "contract_amendment": {"anyOf": [{"type": "null"}, AMENDMENT]},
    # Evidence produced during review: review_evidence specs assigned to this reviewer, and approvals of materialized
    # oracles. The controller stores each as bound evidence; a prose claim that an executable check passed is not one.
    "evidence_assessments": arr(obj({
        "spec_id": ID,
        "subject": enum("review_evidence", "oracle"),
        "verdict": enum("satisfied", "not_satisfied", "insufficient"),
        "files_hash": {"type": "string", "maxLength": 80},
        "criteria": arr(obj({"criterion": SHORT, "status": enum("met", "not_met", "unknown"),
                             "evidence_refs": arr(SHORT, 50)}), 100),
        "evidence_refs": arr(SHORT, 50),
        "explanation": SHORT,
    }), 100),
})

ARCHITECT_RESULT = obj({
    "schema_version": VERSION,
    "task_id": {"type": "string", "maxLength": 80},
    "status": enum("ready", "needs_user_input"),
    "summary": TEXT,
    "bundle_files": arr(SHORT, 500),
    "questions": arr(SHORT),
})

VERIFICATION_SPEC = obj({
    "id": ID,
    "requirement_ids": arr(ID, 50, 1),
    "kind": enum("unit", "integration", "acceptance", "benchmark", "manual_evidence", "review_evidence"),
    "argv": arr({"type": "string", "maxLength": 4000}, 200),
    "cwd": enum("candidate", "oracle"),
    "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 86400},
    "expected_exit_codes": arr({"type": "integer"}, 20, 1),
    "result_parser": enum("junit_xml", "json_assertions", "none"),
    "expected_test_ids": arr({"type": "string", "minLength": 1, "maxLength": 500}, 2000),
    "oracle_artifact_ids": arr(ID),
    "environment_profile": ID,
    "network_policy": enum("none", "allowed", "required"),
    "allowed_skips": arr({"type": "string", "maxLength": 500}, 2000),
    "artifact_paths": arr({"type": "string", "maxLength": 1000}),
    "oracle_state": enum("frozen", "needs_materialization"),
    "materialize_paths": arr({"type": "string", "maxLength": 1000}),
    "prose_oracle": TEXT,
}, optional={
    # review_evidence only: the named rubric the reviewer applies, and which reviewer must produce the evidence.
    "review_rubric": TEXT,
    "reviewer_role": enum("routine_reviewer", "astra_reviewer"),
    # Evidence this spec depends on: it runs (or is reviewed) only after these passed on the same binding.
    "depends_on": arr(ID, 50),
})

CONTRACT = obj({
    "schema_version": VERSION,
    "task_id": {"type": "string", "minLength": 1, "maxLength": 80},
    "base_commit": COMMIT,
    "request_hash": HASH,
    "contract_version": {"type": "integer", "minimum": 1},
    "objective": NONEMPTY,
    "non_goals": arr(SHORT),
    "assumptions": arr(SHORT),
    "open_questions": arr(obj({"id": ID, "question": SHORT, "blocking": {"type": "boolean"}})),
    "requirements": arr(obj({
        "id": ID,
        "behavior": NONEMPTY,
        "rationale": SHORT,
        "criticality": enum("required", "optional"),
        "evidence_kind": enum("deterministic", "semantic", "visual", "operational"),
        "origin": enum("user_explicit", "architect_derived"),
        "verification_ids": arr(ID, 50),
        "acceptance_rule": NONEMPTY,
        "known_limitations": arr(SHORT),
    }), 200, 1),
    "verification_specs": arr(VERIFICATION_SPEC, 200, 1),
    "oracle_artifacts": arr(obj({"id": ID, "path": {"type": "string", "maxLength": 1000}, "sha256": HASH}), 500),
    "expected_change_areas": arr({"type": "string", "maxLength": 1000}),
    "risk_tags": arr(ID),
    "invariants": arr(SHORT),
    "completion_requirements": arr(SHORT),
    "protected_paths": arr({"type": "string", "maxLength": 1000}),
    "architecture_artifact_id": HASH,
})

# Optional on old frozen contracts; new plans declare shared resources and task dependencies.
CONTRACT["properties"].update({
    "resource_claims": arr(obj({"resource": {"type": "string", "minLength": 1, "maxLength": 1000},
                                "mode": enum("read", "write")}), 200),
    "depends_on": arr({"type": "string", "minLength": 1, "maxLength": 80}, 100),
})

# Astra's direction for one recovery cycle. Actions run in order after controller validation; the pipeline resumes
# at resume_stage; the cycle succeeds only when every success marker is observed (coordinator.py).
RECOVERY_ACTION_KINDS = ("amend_contract", "rebuild", "rerun_verification", "review", "replan", "runbook",
                         "maintenance_task")
RECOVERY_PLAN = obj({
    "schema_version": VERSION,
    "task_id": {"type": "string", "maxLength": 80},
    "episode_id": ID,
    "cycle": {"type": "integer", "minimum": 1},
    # The shared diagnosis record (diagnosis.py); its actions run only when the controller authorizes it.
    "diagnosis": _dx.RECORD,
    "approach": NONEMPTY,
    "differs_from_previous": SHORT,
    "new_evidence": arr(SHORT, 50),
    "actions": arr(obj({
        "id": ID,
        "kind": enum(*RECOVERY_ACTION_KINDS),
        "instruction": TEXT,  # a rebuild instruction can carry several findings' worth of detail
        "depends_on": arr(ID, 20),
        "runbook": {"type": "string", "maxLength": 80},
        "params_json": {"type": "string", "maxLength": 4000},
    }), 20),  # empty only together with requires_user: "nothing I am authorized to run clears this" is an answer
    "resume_stage": enum("PLANNING", "BUILDING", "VERIFYING", "REVIEWING", "ASTRA_REVIEWING"),
    "success_markers": arr({"type": "string", "maxLength": 200}, 20),
    "contract_amendment": {"anyOf": [{"type": "null"}, AMENDMENT]},
    "requires_user": {"anyOf": [{"type": "null"}, obj({
        "question": SHORT, "options": arr(SHORT, 10), "why_no_authorized_alternative": SHORT})]},
})

# Terra's scoped micro-repair: a diagnosis and runbook invocations the controller checks before executing any of them.
OPERATOR_ACTION = obj({
    "schema_version": VERSION,
    "task_id": {"type": "string", "maxLength": 80},
    "episode_id": ID,
    "diagnosis": _dx.RECORD,
    "classification": obj({"kind": {"type": "string", "maxLength": 40}, "owner": {"type": "string", "maxLength": 40}}),
    "actions": arr(obj({"runbook": {"type": "string", "maxLength": 80},
                        "params_json": {"type": "string", "maxLength": 4000},
                        "rationale": SHORT}), 3),
    "escalate": {"type": "boolean"},
    "escalate_reason": SHORT,
})

ANSWER = obj({
    "decision_id": ID,
    "choice": {"type": "string", "maxLength": 80},
    "text": TEXT,
})

SMOKE = obj({"ok": {"type": "boolean"}, "nonce": {"type": "string", "maxLength": 200}})

# The repair-ceiling triage (convergence.py): accept the build as-is, grant one more repair round, or escalate to user.
REPAIR_CEILING_TRIAGE = obj({
    "schema_version": VERSION,
    "decision": {"type": "string", "enum": ["accept", "grant", "escalate"]},
    "reasoning": SHORT,
})

# The severity auditor (triage.py) reports facts about each blocking finding; code, not the model, decides the tier.
SEVERITY_TRIAGE = obj({
    "schema_version": VERSION,
    "assessments": arr(obj({
        "finding_id": ID,
        **REPAIR_FACTS,
        "explanation": SHORT,
    }), 200, 1),
})

# The fix-in-place confirmation (triage.py): whether each listed finding is fixed in the new candidate.
FIX_CONFIRMATION = obj({
    "schema_version": VERSION,
    "items": arr(obj({"finding_id": ID, "fixed": {"type": "boolean"}, "explanation": SHORT}), 200, 1),
})

# The build organizer's plan (parallel.py): independent units of one build, each owning its own paths. The controller
# decides from it, in code, whether the units are built in parallel; the organizer only describes the work.
BUILD_PLAN = obj({
    "schema_version": VERSION,
    "units": arr(obj({
        "id": {"type": "string", "pattern": r"^U[0-9]{1,2}$"},
        "title": SHORT,
        "requirement_ids": arr(ID, 50),
        # Repository-relative paths (a directory ends with "/") this unit alone creates or edits, tests included.
        "owned_paths": arr({"type": "string", "maxLength": 500}, 100, 1),
        "depends_on": arr({"type": "string", "pattern": r"^U[0-9]{1,2}$"}, 20),
        "estimate_minutes": {"type": "integer", "minimum": 1, "maximum": 600},
        "instructions": TEXT,
    }), 12),
    "integration_minutes": {"type": "integer", "minimum": 0, "maximum": 240},
    "rationale": SHORT,
})

SCHEMAS: dict[str, dict] = {
    "unit_answer": {"type": "object", "properties": {"answer": {"type": "string", "minLength": 1}},
                    "required": ["answer"], "additionalProperties": False},
    "smoke": SMOKE,
    "builder_report": BUILDER_REPORT,
    "review_result": REVIEW_RESULT,
    "architect_result": ARCHITECT_RESULT,
    "contract": CONTRACT,
    "answer": ANSWER,
    "recovery_plan": RECOVERY_PLAN,
    "operator_action": OPERATOR_ACTION,
    "diagnosis_record": _dx.RECORD,
    "diagnosis_proposal": _dx.PROPOSAL,
    "severity_triage": SEVERITY_TRIAGE,
    "build_plan": BUILD_PLAN,
    "fix_confirmation": FIX_CONFIRMATION,
    "repair_ceiling_triage": REPAIR_CEILING_TRIAGE,
}

_PROVIDER_STRIP = {"maxItems", "minItems", "maxLength", "minLength", "pattern", "minimum", "maximum"}
# Fields the controller writes itself before validation (identity.py): a model is never asked for them. Asking for
# six 64-character hashes it could only copy cost 15 reviews to transcription slips (2026-09-26..10-02).
_CONTROLLER_OWNED = {"review_result": {"task_id", "binding", "files_hash"}}
# Optional for validation (older stored results), but strict structured output needs every property required: the
# provider is asked for these, as null when they do not apply.
_PROVIDER_REQUIRED = {"review_result": {"repair_scope", "impact"}}


def validation_errors(name: str, value: Any) -> list[str]:
    return [_dx.explain(line) for line in schema_error_lines(Draft202012Validator(SCHEMAS[name]), value)]


def provider_schema(name: str) -> dict:
    owned = _CONTROLLER_OWNED.get(name, set())
    required = _PROVIDER_REQUIRED.get(name, set())

    def strip(node: Any) -> Any:
        if isinstance(node, dict):
            out = {k: strip(v) for k, v in node.items() if k not in _PROVIDER_STRIP}
            if required and isinstance(out.get("properties"), dict) and isinstance(out.get("required"), list):
                out["required"] = [*out["required"], *sorted(k for k in required
                                                             if k in out["properties"] and k not in out["required"])]
            if owned and isinstance(out.get("properties"), dict) and isinstance(out.get("required"), list):
                out["properties"] = {k: v for k, v in out["properties"].items() if k not in owned}
                out["required"] = [k for k in out["required"] if k not in owned]
            return out
        if isinstance(node, list):
            return [strip(v) for v in node]
        return node

    return strip(copy.deepcopy(SCHEMAS[name]))


def review_request_schema(evidence_ids: set[str], oracle_ids: set[str]) -> dict:
    """The review schema narrowed to what one request asks for: an evidence assessment may name only a subject and a
    spec this review was asked to assess. On t-20261013-7fcd39c6 Astra assessed two oracles no request listed in both
    of its fresh answers (call-9c6d80f8c72c, call-119e2bea37a3) and validation refused each whole review for it; an
    answer the schema cannot express needs no correction round. Validation (review.py) is unchanged and still decides.
    With nothing at all to assess, the spec id stays open (an empty enum is not a schema) and the validator refuses
    any entry; "oracle" is still not a subject."""
    schema = provider_schema("review_result")
    item = schema["properties"]["evidence_assessments"]["items"]["properties"]
    item["subject"] = enum(*(["review_evidence"] if evidence_ids or not oracle_ids else []),
                           *(["oracle"] if oracle_ids else []))
    if evidence_ids or oracle_ids:
        item["spec_id"] = enum(*sorted(evidence_ids | oracle_ids))
    return schema


def schema_fingerprint(name: str) -> str:
    return sha256_json({"name": name, "schema": SCHEMAS[name]})
