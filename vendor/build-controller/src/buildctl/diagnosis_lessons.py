"""Turning a confirmed, independently verified diagnosis into a lesson record.

Export is explicit and never writes a registry: it returns one JSON object in the shape `lessons.load` accepts (id,
paths, trigger, rule, example, origin) plus its provenance: the receipt, the record hash, the verified evidence, the
controller's probe, and the causes the controller falsified on the way. The caller (the in-chat harness's promote.py,
or a person) decides whether to append it anywhere. Paths and the rule are supplied by that caller: a passing test
says what was fixed, not how broadly the rule applies.

Refused: an exploratory or unresolved diagnosis, a repair that was never delivered, a record changed after its
receipt, a finding still open, and a fix whose post-fix checks did not pass. `check_proven` is always false here:
no check is run by this export, so none can be called proven.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import diagnosis as dx
from . import diagnosis_ledger as ledger
from .util import BuildctlError, sha256_json
from .workspace import git


def _descends(repo: Path, ancestor: str, commit: str) -> bool:
    try:
        git(["merge-base", "--is-ancestor", ancestor, commit], repo)
        return True
    except Exception:
        return False


def _required_checks(ctrl: Any, task: dict[str, Any]) -> set[str]:
    """The contract's required executable checks (review and manual evidence are the reviewers', not rows here)."""
    from .gates import required_spec_ids

    contract, _, _ = ctrl.contract(task)
    kinds = {s["id"]: s["kind"] for s in contract["verification_specs"]}
    return {sid for sid in required_spec_ids(contract) if kinds[sid] not in {"review_evidence", "manual_evidence"}}


def _original_failure(ctrl: Any, task: dict[str, Any], subject_id: str, revision: str) -> dict[str, Any] | None:
    """The controller's own failing run of the finding's check on the pre-fix revision (a failing-check finding)."""
    if not subject_id.startswith("VF-"):
        return None
    row = ctrl.store.one("SELECT verification_id, status, failure_class, binding_hash, result_path FROM verifications "
                         "WHERE task_id=? AND verification_id=? AND candidate_commit=? AND status='failed' "
                         "ORDER BY started_at DESC LIMIT 1", (task["task_id"], subject_id[3:], revision))
    return dict(row) if row else None


def _postfix(ctrl: Any, task: dict[str, Any], subject_id: str, delivered: str) -> tuple[dict[str, Any] | None, str]:
    """The first verification of a candidate containing the fix in which every required check ran to completion and
    passed (the finding's own check among them, for a failing-check finding). (None, reason) otherwise: absent (no
    such run), incomplete (a required check missing or unfinished) or failed."""
    repo = Path(task["repo_path"])
    required = _required_checks(ctrl, task)
    if subject_id.startswith("VF-"):
        required.add(subject_id[3:])
    bindings = ctrl.store.query("SELECT binding_hash, candidate_commit, MIN(started_at) AS at FROM verifications WHERE "
                                "task_id=? GROUP BY binding_hash ORDER BY at", (task["task_id"],))
    reasons = []
    for b in bindings:
        if not _descends(repo, delivered, b["candidate_commit"]):
            continue
        rows = ctrl.store.query("SELECT verification_id, status FROM verifications WHERE task_id=? AND binding_hash=?",
                                (task["task_id"], b["binding_hash"]))
        statuses = {r["verification_id"]: r["status"] for r in rows}
        failed = sorted(k for k, v in statuses.items() if v == "failed")
        missing = sorted(required - set(statuses))
        unfinished = sorted(k for k, v in statuses.items() if v not in {"passed", "failed"})
        if failed:
            reasons.append(f"failed post-fix verification on {b['candidate_commit'][:12]}: {', '.join(failed)}")
        elif missing or unfinished:
            reasons.append(f"incomplete post-fix verification on {b['candidate_commit'][:12]}: "
                           + ", ".join([f"{m} not run" for m in missing] + [f"{u} {statuses[u]}" for u in unfinished]))
        else:
            return {"candidate_commit": b["candidate_commit"], "binding_hash": b["binding_hash"],
                    "checks": sorted(statuses), "required_checks": sorted(required)}, ""
    return None, "; ".join(reasons) or "absent post-fix verification: no verification of a candidate containing the fix"


def export(ctrl: Any, task_id: str, subject_id: str, *, paths: list[str], rule: str,
           trigger: str | None = None) -> dict[str, Any]:
    if not paths or not all(isinstance(p, str) and p.strip() for p in paths):
        raise BuildctlError("a lesson needs the repo-relative path globs it applies to (--paths)")
    if not rule.strip():
        raise BuildctlError("a lesson needs the rule it teaches (--rule)")
    task = ctrl.task(task_id)
    conn = ctrl.store.conn()
    rows = ctrl.store.query("SELECT * FROM diagnosis_receipts WHERE task_id=? AND subject_id=? ORDER BY created_at "
                            "DESC", (task_id, subject_id))
    if not rows:
        raise BuildctlError(f"{subject_id} has no diagnosis receipt in {task_id}")
    row = next((r for r in rows if r["status"] == "delivered"), None)
    if row is None:
        raise BuildctlError(f"unverified: the diagnosed repair of {subject_id} was never delivered as a candidate")
    receipt = json.loads(row["receipt_json"])
    if sha256_json(receipt) != row["receipt_hash"]:
        raise BuildctlError("stale: the receipt was altered after it was sealed")
    record, error = dx.load_json_file(row["record_path"])
    if error or dx.record_hash(record) != receipt["record_hash"]:
        raise BuildctlError("stale: the diagnosis record changed after its receipt")
    if receipt["decision"] != "diagnosed" or dx.outcome_kind(record) != "confirmed":
        raise BuildctlError(f"{subject_id} was an {receipt['decision']} intervention, not a confirmed diagnosis; "
                            "exploration is never promoted")
    finding = ctrl.store.one("SELECT status FROM findings WHERE task_id=? AND finding_id=?", (task_id, subject_id))
    if finding is None or finding["status"] != "resolved":
        raise BuildctlError(f"unresolved: {subject_id} is still {finding['status'] if finding else 'unknown'}")
    postfix, why = _postfix(ctrl, task, subject_id, row["delivered_commit"])
    if postfix is None:
        raise BuildctlError(f"not verified after the fix: {why}")
    original = _original_failure(ctrl, task, subject_id, receipt["revision"])
    if subject_id.startswith("VF-") and original is None:
        raise BuildctlError(f"the original failure of {subject_id} on {receipt['revision'][:12]} has no controller run")
    postfix["original_failure"] = original
    falsified = [{"cause_key": e["cause_key"], "statement": e["body"]["hypothesis"]["statement"]}
                 for e in ledger.history(conn, task_id, row["family_key"], limit=500)
                 if e["kind"] == "hypothesis" and e["status"] == "falsified"]
    diagnosis = record["diagnosis"]
    observed = "; ".join(o["summary"] for o in record["observations"])
    lesson_id = "L-dx-" + sha256_json([task_id, receipt["receipt_id"]])[7:17]
    return {
        "id": lesson_id, "paths": sorted(set(paths)),
        "trigger": trigger or f"changing code behind failure family {row['family_key']}",
        "rule": rule,
        "example": (f"{task_id} {subject_id}: {diagnosis['summary']} (observed: {observed})"
                    + (f"; ruled out: {', '.join(f['cause_key'] for f in falsified)}" if falsified else ""))[:4000],
        "origin": f"buildctl diagnosis receipt {receipt['receipt_id']} (task {task_id}, fixed in "
                  f"{row['delivered_commit'][:12]}, verified on {postfix['candidate_commit'][:12]})",
        "check_proven": False,
        "diagnosis": {"receipt_id": receipt["receipt_id"], "record_hash": receipt["record_hash"],
                      "level": receipt["level"], "family": row["family_key"], "revision": receipt["revision"],
                      "delivered_commit": row["delivered_commit"], "postfix": postfix,
                      "evidence": receipt["evidence"], "probe": receipt["probe"],
                      "hypothesis": next((h for h in record["hypotheses"] if h["id"] == diagnosis["hypothesis_id"]),
                                         None)},
        "falsified_causes": falsified,
    }
