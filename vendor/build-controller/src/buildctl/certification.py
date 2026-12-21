"""Reviewer certification: an explicit operator action bound to a frozen evaluation report."""

from __future__ import annotations

import json
import math
from datetime import datetime
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from .store import Store, add_event
from .util import BuildctlError, atomic_write_json, new_id, read_json, sha256_file, utc_now

_STR = {"type": "string", "minLength": 1}
_HASH = {"type": "string", "pattern": r"^sha256:[0-9a-f]{64}$"}
_COUNT = {"type": "integer", "minimum": 0}

EVIDENCE_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["schema_version", "reviewer_model", "prompt_fingerprint", "policy_hash", "task_classes",
                 "thresholds", "datasets", "results", "operator"],
    "properties": {
        "schema_version": {"type": "integer", "enum": [1]},
        "reviewer_model": _STR, "prompt_fingerprint": _HASH, "policy_hash": _HASH,
        "task_classes": {"type": "array", "items": {"type": "string", "enum": ["routine"]}, "minItems": 1},
        "thresholds": {"type": "object", "additionalProperties": False,
                       "required": ["max_false_accept_upper_bound", "confidence", "measurement_method",
                                    "uncertainty_method", "declared_at"],
                       "properties": {"max_false_accept_upper_bound": {"type": "number", "exclusiveMinimum": 0,
                                                                        "maximum": 1},
                                      "confidence": {"type": "number", "exclusiveMinimum": 0.5, "maximum": 0.999},
                                      "measurement_method": _STR,
                                      "uncertainty_method": {"type": "string", "enum": ["clopper_pearson_one_sided"]},
                                      "declared_at": _STR}},
        "datasets": {"type": "object", "additionalProperties": False,
                     "required": ["development_ids", "heldout_ids", "heldout_frozen_at", "heldout_hash"],
                     "properties": {"development_ids": {"type": "array", "items": _STR},
                                    "heldout_ids": {"type": "array", "items": _STR, "minItems": 1},
                                    "heldout_frozen_at": _STR, "heldout_hash": _HASH}},
        "results": {"type": "object", "additionalProperties": False,
                    "required": ["evaluated_at", "defective_reviewed", "false_accepts", "supported_reviewed",
                                 "unnecessary_rejections", "ambiguous_excluded", "per_case_results_path",
                                 "per_case_results_hash"],
                    "properties": {"evaluated_at": _STR, "defective_reviewed": _COUNT, "false_accepts": _COUNT,
                                   "supported_reviewed": _COUNT, "unnecessary_rejections": _COUNT,
                                   "ambiguous_excluded": _COUNT, "per_case_results_path": _STR,
                                   "per_case_results_hash": _HASH}},
        "operator": {"type": "object", "additionalProperties": False,
                     "required": ["approved_by", "approved_at", "statement"],
                     "properties": {"approved_by": _STR, "approved_at": _STR, "statement": _STR}},
    },
}


def _log_binom_cdf(k: int, n: int, p: float) -> float:
    if p <= 0:
        return 0.0
    if p >= 1:
        return 0.0 if k >= n else -math.inf
    terms = [math.lgamma(n + 1) - math.lgamma(i + 1) - math.lgamma(n - i + 1)
             + i * math.log(p) + (n - i) * math.log1p(-p) for i in range(k + 1)]
    top = max(terms)
    return top + math.log(sum(math.exp(t - top) for t in terms))


def clopper_pearson_upper(k: int, n: int, confidence: float) -> float:
    """One-sided exact upper bound on a binomial proportion."""
    if n <= 0:
        return 1.0
    if k >= n:
        return 1.0
    alpha = math.log(1.0 - confidence)
    lo, hi = k / n, 1.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if _log_binom_cdf(k, n, mid) > alpha:
            lo = mid
        else:
            hi = mid
    return hi


def _time(value: str, label: str, errors: list[str]) -> datetime | None:
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        errors.append(f"{label} is not an ISO-8601 timestamp: {value!r}")
        return None


