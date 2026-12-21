"""Versioned project policy: routing rules, candidate file rules, limits, environment profiles."""

from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from .util import BuildctlError, read_json, sha256_json

_STR_LIST = {"type": "array", "items": {"type": "string"}}
_TAG_RULE = {
    "type": "object",
    "properties": {"glob": {"type": "string"}, "pattern": {"type": "string"}, "risk_tags": _STR_LIST},
    "additionalProperties": False,
}

_POS_INT = {"type": "integer", "minimum": 0}
_AUTHORIZATION = {
    "type": "object", "additionalProperties": False, "required": ["id", "capability", "targets", "granted_by"],
    "properties": {"id": {"type": "string", "minLength": 1, "maxLength": 80},
                   "capability": {"type": "string", "minLength": 1, "maxLength": 80},
                   "targets": _STR_LIST, "bounds": {"type": "object"},
                   "granted_by": {"type": "string", "minLength": 1, "maxLength": 200},
                   "note": {"type": "string", "maxLength": 1000}},
}
RECOVERY_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "properties": {
        "enabled": {"type": "boolean"},
        "max_failed_cycles": {"type": "integer", "minimum": 1},
        "max_diagnosis_cycles": {"type": "integer", "minimum": 1},
        "micro_repairs_before_astra": _POS_INT,
        "deterministic_retries": _POS_INT,
        "actions_per_cycle": {"type": "integer", "minimum": 1},
        "builder_attempts_per_cycle": {"type": "integer", "minimum": 1},
        "plan_corrections_per_cycle": _POS_INT,
        "budget": {"type": "object", "additionalProperties": False, "properties": {
            "normal_calls": {"type": "integer", "minimum": 1}, "reserved_calls": _POS_INT,
            "calls_per_cycle": {"type": "integer", "minimum": 1},
            "max_active_seconds": {"type": "number", "minimum": 1},
            "max_lifetime_seconds": {"type": "number", "minimum": 1}}},
        "dependency_wait": {"type": "object", "additionalProperties": False, "properties": {
            "initial_seconds": {"type": "number", "minimum": 0}, "max_seconds": {"type": "number", "minimum": 1},
            "max_probes": {"type": "integer", "minimum": 1}}},
        "authorizations": {"type": "array", "items": _AUTHORIZATION, "maxItems": 50},
        "maintenance": {"type": "object", "additionalProperties": False, "properties": {
            "repo": {"type": "string"}, "max_depth": _POS_INT}},
    },
}
_ARGV = {"type": "array", "items": {"type": "string", "minLength": 1}, "minItems": 1}
# A named install recipe (src/buildctl/deps.py BUILTIN has npm, pnpm and uv). Paths are relative to the project.
_RECIPE = {
    "type": "object", "additionalProperties": False, "required": ["argv", "when_file", "tree"],
    "properties": {"argv": _ARGV, "when_file": {"type": "string", "minLength": 1},
                   "tree": {"type": "string", "minLength": 1}, "link": {"type": "string", "enum": ["children", "tree"]},
                   "inputs": _STR_LIST, "toolchain": {"type": "array", "items": _ARGV},
                   "env_passthrough": _STR_LIST, "timeout_seconds": {"type": "number", "minimum": 1},
                   "file_dependencies": {"type": "boolean"}},
}
ENVIRONMENT_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "properties": {
        # Absolute; default <state_root>/dep-cache.
        "cache_root": {"type": "string", "minLength": 1},
        "max_input_bytes": {"type": "integer", "minimum": 1},
        # Added to (or, by name, replacing) the built-in recipes.
        "recipes": {"type": "object", "additionalProperties": _RECIPE},
        # Repository path -> the recipe name(s) it uses, instead of detection from its lockfiles.
        "project_recipes": {"type": "object", "additionalProperties": {
            "anyOf": [{"type": "string", "minLength": 1},
                      {"type": "array", "items": {"type": "string", "minLength": 1}, "minItems": 1}]}},
    },
}

