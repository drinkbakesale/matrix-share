"""Operator-provisioned run configuration for one verification spec.

A live check sometimes needs normal run configuration that only the operator can
supply: an authorized run manifest created inside that very verification run, a
non-secret selector such as VOC_REDDIT_PROVIDER, or the name of a secret already
present in the worker's environment. `buildctl provision` records it on the task;
every run of that spec then copies the files into its fresh artifact directory and
sets the variables before the check starts.

The source file is snapshotted into the task directory with its sha256, so a later
edit of the operator's original changes nothing silently. Values given with --set
are stored in the task record and must not be secrets; secrets are passed by name
(--pass) from the worker's environment and a missing one fails the check loudly.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path, PurePosixPath
from typing import Any

from .util import BuildctlError, sha256_file, utc_now

_NAME = re.compile(r"^[A-Z_][A-Z0-9_]*$")
FAILURE_CLASS = "provisioning_failed"


def _rel(path: str) -> str:
    p = PurePosixPath(path)
    if p.is_absolute() or not p.parts or any(part in ("", ".", "..") for part in p.parts):
        raise BuildctlError(f"provisioned path must be relative inside the artifact directory: {path!r}")
    return p.as_posix()


def _pair(text: str, what: str) -> tuple[str, str]:
    if "=" not in text:
        raise BuildctlError(f"{what} must look like LEFT=RIGHT: {text!r}")
    left, right = text.split("=", 1)
    if not left or not right:
        raise BuildctlError(f"{what} must look like LEFT=RIGHT: {text!r}")
    return left, right


def _env_name(name: str) -> str:
    if not _NAME.match(name):
        raise BuildctlError(f"not an environment variable name: {name!r}")
    return name


def provision(ctrl: Any, task_id: str, spec_id: str, files: list[str], file_env: list[str],
              set_env: list[str], pass_env: list[str], note: str) -> dict[str, Any]:
    """Record (replace) the provisioning of one spec. Returns the stored record."""
    from .store import TERMINAL_STATES

    task = ctrl.task(task_id)
    if task["state"] in TERMINAL_STATES:
        raise BuildctlError(f"task is {task['state']}; nothing to provision")
    if not note.strip():
        raise BuildctlError("an operator authorization note is required")
    contract, _, _ = ctrl.contract(task)
    if spec_id not in {s["id"] for s in contract["verification_specs"]}:
        raise BuildctlError(f"{spec_id} is not a verification spec of the frozen contract")

    snap_dir = ctrl.paths(task_id).root / "provisioned" / spec_id
    record: dict[str, Any] = {"files": [], "env_files": {}, "set": {}, "pass": [],
                              "note": note, "provisioned_at": utc_now()}
    staged: list[tuple[Path, Path]] = []
    for item in files:
        rel, source = _pair(item, "--file")
        rel, src = _rel(rel), Path(source).expanduser().resolve()
        if not src.is_file():
            raise BuildctlError(f"--file source is not a file: {src}")
        staged.append((src, snap_dir / "files" / rel))
        record["files"].append({"path": rel, "source": str(src), "sha256": sha256_file(src)})
    paths = {f["path"] for f in record["files"]}
    for item in file_env:
        name, rel = _pair(item, "--file-env")
        rel = _rel(rel)
        if rel not in paths:
            raise BuildctlError(f"--file-env {name} names {rel!r}, which no --file provisions")
        record["env_files"][_env_name(name)] = rel
    for item in set_env:
        name, value = _pair(item, "--set")
        record["set"][_env_name(name)] = value
    record["pass"] = sorted({_env_name(n) for n in pass_env})
    clash = (set(record["env_files"]) & set(record["set"])) | (set(record["pass"]) & (
        set(record["env_files"]) | set(record["set"])))
    if clash:
        raise BuildctlError(f"variables provisioned twice: {sorted(clash)}")
    if not (record["files"] or record["set"] or record["pass"]):
        raise BuildctlError("nothing to provision")

    if snap_dir.exists():
        shutil.rmtree(snap_dir)
    for src, dst in staged:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    provisioned = dict(task["ctx"].get("provisioned", {}))
    provisioned[spec_id] = record
    if not ctrl.transition(task, task["state"], "verification_provisioned",
                           {"spec_id": spec_id, "note": note,
                            "files": [f["path"] for f in record["files"]],
                            "variables": sorted([*record["env_files"], *record["set"], *record["pass"]])},
                           ctx={"provisioned": provisioned}):
        raise BuildctlError("task changed while provisioning; run the command again")
    return record


def apply(task_root: Path, spec_id: str, record: dict[str, Any] | None, artifact_dir: Path,
          env: dict[str, str], source_env: dict[str, str]) -> list[dict[str, Any]]:
    """Copy the snapshots into this run's artifact directory and set the variables.
    Raises BuildctlError, never partially succeeds silently."""
    if not record:
        return []
    applied: list[dict[str, Any]] = []
    snap_dir = task_root / "provisioned" / spec_id / "files"
    for f in record["files"]:
        src, dst = snap_dir / f["path"], artifact_dir / f["path"]
        if not src.is_file() or sha256_file(src) != f["sha256"]:
            raise BuildctlError(f"provisioned snapshot {src} is missing or changed since it was recorded")
        if dst.exists():
            raise BuildctlError(f"{dst} already exists in a fresh artifact directory")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        applied.append({"path": str(dst), "sha256": f["sha256"]})
    for name, rel in record["env_files"].items():
        env[name] = str(artifact_dir / rel)
    env.update(record["set"])
    missing = [n for n in record["pass"] if n not in source_env]
    if missing:
        raise BuildctlError(f"provisioned variables absent from the worker environment: {missing}")
    for name in record["pass"]:
        env[name] = source_env[name]
    return applied