def validate_evidence(evidence: Any, evidence_path: Path, *, reviewer_model: str, prompt_fingerprint: str,
                      policy_hash: str) -> tuple[list[str], dict[str, Any]]:
    errors = [f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message}"
              for e in Draft202012Validator(EVIDENCE_SCHEMA).iter_errors(evidence)]
    if errors:
        return errors, {}
    if evidence["reviewer_model"] != reviewer_model:
        errors.append(f"evidence is for reviewer model {evidence['reviewer_model']}, configured {reviewer_model}")
    if evidence["prompt_fingerprint"] != prompt_fingerprint:
        errors.append("evidence prompt_fingerprint does not match the current routine reviewer prompt/schema")
    if evidence["policy_hash"] != policy_hash:
        errors.append("evidence policy_hash does not match the current policy")
    th, ds, rs = evidence["thresholds"], evidence["datasets"], evidence["results"]
    declared = _time(th["declared_at"], "thresholds.declared_at", errors)
    frozen = _time(ds["heldout_frozen_at"], "datasets.heldout_frozen_at", errors)
    evaluated = _time(rs["evaluated_at"], "results.evaluated_at", errors)
    if declared and evaluated and not declared < evaluated:
        errors.append("thresholds must be declared before evaluation")
    if frozen and evaluated and not frozen < evaluated:
        errors.append("held-out set must be frozen before evaluation")
    overlap = sorted(set(ds["development_ids"]) & set(ds["heldout_ids"]))
    if overlap:
        errors.append(f"held-out set contains development examples: {overlap[:10]}")
    dev_voc = sorted(i for i in ds["heldout_ids"] if i.startswith("voc-dev-"))
    if dev_voc:
        errors.append(f"VOC development examples cannot count as held-out evidence: {dev_voc[:10]}")
    if rs["defective_reviewed"] < 1 or rs["supported_reviewed"] < 1:
        errors.append("evaluation needs both defective and supported candidates")
    if rs["false_accepts"] > rs["defective_reviewed"]:
        errors.append("false_accepts exceeds defective_reviewed")
    if rs["unnecessary_rejections"] > rs["supported_reviewed"]:
        errors.append("unnecessary_rejections exceeds supported_reviewed")
    per_case = (evidence_path.parent / rs["per_case_results_path"]).resolve()
    if not per_case.is_file():
        errors.append(f"per-case results file missing: {per_case}")
    elif sha256_file(per_case) != rs["per_case_results_hash"]:
        errors.append("per-case results hash mismatch")
    upper = clopper_pearson_upper(rs["false_accepts"], rs["defective_reviewed"], th["confidence"])
    stats = {"false_accept_numerator": rs["false_accepts"], "false_accept_denominator": rs["defective_reviewed"],
             "false_accept_upper_bound": upper, "confidence": th["confidence"],
             "unnecessary_rejection_numerator": rs["unnecessary_rejections"],
             "unnecessary_rejection_denominator": rs["supported_reviewed"]}
    if upper > th["max_false_accept_upper_bound"]:
        errors.append(f"false-accept upper bound {upper:.4f} ({rs['false_accepts']}/{rs['defective_reviewed']} "
                      f"at {th['confidence']}) exceeds declared maximum {th['max_false_accept_upper_bound']}")
    return errors, stats


def certify(store: Store, state_root: Path, evidence_path: Path, *, reviewer_model: str, prompt_fingerprint: str,
            policy_hash: str) -> tuple[str, dict[str, Any]]:
    evidence = read_json(evidence_path)
    errors, stats = validate_evidence(evidence, evidence_path, reviewer_model=reviewer_model,
                                      prompt_fingerprint=prompt_fingerprint, policy_hash=policy_hash)
    if errors:
        raise BuildctlError("certification refused:\n  - " + "\n  - ".join(errors))
    cert_id = new_id("cert")
    stored = state_root / "certifications" / cert_id / "evidence.json"
    evidence_hash = atomic_write_json(stored, evidence)
    now = utc_now()
    with store.tx() as conn:
        conn.execute(
            "INSERT INTO reviewer_certifications(cert_id, reviewer_model, prompt_fingerprint, policy_hash, "
            "task_classes_json, evidence_path, evidence_hash, status, status_reason, approved_by, created_at, "
            "updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (cert_id, reviewer_model, prompt_fingerprint, policy_hash, json.dumps(evidence["task_classes"]),
             str(stored), evidence_hash, "active", "operator certification", evidence["operator"]["approved_by"],
             now, now))
        add_event(conn, None, "reviewer_certified", {"cert_id": cert_id, "stats": stats})
    return cert_id, stats


def suspend(store: Store, cert_id: str, reason: str) -> None:
    with store.tx() as conn:
        cursor = conn.execute("UPDATE reviewer_certifications SET status='suspended', status_reason=?, updated_at=? "
                              "WHERE cert_id=?", (reason, utc_now(), cert_id))
        if cursor.rowcount != 1:
            raise BuildctlError(f"unknown certification {cert_id}")
        add_event(conn, None, "certification_suspended", {"cert_id": cert_id, "reason": reason})
