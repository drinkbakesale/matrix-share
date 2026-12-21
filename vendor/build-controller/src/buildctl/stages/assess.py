"""Recompute risk from the actual candidate and load verification results bound to a binding."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ..gates import pending_oracle_specs
from ..policy import Policy
from ..routing import Assessment, Reason, assess_candidate
from ..util import read_json, sha256_file
from ..workspace import changed_files, diff_text


def compute_assessment(ctrl: Any, task: dict[str, Any], policy: Policy, contract: dict[str, Any],
                       contract_hash: str, tree_dir: Path) -> Assessment:
    repo = Path(task["repo_path"])
    changed = changed_files(repo, task["base_commit"], task["candidate_commit"])
    diff = diff_text(repo, task["base_commit"], task["candidate_commit"]).decode("utf-8", errors="replace")
    report_path = task["ctx"].get("builder_report_path")
    report = read_json(report_path) if report_path and Path(report_path).is_file() else None
    pending = pending_oracle_specs(ctrl, task["task_id"], contract, contract_hash, tree_dir)
    assessment = assess_candidate(policy, contract, changed, diff, report, pending)
    escalation = task["ctx"].get("builder_escalation")
    if escalation:
        assessment.mandatory_reasons.append(Reason(
            "builder_escalation", f"builder returned {escalation['status']}: {escalation['summary'][:300]}",
            "builder_report"))
        assessment.task_class = "high_risk"
    return assessment


def verification_results(ctrl: Any, task_id: str, binding_hash: str) -> tuple[dict[str, dict[str, Any]], list[dict]]:
    """Latest result per verification id for exactly this binding. Missing/corrupt artifacts are incomplete."""
    rows = ctrl.store.query("SELECT * FROM verifications WHERE task_id=? AND binding_hash=? ORDER BY started_at",
                            (task_id, binding_hash))
    results: dict[str, dict[str, Any]] = {}
    index_rows: dict[str, dict[str, Any]] = {}
    for row in rows:
        if row["status"] == "running":
            continue
        path = row["result_path"]
        usable = (row["status"] != "interrupted" and path and Path(path).is_file()
                  and sha256_file(path) == row["result_hash"])
        if usable:
            result = read_json(path)
        else:
            result = {"verification_id": row["verification_id"], "status": "incomplete",
                      "failure_class": "result_artifact_missing", "detail": f"row {row['id']} has no usable result",
                      "binding_tuple": json.loads(row["binding_json"]), "requirement_ids": [],
                      "executed_test_ids": [], "skipped_test_ids": [], "failed_test_ids": [],
                      "output_truncated": False}
        results[row["verification_id"]] = result
        index_rows[row["verification_id"]] = {"verification_id": row["verification_id"], "result_path": path or "",
                                              "result": result}
    return results, list(index_rows.values())
