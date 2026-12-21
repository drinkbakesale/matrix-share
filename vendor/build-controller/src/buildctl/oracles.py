"""Materialized oracles: stage, validate, approve and freeze candidate-written acceptance tests before they run.

A contract may leave an acceptance test for the builder to write (`oracle_state: needs_materialization`). That test
becomes authoritative only after an independent reviewer compares it with the frozen prose oracle, for these exact file
hashes. The approval is its own focused review before the test runs; it is never part of, and never waits for, the final
acceptance decision. The approved files are staged read-only under the task directory and copied from there into every
verification checkout, so the executed test is the approved one byte for byte.
"""

from __future__ import annotations

import os
import shutil
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from .contracts import syntax_error
from .util import IntegrityError, sha256_file, sha256_json
from .verification import materialized_files_hash
from .workspace import set_read_only

MISSING, INVALID, PENDING, APPROVED = "missing", "invalid", "pending", "approved"


@dataclass
class OracleStatus:
    spec_id: str
    state: str
    files_hash: str
    staged_dir: str | None
    detail: str

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def staged_root(ctrl: Any, task_id: str) -> Path:
    return ctrl.paths(task_id).root / "oracles"


def stage(ctrl: Any, task: dict[str, Any], spec: dict[str, Any], checkout: Path, contract_hash: str) -> OracleStatus:
    """Classify a materialized oracle in this checkout, staging a frozen copy of its files when they are well formed."""
    sid = spec["id"]
    missing = [rel for rel in spec["materialize_paths"] if not (checkout / rel).is_file()]
    if missing:
        return OracleStatus(sid, MISSING, "", None,
                            f"the contract requires the builder to write {missing} for {sid}; the candidate has none")
    files_hash = materialized_files_hash(checkout, spec)
    problems = [f"{rel}: {err}" for rel in spec["materialize_paths"] if (err := syntax_error(checkout / rel))]
    if problems:
        return OracleStatus(sid, INVALID, files_hash, None, "materialized oracle does not parse: " + "; ".join(problems))
    target = staged_root(ctrl, task["task_id"]) / sid / files_hash.split(":", 1)[1][:32]
    if not target.exists():
        tmp = target.parent / f".stage-{uuid.uuid4().hex[:8]}"
        for rel in spec["materialize_paths"]:
            dest = tmp / "files" / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(checkout / rel, dest)
        os.rename(tmp, target)  # rename before chmod: macOS cannot rename a read-only directory
        set_read_only(target)
    _verify_staged(target, spec, files_hash)
    approval = ctrl.store.one("SELECT review_id FROM oracle_approvals WHERE task_id=? AND spec_id=? AND files_hash=? "
                              "AND contract_hash=?", (task["task_id"], sid, files_hash, contract_hash))
    if approval is None:
        return OracleStatus(sid, PENDING, files_hash, str(target),
                            "materialized oracle awaits independent approval against its prose oracle")
    return OracleStatus(sid, APPROVED, files_hash, str(target), f"approved by review {approval['review_id']}")


def _verify_staged(target: Path, spec: dict[str, Any], files_hash: str) -> None:
    files = {}
    for rel in spec["materialize_paths"]:
        path = target / "files" / rel
        files[rel] = sha256_file(path) if path.is_file() else "missing"
    if sha256_json(files) != files_hash:
        raise IntegrityError(f"staged oracle for {spec['id']} no longer matches its hash {files_hash}")


def install(status: OracleStatus, spec: dict[str, Any], checkout: Path) -> None:
    """Copy the approved, frozen files over the checkout's copies so the executed test is the approved one."""
    if status.state != APPROVED or status.staged_dir is None:
        raise IntegrityError(f"oracle {spec['id']} is not approved; it cannot run as authoritative evidence")
    _verify_staged(Path(status.staged_dir), spec, status.files_hash)
    for rel in spec["materialize_paths"]:
        dest = checkout / rel
        if dest.exists():
            os.chmod(dest, 0o644)
        shutil.copyfile(Path(status.staged_dir) / "files" / rel, dest)

