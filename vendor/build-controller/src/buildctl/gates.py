"""The acceptance gate. Every transition to ACCEPTED passes through `violations` first."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .contracts import required_ids
from .policy import Policy
from .routing import Assessment, CertStatus, routine_accept_blockers
from .util import sha256_json
from .verification import materialized_files_hash
from .workspace import worktree_matches


def required_spec_ids(contract: dict[str, Any]) -> set[str]:
    required = set(required_ids(contract))
    return {s["id"] for s in contract["verification_specs"] if required & set(s["requirement_ids"])}


def pending_oracle_specs(ctrl: Any, task_id: str, contract: dict[str, Any], contract_hash: str,
                         tree_dir: Path) -> list[str]:
    pending = []
    for spec in contract["verification_specs"]:
        if spec["oracle_state"] != "needs_materialization":
            continue
        approval = ctrl.store.one(
            "SELECT 1 FROM oracle_approvals WHERE task_id=? AND spec_id=? AND files_hash=? AND contract_hash=?",
            (task_id, spec["id"], materialized_files_hash(tree_dir, spec), contract_hash))
        if approval is None:
            pending.append(spec["id"])
    return pending


def violations(ctrl: Any, task: dict[str, Any], policy: Policy, contract: dict[str, Any], vrow: dict[str, Any], *,
               review: dict[str, Any], role: str, binding: dict[str, Any], results: dict[str, dict[str, Any]],
               tree_dir: Path, assessment: Assessment, cert: CertStatus | None = None,
               audit: bool = False) -> list[str]:
    out: list[str] = []
    if review["binding"] != binding:
        out.append("stale: review binding differs from the current verification binding")
    if binding["candidate_commit"] != task["candidate_commit"]:
        out.append("stale: binding candidate differs from task candidate")
    if binding["contract_hash"] != vrow["contract_hash"]:
        out.append("stale: binding contract hash differs from current contract version")
    if binding["policy_hash"] != task["policy_hash"]:
        out.append("stale: binding policy hash differs from task policy")
    matches, detail = worktree_matches(Path(task["worktree_path"]), task["candidate_commit"],
                                       policy["candidate_files"]["exclude_globs"])
    if not matches:
        out.append(f"stale: {detail}")
    binding_hash = sha256_json(binding)
    for vid, result in results.items():
        if sha256_json(result["binding_tuple"]) != binding_hash:
            out.append(f"stale: verification {vid} result is bound to a different binding")
    protected = results.get("controller:protected_paths")
    if protected is None or protected["status"] != "passed":
        out.append("controller protected-path check did not pass")
    specs = {s["id"]: s for s in contract["verification_specs"]}
    for spec_id in sorted(required_spec_ids(contract)):
        result = results.get(spec_id)
        status = result["status"] if result else "not_run"
        if result is not None and result.get("failure_class") == "result_artifact_missing":
            # The controller lost its own record: rerun the check. A reviewer's word never substitutes for it.
            out.append(f"stale: verification {spec_id} result artifact is missing or corrupt")
        elif status != "passed":
            out.append(f"required verification {spec_id} is {status}")
        elif specs[spec_id]["kind"] == "review_evidence":
            out += _review_evidence_problems(specs[spec_id], result, results)
    rows = {r["requirement_id"]: r["status"] for r in review["requirement_findings"]}
    for rid in required_ids(contract):
        if rows.get(rid) != "verified":
            out.append(f"required requirement {rid} is {rows.get(rid, 'missing')} in the accepting review")
    blocking = [f["finding_id"] for f in ctrl.open_findings(task["task_id"], blocking_only=True)]
    if blocking:
        out.append(f"open blocking findings: {blocking}")
    for spec_id in pending_oracle_specs(ctrl, task["task_id"], contract, vrow["contract_hash"], tree_dir):
        out.append(f"materialized oracle {spec_id} has no Astra approval for these file hashes")
    if role == "routine_reviewer":
        if cert is None:
            out.append("routine acceptance requires a certification status")
        else:
            blockers = routine_accept_blockers(policy, assessment, cert, audit)
            if blockers:
                out.append("Astra review required: " + "; ".join(f"{b.code}: {b.detail}" for b in blockers[:10]))
    return out


def _review_evidence_problems(spec: dict[str, Any], result: dict[str, Any],
                              results: dict[str, dict[str, Any]]) -> list[str]:
    """Review evidence counts only from the required reviewer (or Astra, which outranks it), after its prerequisites."""
    out = []
    producer = (result.get("producer") or {}).get("role")
    if result.get("kind") != "review_evidence" or producer not in {spec["reviewer_role"], "astra_reviewer"}:
        out.append(f"review evidence {spec['id']} was not produced by {spec['reviewer_role']} (producer {producer})")
    for dep in spec.get("depends_on", []):
        if results.get(dep, {}).get("status") != "passed":
            out.append(f"review evidence {spec['id']} depends on {dep}, which has not passed on this binding")
    return out
