"""Compute the durable quality/delivery/disposition view for a task.

No model claim is trusted here.  Verification and review evidence must bind to
the exact candidate and contract, and every referenced artifact must still
exist.  User acceptance is represented as an exception and never as quality
verification.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .outcomes_schema import install
from .util import utc_now


def _store(value: Any):
    return getattr(value, "store", value)


def _ensure(store: Any) -> None:
    install(store.conn())


def _json(value: Any) -> dict[str, Any]:
    try:
        data = json.loads(value or "{}") if isinstance(value, str) else value
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _artifact_ok(row: dict[str, Any], key: str = "result_path", hash_key: str = "result_hash") -> bool:
    path = row.get(key)
    if not path or not Path(path).is_file():
        return False
    if hash_key and not row.get(hash_key):
        return False
    if hash_key and row.get(hash_key):
        from .util import sha256_file
        try:
            return sha256_file(path) == row[hash_key]
        except OSError:
            return False
    return True


def _binding(row: dict[str, Any]) -> dict[str, Any]:
    payload = _json(row.get("binding_json"))
    return payload.get("binding", payload)


def _evidence(store, task: dict[str, Any], candidate: str) -> tuple[bool, list[str]]:
    from .contracts import verify_frozen, contract_hash
    from .util import sha256_json
    reasons: list[str] = []
    try:
        frozen = store.one("SELECT * FROM contract_versions WHERE task_id=? AND version=?",
                           (task["task_id"], task.get("contract_version")))
        if not frozen or not frozen.get("dir_path") or not frozen.get("files_json"):
            return False, ["frozen contract evidence is missing"]
        root = Path(frozen["dir_path"])
        verify_frozen(root, json.loads(frozen["files_json"]))
        contract = json.loads((root / "contract.json").read_text())
        if contract_hash(contract) != frozen["contract_hash"]:
            return False, ["frozen contract digest is stale"]
        ctx = task.get("ctx") or _json(task.get("ctx_json"))
        binding = ctx.get("binding") or {}
        bh = ctx.get("binding_hash")
        if not bh or sha256_json(binding) != bh or any((
                binding.get("candidate_commit") != candidate,
                binding.get("task_id") != task["task_id"],
                binding.get("contract_hash") != frozen["contract_hash"],
                binding.get("verification_suite_hash") != frozen["suite_hash"],
                binding.get("policy_hash") != task.get("policy_hash"),
                not binding.get("environment_fingerprint"))):
            return False, ["current verification binding is missing or stale"]
        candidate_row = store.one("SELECT * FROM candidates WHERE task_id=? AND commit_sha=?",
                                   (task["task_id"], candidate))
        if not candidate_row or not _artifact_ok(candidate_row, "manifest_path", "manifest_hash"):
            reasons.append("candidate manifest is missing or stale")
        required = {vid for req in contract["requirements"] if req["criticality"] == "required"
                    for vid in req["verification_ids"]} | {"controller:protected_paths"}
        latest = {}
        for row in store.query("SELECT * FROM verifications WHERE task_id=? AND binding_hash=? ORDER BY started_at,rowid",
                               (task["task_id"], bh)):
            latest[row["verification_id"]] = row
        for vid in sorted(required):
            row = latest.get(vid)
            if not row or row["status"] != "passed" or row["candidate_commit"] != candidate or not _artifact_ok(row):
                reasons.append("required verification missing/failed/stale: " + vid)
                continue
            result = json.loads(Path(row["result_path"]).read_text())
            if _binding(row) != binding or result.get("binding_tuple") != binding or result.get("status") != "passed":
                reasons.append("verification artifact binding mismatch: " + vid)
        review = store.one("SELECT * FROM reviews WHERE task_id=? AND candidate_commit=? AND binding_hash=? "
                           "AND purpose!='oracle_approval' ORDER BY created_at DESC,rowid DESC LIMIT 1",
                           (task["task_id"], candidate, bh))
        if not review or not review['valid'] or review["recommendation"] != "accept":
            reasons.append("no current accepting independent review")
        else:
            digest = store.one("SELECT artifact_hash FROM review_artifact_hashes WHERE review_id=?", (review["id"],))
            # Old releases did not hash normalized sidecars. Only the original hashed call result is usable then.
            call = store.one("SELECT result_path,result_hash FROM calls WHERE call_id=?", (review["call_id"],))
            expected_hash = digest["artifact_hash"] if digest else (
                call["result_hash"] if call and call["result_path"] == review["result_path"] else None)
            if not expected_hash or not _artifact_ok({"result_path": review["result_path"], "result_hash": expected_hash}):
                reasons.append("independent review artifact is missing or lacks a matching digest")
            else:
                parsed = json.loads(Path(review["result_path"]).read_text()).get("parsed", {})
                verdicts = {r["requirement_id"]: r["status"] for r in parsed.get("requirement_findings", [])}
                if parsed.get("binding") != binding or parsed.get("recommendation") != "accept":
                    reasons.append("review artifact binding or recommendation mismatch")
                for req in contract["requirements"]:
                    if req["criticality"] == "required" and verdicts.get(req["id"]) != "verified":
                        reasons.append("review did not verify requirement " + req["id"])
        if store.one("SELECT 1 FROM findings WHERE task_id=? AND status='open' AND severity='blocking' LIMIT 1", (task["task_id"],)):
            reasons.append("blocking findings remain open")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        reasons.append("unavailable evidence: " + str(exc)[:200])
    except Exception as exc:
        from .util import BuildctlError
        if isinstance(exc, BuildctlError):
            reasons.append("unavailable evidence: " + str(exc)[:200])
        else:
            raise
    return not reasons, reasons


def _delivery(store, task, candidate):
    if not candidate:
        return "none"
    # Only receipts bound to this task's current candidate count. A stale event never promotes a replacement.
    row = store.one("SELECT 1 FROM delivery_receipts WHERE task_id=? AND candidate_commit=? LIMIT 1",
                    (task["task_id"], candidate))
    result = "integrated" if row else "candidate"
    for effect in store.query("SELECT binding_json,status,readback_json FROM external_effects WHERE task_id=? "
                              "AND status IN ('observed','effect_applied_unverified')", (task["task_id"],)):
        binding = _json(effect["binding_json"])
        if binding.get("candidate") != candidate or not binding.get("contract") or not binding.get("environment"):
            continue
        frozen = store.one("SELECT contract_hash FROM contract_versions WHERE task_id=? AND version=?",
                           (task["task_id"], task["contract_version"]))
        if not frozen or frozen["contract_hash"] != binding["contract"]:
            continue
        # A local adapter proves its declared file effect, not an application deployment. Explicit scope is required.
        if binding.get("scope") != "deployment":
            continue
        result = "observed" if effect["status"] == "observed" else "deployed"
        if result == "observed":
            break
    return result


def status(ctrl_or_store: Any, task_id: str) -> dict[str, Any]:
    """Return quality, delivery and disposition as independent fields.

    The returned shape is stable for JSON consumers.  ``quality=exception`` is
    only possible after an explicit owner acceptance; it is never ``verified``.
    """
    store = _store(ctrl_or_store)
    task = store.task(task_id) if hasattr(store, "task") else store.one("SELECT * FROM tasks WHERE task_id=?", (task_id,))
    if task is None:
        raise ValueError(f"unknown task {task_id}")
    candidate = task.get("candidate_commit")
    evidence_ok, reasons = _evidence(store, task, candidate) if candidate else (False, ["candidate is missing"])
    override = None
    try:
        override = store.one("SELECT * FROM outcome_overrides WHERE task_id=?", (task_id,))
    except Exception:
        pass
    if override and (override['candidate_commit'] != candidate or override['contract_version'] != task.get('contract_version')):
        override = None
    legacy_user = task.get('state') == 'ACCEPTED' and str(task.get("accepted_by") or "").lower().startswith("user")
    if override or legacy_user:
        quality, quality_reason = "exception", (override["reason"] if override else "owner acceptance")
    elif evidence_ok:
        quality, quality_reason = "verified", "exact candidate verification and review evidence"
    else:
        quality, quality_reason = "unverified", "; ".join(reasons)
    event_types = {r["type"] for r in store.query("SELECT type FROM events WHERE task_id=?", (task_id,))}
    delivery = _delivery(store, task, candidate)
    disposition = "active"
    if task.get("state") == "CANCELLED":
        disposition = "cancelled"
    elif "candidate_superseded" in event_types or "task_superseded" in event_types:
        disposition = "superseded"
    return {"task_id": task_id, "quality": quality, "quality_reason": quality_reason,
            "delivery": delivery, "disposition": disposition, "candidate_commit": candidate,
            "verified": quality == "verified", "reasons": reasons if quality == "unverified" else []}


def record_override(ctrl_or_store: Any, task_id: str, *, accepted_by: str, reason: str) -> None:
    store = _store(ctrl_or_store)
    task = store.task(task_id)
    with store.tx() as conn:
        conn.execute("INSERT OR REPLACE INTO outcome_overrides(task_id, disposition, accepted_by, reason, created_at, candidate_commit, contract_version) "
                     "VALUES (?,?,?,?,?,?,?)",
                     (task_id, "active", accepted_by, reason[:1000], utc_now(), task.get('candidate_commit'), task.get('contract_version')))


def link_successor(ctrl_or_store: Any, task_id: str, finding_id: str, successor_finding_id: str,
                   *, successor_task_id: str | None = None, contract_hash: str | None = None,
                   evidence: dict[str, Any] | None = None) -> None:
    store = _store(ctrl_or_store)
    with store.tx() as conn:
        if not successor_finding_id or not (successor_task_id or task_id):
            raise ValueError("a durable successor finding reference is required")
        if not store.one("SELECT 1 FROM findings WHERE task_id=? AND finding_id=?", (task_id, finding_id)):
            raise ValueError("source finding does not exist")
        target = successor_task_id or task_id
        if not store.one("SELECT 1 FROM findings WHERE task_id=? AND finding_id=?", (target, successor_finding_id)):
            raise ValueError("successor finding does not exist")
        if target == task_id and successor_finding_id == finding_id:
            raise ValueError("finding successor cannot point to itself")
        # Traverse every edge: one finding may have several durable successors.
        source = (task_id, finding_id)
        pending, seen = [(target, successor_finding_id)], set()
        while pending:
            current = pending.pop()
            if current == source:
                raise ValueError("finding successor would create a cycle")
            if current in seen:
                continue
            seen.add(current)
            for row in conn.execute("SELECT successor_task_id, successor_finding_id FROM finding_successors "
                                    "WHERE task_id=? AND finding_id=?", current):
                pending.append((row["successor_task_id"] or current[0], row["successor_finding_id"]))
        conn.execute("INSERT OR IGNORE INTO finding_successors(task_id, finding_id, successor_task_id, "
                     "successor_finding_id, contract_hash, evidence_json, created_at) VALUES (?,?,?,?,?,?,?)",
                     (task_id, finding_id, target, successor_finding_id, contract_hash,
                      json.dumps(evidence or {}, sort_keys=True), utc_now()))