POLICY_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "schema_version", "policy_version", "routine_auto_accept", "routine_review_before_mandatory_astra",
        "audit", "mandatory_astra_risk_tags", "path_rules", "content_rules", "routine_path_globs",
        "candidate_files", "repair_limits", "budget", "environment_profiles", "dependency_files", "evidence",
    ],
    "properties": {
        "schema_version": {"type": "integer", "enum": [1]},
        "policy_version": {"type": "string", "minLength": 1},
        "routine_auto_accept": {"type": "boolean"},
        "routine_review_before_mandatory_astra": {"type": "boolean"},
        # Optional operator choices; an absent key keeps the conservative behavior (docs/OPERATIONS.md §5).
        "routine_accept_requires_certification": {"type": "boolean"},
        "mandatory_reasons_require_astra_acceptance": {"type": "boolean"},
        "fresh_reviewer_sessions": {"type": "boolean"},  # ignored: Codex calls are always fresh (calls.run_agent)
        "standing_repair_grants": {"type": "integer", "minimum": 0},
        # Decisions the user has already made. Astra is shown these and must not ask about them again.
        "standing_authorizations": {"type": "array", "items": {"type": "string", "maxLength": 500}, "maxItems": 50},
        # Installed dependency trees linked into a verification checkout (which is a bare `git archive`).
        "verification_dependency_paths": _STR_LIST,
        # What the controller fixes by itself before a build is allowed to stop (src/buildctl/recovery.py).
        "auto_recovery": {
            "type": "object", "additionalProperties": False,
            "properties": {
                "retries_per_reason": {"type": "integer", "minimum": 0},
                "builder_repairs": {"type": "integer", "minimum": 0},
                "only_structural_questions": {"type": "boolean"},
                "budget_auto_grants": {
                    "type": "object", "additionalProperties": False,
                    "properties": {"times": {"type": "integer", "minimum": 0},
                                   "calls": {"type": "integer", "minimum": 0},
                                   "seconds": {"type": "number", "minimum": 0}},
                },
            },
        },
        # The severity auditor (src/buildctl/triage.py): a review's repair request is first audited; findings that are
        # not structural are fixed in place and accepted after a confirmation, without another review round. Absent or
        # enabled=false keeps every repair on the review path.
        # Pre-edit diagnosis receipts (diagnosis_gate.py). Absent or enforce=false: advisory, never blocks a repair.
        "diagnosis": {
            "type": "object", "additionalProperties": False,
            "properties": {"enforce": {"type": "boolean"}},
        },
        # The Claude builder's conversation across repair rounds (stages/building.py builder_session). Absent or
        # resume_across_rounds=false: every repair round starts a fresh session given a compact brief
        # (round_brief.py); only a retry of the same round's rejected output resumes. true: the old behavior, one
        # session resumed for every round (its context, and so every turn's cost, grows round after round).
        "builder": {
            "type": "object", "additionalProperties": False,
            "properties": {"resume_across_rounds": {"type": "boolean"}},
        },
        # One repair ceiling for the whole build (convergence.py). Absent: 2 rounds after the first review.
        "convergence": {
            "type": "object", "additionalProperties": False,
            "properties": {"max_repair_rounds": {"type": "integer", "minimum": 0}},
        },
        # AI triage at the repair ceiling (convergence.py). On by default: a read-only call runs before the user
        # is asked and may accept the build, grant one more round, or escalate to the user question.
        # Disable with {enabled: false}.
        "repair_ceiling_triage": {
            "type": "object", "additionalProperties": False, "required": ["enabled"],
            "properties": {"enabled": {"type": "boolean"}},
        },
        "severity_triage": {
            "type": "object", "additionalProperties": False, "required": ["enabled"],
            "properties": {"enabled": {"type": "boolean"},
                           "max_files": {"type": "integer", "minimum": 1},
                           "fix_in_place_rounds": {"type": "integer", "minimum": 1},
                           # true (default): a reviewer's repair_scope on every open blocking finding is used for
                           # the tiers and the auditor's call is skipped; false always asks the auditor.
                           "facts_from_review": {"type": "boolean"}},
        },
        # Acceptance readiness (src/buildctl/readiness.py): test_first writes and approves builder-written acceptance
        # tests before the product is built. Absent or false builds product and tests together, as before.
        "acceptance_readiness": {
            "type": "object", "additionalProperties": False, "required": ["test_first"],
            "properties": {"test_first": {"type": "boolean"}},
        },
        # Parallel builds (src/buildctl/parallel.py): an organizer splits a worker-built initial build into units built
        # at the same time; the controller admits it only for independent, substantial units. Absent or disabled:
        # one builder, as before.
        "parallel_build": {
            "type": "object", "additionalProperties": False, "required": ["enabled"],
            "properties": {"enabled": {"type": "boolean"},
                           "max_units": {"type": "integer", "minimum": 2, "maximum": 6},
                           "min_units": {"type": "integer", "minimum": 2, "maximum": 6},
                           "min_benefit_percent": {"type": "integer", "minimum": 0, "maximum": 100},
                           "min_benefit_minutes": {"type": "integer", "minimum": 0},
                           # The unit orchestrator (lifecycle events, stall and burn-rate checks, question protocol)
                           # is on by default for parallel builds; 0 opts out.
                           "orchestrator_enabled": {"type": "integer", "minimum": 0, "maximum": 1}},
        },
        # Who approves a builder-written (materialized) acceptance test before it may run as evidence.
        "oracle_approver": {"type": "string", "enum": ["astra_reviewer", "routine_reviewer"]},
        # The durable recovery coordinator (src/buildctl/coordinator.py). When present it replaces auto_recovery,
        # standing repair grants and the single Astra diagnostic as the authority for technical failures.
        "recovery": RECOVERY_SCHEMA,
        # Reproducible dependency preparation for verification checkouts (src/buildctl/deps.py).
        "environment": ENVIRONMENT_SCHEMA,
        "audit": {
            "type": "object", "additionalProperties": False, "required": ["rate_percent", "salt"],
            "properties": {"rate_percent": {"type": "number", "minimum": 0, "maximum": 100},
                           "salt": {"type": "string", "minLength": 8}},
        },
        "mandatory_astra_risk_tags": _STR_LIST,
        "path_rules": {"type": "array", "items": {**_TAG_RULE, "required": ["glob", "risk_tags"]}},
        "content_rules": {"type": "array", "items": {**_TAG_RULE, "required": ["pattern", "risk_tags"]}},
        "routine_path_globs": _STR_LIST,
        "candidate_files": {
            "type": "object", "additionalProperties": False,
            "required": ["exclude_globs", "unlisted_untracked"],
            "properties": {"exclude_globs": _STR_LIST,
                           "unlisted_untracked": {"type": "string", "enum": ["block", "include"]}},
        },
        "repair_limits": {
            "type": "object", "additionalProperties": False,
            "required": ["builder_repairs_between_reviews", "review_repair_rounds", "astra_diagnostics"],
            "properties": {k: {"type": "integer", "minimum": 0} for k in
                           ["builder_repairs_between_reviews", "review_repair_rounds", "astra_diagnostics"]},
        },
        "budget": {
            "type": "object", "additionalProperties": False,
            "required": ["max_calls", "max_wall_seconds", "reserve_tokens_per_call", "max_tokens"],
            "properties": {
                "max_calls": {"type": "integer", "minimum": 1},
                "max_wall_seconds": {"type": "number", "minimum": 1},
                "reserve_tokens_per_call": {"type": "integer", "minimum": 0},
                "max_tokens": {"type": ["integer", "null"], "minimum": 1},
                # Optional: tell the user once when one build's total tokens (cache reads included) pass this. Never
                # stops anything; max_tokens does that. Absent or null means no alert.
                "alert_tokens": {"type": ["integer", "null"], "minimum": 1},
            },
        },
        "environment_profiles": {
            "type": "object",
            "additionalProperties": {
                "type": "object", "additionalProperties": False,
                "required": ["available", "python", "network", "env_passthrough"],
                "properties": {"available": {"type": "boolean"}, "python": {"type": "string"},
                               "network": {"type": "boolean"}, "env_passthrough": _STR_LIST,
                               # Install the candidate's own dependencies in its checkout, when its lockfile
                               # differs from the repo's (so nothing can be linked). Guarded by a file that
                               # must exist in the candidate, so a Python repo never runs an npm install.
                               "setup_argv": _STR_LIST,
                               "setup_when_file": {"type": "string", "maxLength": 200},
                               "setup_timeout_seconds": {"type": "number", "minimum": 1}},
            },
        },
        "dependency_files": _STR_LIST,
        "evidence": {
            "type": "object", "additionalProperties": False,
            "required": ["preview_bytes", "architecture_excerpt_chars"],
            "properties": {"preview_bytes": {"type": "integer", "minimum": 256},
                           "architecture_excerpt_chars": {"type": "integer", "minimum": 500}},
        },
    },
}


