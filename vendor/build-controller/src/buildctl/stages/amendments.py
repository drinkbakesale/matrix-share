"""Versioned contract amendments. Astra cannot silently change explicit user requirements."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any, Callable

from ..contracts import (contract_hash, evidence_equivalence_errors, freeze_contract, load_bundle, requirement_diff,
                         suite_hash, validate_contract)
from ..identity import stamp
from ..intake import seal_contract
from ..policy import Policy
from ..util import atomic_write_json, read_json, utc_now
from ..workspace import remove_tree, tree_files
from .common import format_retry


def validated_bundle(task: dict[str, Any], *, policy: Policy, contract: dict[str, Any], vrow: dict[str, Any],
                     amendment_dir: Path) -> tuple[dict[str, Any] | None, list[str]]:
    """Read and validate an amendment bundle where its author wrote it; nothing is staged or changed on disk.
    Returns (the sealed, stamped contract, errors)."""
    new, architecture, errors = load_bundle(amendment_dir)
    if not errors and not isinstance(new, dict):
        errors = ["amendment contract.json must be a JSON object"]
    if not errors:
        seal_contract(new, architecture, amendment_dir / "oracle")
        stamp(new, {"task_id": task["task_id"], "base_commit": task["base_commit"],
                    "request_hash": task["request_hash"]})  # controller-owned identity (identity.py)
        errors = validate_contract(new, architecture_text=architecture, oracle_root=amendment_dir / "oracle",
                                   base_commit=task["base_commit"], request_hash=task["request_hash"],
                                   task_id=task["task_id"], policy=policy,
                                   base_files=tree_files(Path(task["repo_path"]), task["base_commit"]))
        errors += evidence_equivalence_errors(contract, new) if not errors else []
    if not errors:
        if new["contract_version"] != vrow["version"] + 1:
            errors.append(f"amendment contract_version must be {vrow['version'] + 1}")
        if new["objective"] != contract["objective"]:
            errors.append("amendment changes the objective; the user's objective must be preserved verbatim")
    return (None, errors) if errors else (new, [])


def bundle_errors(task: dict[str, Any], *, policy: Policy, contract: dict[str, Any], vrow: dict[str, Any],
                  amendment_dir: Path) -> list[str]:
    """Why a review's amendment bundle cannot be applied, in the words the reviewer is shown. A review that proposes
    an amendment it did not write correctly is an invalid review (reviewing.py): it is corrected with its own answer,
    its files and these reasons, like any other rejected review. It used to be recorded as valid first and the bundle
    refused afterwards, so the retry started from nothing and was told nothing (t-20261013-7fcd39c6,
    call-ab19fb97d0e5: "contract amendment invalid: missing .../amendment/contract.json", then BLOCKED)."""
    _, errors = validated_bundle(task, policy=policy, contract=contract, vrow=vrow, amendment_dir=amendment_dir)
    # Paths are named as the reviewer writes them (amendment/...): the correction runs in another attempt directory,
    # and a reason naming the old one points at a place it cannot write.
    return ["contract amendment invalid: " + e.replace(f"{amendment_dir.parent}/", "") for e in errors]


def stage_amendment(ctrl: Any, task: dict[str, Any], *, policy: Policy, contract: dict[str, Any],
                    vrow: dict[str, Any], amendment_dir: Path, call_id: str
                    ) -> tuple[Path | None, dict[str, Any] | None, dict[str, list[str]], list[str]]:
    """Validate an amendment bundle and stage it under the task. Returns (staged, contract, requirement diff, errors)."""
    new, errors = validated_bundle(task, policy=policy, contract=contract, vrow=vrow, amendment_dir=amendment_dir)
    if errors:
        return None, None, {"removed": [], "changed": []}, errors
    assert new is not None
    staged = ctrl.paths(task["task_id"]).amendments / f"v{new['contract_version']}-{call_id}"
    if not staged.exists():
        shutil.copytree(amendment_dir, staged)
        atomic_write_json(staged / "contract.json", new)
    return staged, new, requirement_diff(contract, new), []


def handle_amendment(ctrl: Any, task: dict[str, Any], *, policy: Policy, contract: dict[str, Any],
                     vrow: dict[str, Any], review: dict[str, Any], call_id: str, attempt_dir: Path,
                     ctx: dict[str, Any]) -> None:
    staged, new, diff, errors = stage_amendment(ctrl, task, policy=policy, contract=contract, vrow=vrow,
                                                amendment_dir=attempt_dir / "astra_out" / "amendment", call_id=call_id)
    if errors:
        format_retry(ctrl, task, call_id, ["contract amendment invalid: " + e for e in errors])
        return
    assert staged is not None and new is not None
    proposal = review["contract_amendment"]
    if proposal["changes_user_requirement"] or diff["removed"] or diff["changed"]:
        question = {"summary": "Astra proposes a contract amendment that changes explicit user requirements",
                    "rationale": proposal["rationale"], "astra_declared_user_change": proposal["changes_user_requirement"],
                    "removed_user_requirements": diff["removed"], "changed_user_requirements": diff["changed"],
                    "new_contract_version": new["contract_version"], "staged_dir": str(staged),
                    "options": ["approve", "reject"]}
        reworded = ", ".join(diff["changed"]) or "none"
        dropped = ", ".join(diff["removed"]) or "none"
        ctrl.block(task, "missing_user_decision",
                   f"Astra proposes contract v{new['contract_version']}, which changes requirements you asked for: "
                   f"reworded {reworded}; dropped {dropped}. Only you can approve that.",
                   resume_state="ASTRA_REVIEWING", consume_call=call_id, decision=("amendment_approval", question),
                   ctx=ctx)
        return
    apply_amendment(ctrl, task, policy, staged, {"kind": "astra_amendment", "review_call": call_id,
                                                 "rationale": proposal["rationale"],
                                                 "affected_requirement_ids": proposal["affected_requirement_ids"]},
                    consume_call=call_id, ctx=ctx, extra_fields={"format_retries_used": 0, "repairs_since_review": 0})


def apply_amendment(ctrl: Any, task: dict[str, Any], policy: Policy, staged: Path, provenance: dict[str, Any], *,
                    consume_call: str | None = None, before: Callable[[Any], None] | None = None,
                    ctx: dict[str, Any] | None = None, extra_fields: dict[str, Any] | None = None,
                    to_state: str = "BUILDING") -> bool:
    """Freeze a staged amendment as the next contract version. Evidence bound to earlier versions is stale by
    construction (the binding includes the contract hash); the task resumes at `to_state`."""
    new = read_json(staged / "contract.json")
    architecture = (staged / "architecture.md").read_text(encoding="utf-8")
    version = new["contract_version"]
    version_dir = ctrl.paths(task["task_id"]).contract_version(version)
    exists = ctrl.store.one("SELECT 1 FROM contract_versions WHERE task_id=? AND version=?", (task["task_id"], version))
    if exists:
        raise ValueError(f"contract version {version} already recorded")
    remove_tree(version_dir)
    files = freeze_contract(version_dir, new, architecture, staged / "oracle")

    def _before(conn: Any) -> None:
        if before is not None:
            before(conn)
        conn.execute("INSERT INTO contract_versions(task_id, version, contract_hash, suite_hash, dir_path, files_json, "
                     "provenance_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
                     (task["task_id"], version, contract_hash(new), suite_hash(new, policy), str(version_dir),
                      json.dumps(files), json.dumps(provenance), utc_now()))

    revision_ctx = {"builder_mode": "contract_revision"} if to_state == "BUILDING" else {}
    return ctrl.transition(task, to_state, "contract_revised",
                           {"version": version, "contract_hash": contract_hash(new), "provenance": provenance},
                           consume_call=consume_call, before=_before, ctx={**(ctx or {}), **revision_ctx},
                           contract_version=version, **(extra_fields or {}))


def apply_staged(ctrl: Any, task: dict[str, Any], question: dict[str, Any], mark: Callable[[Any], None],
                 clear: dict[str, Any]) -> bool:
    policy = ctrl.policy(task)
    return apply_amendment(ctrl, task, policy, Path(question["staged_dir"]),
                           {"kind": "astra_amendment_user_approved", "decision_id": task["pending_decision_id"]},
                           before=mark, ctx={}, extra_fields=clear)