class Policy:
    def __init__(self, data: dict[str, Any]):
        errors = [f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message}"
                  for e in Draft202012Validator(POLICY_SCHEMA).iter_errors(data)]
        if errors:
            raise BuildctlError("invalid policy:\n  - " + "\n  - ".join(errors))
        for rule in data["content_rules"]:
            try:
                re.compile(rule["pattern"])
            except re.error as exc:
                raise BuildctlError(f"invalid content rule pattern {rule['pattern']!r}: {exc}") from exc
        self.data = data
        self.hash = sha256_json(data)

    def __getitem__(self, key: str) -> Any:
        return self.data[key]

    def flag(self, key: str, default: bool) -> bool:
        """An optional operator choice; absent means the documented conservative default."""
        return bool(self.data.get(key, default))

    def builder_resumes_across_rounds(self) -> bool:
        return bool(self.data.get("builder", {}).get("resume_across_rounds", False))

    def profile(self, name: str) -> dict[str, Any] | None:
        return self.data["environment_profiles"].get(name)

    def python_for(self, profile: dict[str, Any]) -> str:
        value = profile["python"]
        return sys.executable if value == "{controller_python}" else value


def load_policy(path: str | Path) -> Policy:
    path = Path(path)
    if not path.exists():
        raise BuildctlError(f"policy file not found: {path}")
    return Policy(read_json(path))
