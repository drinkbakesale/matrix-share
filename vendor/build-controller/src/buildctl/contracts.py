"""Architecture/acceptance contracts: validation, freezing, versioning, integrity."""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path
from typing import Any

from .policy import Policy
from .schemas import validation_errors
from .util import (BuildctlError, IntegrityError, any_glob, atomic_write_json, atomic_write_text, read_json,
                   sha256_file, sha256_json, sha256_text)

PLACEHOLDERS = {"candidate_dir", "oracle_dir", "junit_path", "artifact_dir", "python"}
_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")
_ARGV_PATH_RE = re.compile(r"\{(oracle_dir|candidate_dir)\}/([^\s:;,'\"=]+)")
IMPORT_TASK_PLACEHOLDER = "__assigned_on_import__"
# manual_evidence is never produced by the controller; review_evidence is produced by the named reviewer during review.
NON_EXECUTABLE_KINDS = {"manual_evidence", "review_evidence"}
REVIEW_ONLY_FIELDS = ("review_rubric", "reviewer_role")


def _safe_relative(path: str) -> bool:
    parts = Path(path).parts
    return bool(path) and not Path(path).is_absolute() and ".." not in parts


def contract_hash(contract: dict[str, Any]) -> str:
    return sha256_json(contract)


def suite_hash(contract: dict[str, Any], policy: Policy) -> str:
    profiles = sorted({spec["environment_profile"] for spec in contract["verification_specs"]})
    return sha256_json({
        "verification_specs": contract["verification_specs"],
        "oracle_artifacts": contract["oracle_artifacts"],
        "protected_paths": contract["protected_paths"],
        "environment_profiles": {name: policy.profile(name) for name in profiles},
    })


def load_bundle(root: Path) -> tuple[dict[str, Any] | None, str | None, list[str]]:
    errors = []
    contract = architecture = None
    contract_path, architecture_path = root / "contract.json", root / "architecture.md"
    if not contract_path.is_file():
        errors.append(f"missing {contract_path}")
    else:
        try:
            contract = read_json(contract_path)
        except ValueError as exc:
            errors.append(f"contract.json is not valid JSON: {exc}")
    if not architecture_path.is_file():
        errors.append(f"missing {architecture_path}")
    else:
        architecture = architecture_path.read_text(encoding="utf-8")
    return contract, architecture, errors


def validate_contract(contract: Any, *, architecture_text: str, oracle_root: Path, base_commit: str,
                      request_hash: str, task_id: str, policy: Policy,
                      allow_import_placeholder: bool = False, base_files: set[str] | None = None) -> list[str]:
    """Structural plus semantic validation. An empty list means the contract may be frozen.

    `base_files` (the base commit's tracked paths) enables the path-semantics probe: a check that runs a candidate file
    nobody will create, or an oracle file the bundle does not contain, is rejected before any build."""
    errors = validation_errors("contract", contract)
    if errors:
        return errors
    if contract["task_id"] != task_id and not (
            allow_import_placeholder and contract["task_id"] == IMPORT_TASK_PLACEHOLDER):
        errors.append(f"task_id {contract['task_id']!r} does not match task {task_id!r}")
    if contract["base_commit"] != base_commit:
        errors.append(f"base_commit {contract['base_commit']} does not match selected base {base_commit}")
    if contract["request_hash"] != request_hash:
        errors.append("request_hash does not match the stored original request")
    if contract["architecture_artifact_id"] != sha256_text(architecture_text):
        errors.append("architecture_artifact_id does not match sha256 of architecture.md")

    requirements = {r["id"]: r for r in contract["requirements"]}
    specs = {s["id"]: s for s in contract["verification_specs"]}
    oracles = {o["id"]: o for o in contract["oracle_artifacts"]}
    for label, items in (("requirement", contract["requirements"]),
                         ("verification spec", contract["verification_specs"]),
                         ("oracle artifact", contract["oracle_artifacts"]),
                         ("open question", contract["open_questions"])):
        seen: set[str] = set()
        for item in items:
            if item["id"] in seen:
                errors.append(f"duplicate {label} id {item['id']}")
            seen.add(item["id"])

    for req in contract["requirements"]:
        if req["criticality"] == "required" and not req["verification_ids"]:
            errors.append(f"required requirement {req['id']} has no verification method")
        for vid in req["verification_ids"]:
            if vid not in specs:
                errors.append(f"requirement {req['id']} references unknown verification {vid}")
            elif req["id"] not in specs[vid]["requirement_ids"]:
                errors.append(f"verification {vid} does not list requirement {req['id']}")

    for spec in contract["verification_specs"]:
        sid = spec["id"]
        for rid in spec["requirement_ids"]:
            if rid not in requirements:
                errors.append(f"verification {sid} references unknown requirement {rid}")
            elif sid not in requirements[rid]["verification_ids"]:
                errors.append(f"requirement {rid} does not list verification {sid}")
        if spec["kind"] in NON_EXECUTABLE_KINDS:
            if spec["argv"] or spec["result_parser"] != "none":
                errors.append(f"{spec['kind']} verification {sid} must have empty argv and result_parser none")
            live = policy.profile(spec["environment_profile"])
            if spec["network_policy"] == "required" or (live is not None and live["network"]):
                errors.append(f"{spec['kind']} verification {sid} needs a live environment, but the controller "
                              "never runs non-executable evidence, so it can only block; make it an executable check "
                              "(argv, result parser, expected tests) that reaches the pod through POD_DISPATCH_URL")
            if spec["kind"] == "review_evidence":
                if len((spec.get("review_rubric") or "").strip()) < 20:
                    errors.append(f"review_evidence verification {sid} needs a review_rubric naming what the reviewer "
                                  "must check (at least a sentence)")
                if not spec.get("reviewer_role"):
                    errors.append(f"review_evidence verification {sid} needs reviewer_role")
                if spec["oracle_state"] != "frozen" or spec["expected_test_ids"]:
                    errors.append(f"review_evidence verification {sid} has no tests or materialized oracle")
            elif any(field in spec for field in REVIEW_ONLY_FIELDS):
                errors.append(f"manual_evidence verification {sid} cannot carry review fields; use kind "
                              "review_evidence when a reviewer can assess it")
        else:
            if any(field in spec for field in REVIEW_ONLY_FIELDS):
                errors.append(f"executable verification {sid} cannot carry review_rubric/reviewer_role")
            if not spec["argv"]:
                errors.append(f"verification {sid} has no argv")
            if spec["result_parser"] == "none":
                errors.append(f"verification {sid} needs a result parser; exit status alone cannot pass")
            if not spec["expected_test_ids"]:
                errors.append(f"verification {sid} lists no expected tests; zero tests cannot pass")
        if spec["result_parser"] == "json_assertions" and not spec["artifact_paths"]:
            errors.append(f"verification {sid} uses json_assertions but lists no artifact_paths")
        for skip in spec["allowed_skips"]:
            if skip not in spec["expected_test_ids"]:
                errors.append(f"verification {sid} allows skip of unexpected test {skip}")
        for oid in spec["oracle_artifact_ids"]:
            if oid not in oracles:
                errors.append(f"verification {sid} references unknown oracle artifact {oid}")
        if spec["oracle_state"] == "needs_materialization" and not spec["materialize_paths"]:
            errors.append(f"verification {sid} needs materialization but lists no materialize_paths")
        if spec["oracle_state"] == "frozen" and spec["materialize_paths"]:
            errors.append(f"verification {sid} is frozen but lists materialize_paths")
        for element in spec["argv"]:
            for name in _PLACEHOLDER_RE.findall(element):
                if name not in PLACEHOLDERS:
                    errors.append(f"verification {sid} uses unknown placeholder {{{name}}}")
        if policy.profile(spec["environment_profile"]) is None:
            errors.append(f"verification {sid} uses undefined environment profile {spec['environment_profile']}")
        for rel in [*spec["materialize_paths"], *spec["artifact_paths"]]:
            if not _safe_relative(rel):
                errors.append(f"verification {sid} path {rel!r} must be relative without '..'")

    for field in ("expected_change_areas", "protected_paths"):
        for rel in contract[field]:
            if not _safe_relative(rel):
                errors.append(f"{field} entry {rel!r} must be relative without '..'")

    for oracle in contract["oracle_artifacts"]:
        if not _safe_relative(oracle["path"]):
            errors.append(f"oracle artifact {oracle['id']} path must be relative without '..'")
            continue
        file_path = oracle_root / oracle["path"]
        if not file_path.is_file():
            rel = oracle["path"]
            hint = ""
            if rel.startswith("oracle/") and (oracle_root / rel[len("oracle/"):]).is_file():
                hint = f" (paths are relative to oracle/: use {rel[len('oracle/'):]!r}, not {rel!r})"
            errors.append(f"oracle artifact {oracle['id']} file missing: {rel}{hint}")
        elif sha256_file(file_path) != oracle["sha256"]:
            errors.append(f"oracle artifact {oracle['id']} sha256 does not match {oracle['path']}")
    errors += dependency_errors(contract)
    if base_files is not None:
        errors += argv_path_errors(contract, base_files)
    return errors + oracle_syntax_errors(contract, oracle_root)


def correct_oracle_paths(contract: Any, oracle_root: Path) -> list[dict[str, str]]:
    """Deterministic, provenance-recorded correction of one known bundle mistake: oracle paths written as
    `oracle/x.py` although paths are relative to oracle/. Applied only when the unprefixed file exists and the prefixed
    one does not, so the meaning is unambiguous. Nothing else in the contract is touched."""
    if not isinstance(contract, dict):
        return []
    corrections: list[dict[str, str]] = []
    moved: dict[str, str] = {}
    for oracle in contract.get("oracle_artifacts") or []:
        path = str(oracle.get("path") or "")
        if path.startswith("oracle/") and not (oracle_root / path).is_file() and (oracle_root / path[7:]).is_file():
            oracle["path"] = moved[path] = path[7:]
            corrections.append({"field": f"oracle_artifacts[{oracle.get('id')}].path", "from": path, "to": path[7:]})
    for spec in contract.get("verification_specs") or []:
        argv = spec.get("argv") or []
        for index, element in enumerate(argv):
            for old, new in moved.items():
                if isinstance(element, str) and "{oracle_dir}/" + old in element:
                    argv[index] = element = element.replace("{oracle_dir}/" + old, "{oracle_dir}/" + new)
                    corrections.append({"field": f"verification_specs[{spec.get('id')}].argv[{index}]",
                                        "from": "{oracle_dir}/" + old, "to": "{oracle_dir}/" + new})
    return corrections


def dependency_errors(contract: dict[str, Any]) -> list[str]:
    """Evidence dependencies must name known specs, point from review evidence (or executable checks) to executable
    evidence, and never form a cycle: a cycle is a prerequisite that can never be satisfied."""
    specs = {s["id"]: s for s in contract["verification_specs"]}
    errors = []
    for spec in contract["verification_specs"]:
        for dep in spec.get("depends_on", []):
            if dep == spec["id"]:
                errors.append(f"verification {spec['id']} depends on itself")
            elif dep not in specs:
                errors.append(f"verification {spec['id']} depends on unknown verification {dep}")
            elif specs[dep]["kind"] in NON_EXECUTABLE_KINDS and spec["kind"] not in NON_EXECUTABLE_KINDS:
                errors.append(f"executable verification {spec['id']} cannot depend on {specs[dep]['kind']} {dep}: "
                              "review evidence is produced after executable checks")
    if errors:
        return errors
    state: dict[str, int] = {}

    def visit(node: str, trail: list[str]) -> list[str] | None:
        state[node] = 1
        for dep in specs[node].get("depends_on", []):
            if state.get(dep) == 1:
                return [*trail, node, dep]
            if state.get(dep) is None:
                found = visit(dep, [*trail, node])
                if found:
                    return found
        state[node] = 2
        return None

    for sid in specs:
        if state.get(sid) is None:
            cycle = visit(sid, [])
            if cycle:
                return [f"verification dependencies form a cycle: {' -> '.join(cycle)}"]
    return []


def dependency_order(contract: dict[str, Any]) -> list[dict[str, Any]]:
    """Specs in an order where every dependency comes first (contract order otherwise). Assumes no cycles."""
    specs = {s["id"]: s for s in contract["verification_specs"]}
    done: set[str] = set()
    ordered: list[dict[str, Any]] = []

    def place(sid: str) -> None:
        if sid in done:
            return
        done.add(sid)
        for dep in specs[sid].get("depends_on", []):
            if dep in specs:
                place(dep)
        ordered.append(specs[sid])

    for spec in contract["verification_specs"]:
        place(spec["id"])
    return ordered


def argv_path_errors(contract: dict[str, Any], base_files: set[str]) -> list[str]:
    """Path semantics before a build: `{oracle_dir}/X` must be in the bundle; `{candidate_dir}/Y` must exist at the base
    or be something the build is expected to create (an expected change area or a materialize path)."""
    oracle_paths = {o["path"] for o in contract["oracle_artifacts"]}
    areas = contract["expected_change_areas"]
    errors = []
    for spec in contract["verification_specs"]:
        creatable = [*areas, *spec["materialize_paths"]]
        for element in spec["argv"]:
            for root, rel in _ARGV_PATH_RE.findall(element):
                rel = rel.rstrip("/")
                if root == "oracle_dir":
                    if rel not in oracle_paths and not any(p.startswith(rel + "/") for p in oracle_paths):
                        errors.append(f"verification {spec['id']} runs {{oracle_dir}}/{rel}, which is not an oracle "
                                      "artifact in this bundle")
                elif not (rel in base_files or any(f.startswith(rel + "/") for f in base_files)
                          or any_glob(rel, creatable) or any(a.rstrip("/*").startswith(rel) for a in creatable)):
                    errors.append(f"verification {spec['id']} runs {{candidate_dir}}/{rel}, which is neither in the "
                                  "base commit nor in expected_change_areas/materialize_paths: no build would create "
                                  "it where the check looks")
    return errors


def evidence_equivalence_errors(old: dict[str, Any], new: dict[str, Any]) -> list[str]:
    """A manual_evidence spec may leave a contract only through a documented equivalent: a review_evidence spec (or an
    executable check) covering the same requirements whose rubric preserves the original criteria verbatim."""
    new_specs = {s["id"]: s for s in new["verification_specs"]}
    unchanged = [s for s in old["verification_specs"] if new_specs.get(s["id"]) == s]
    errors = []
    for spec in old["verification_specs"]:
        if spec["kind"] != "manual_evidence":
            continue
        replacement = new_specs.get(spec["id"])
        if replacement is not None and replacement["kind"] == "manual_evidence":
            continue
        # Only a new or changed spec can replace it: checks that already stood beside the manual evidence did not.
        covering = [s for s in new["verification_specs"] if s["kind"] != "manual_evidence" and s not in unchanged
                    and set(spec["requirement_ids"]) <= set(s["requirement_ids"])]
        if not covering:
            errors.append(f"manual evidence {spec['id']} was removed without an equivalent check covering "
                          f"{spec['requirement_ids']}")
            continue
        criteria = spec["prose_oracle"].strip()
        preserved = any(s["kind"] != "review_evidence" or criteria in (s.get("review_rubric") or "")
                        for s in covering)
        if criteria and not preserved:
            errors.append(f"manual evidence {spec['id']} became review evidence whose rubric does not preserve the "
                          "original criteria verbatim")
    return errors


def oracle_syntax_errors(contract: dict[str, Any], oracle_root: Path) -> list[str]:
    """Reject an oracle that cannot even parse, at planning time rather than twenty minutes into a build."""
    errors = []
    for oracle in contract["oracle_artifacts"]:
        path = oracle_root / oracle["path"]
        if not path.is_file():
            continue
        problem = syntax_error(path)
        if problem:
            errors.append(f"oracle artifact {oracle['id']} ({oracle['path']}) does not parse: {problem}")
    return errors


def syntax_error(path: Path) -> str | None:
    """Why a Python or JavaScript file cannot even parse, or None. Other file types are not checked."""
    import subprocess

    if path.suffix == ".py":
        try:
            compile(path.read_text(encoding="utf-8"), str(path), "exec")
        except (SyntaxError, ValueError, UnicodeDecodeError) as exc:
            return str(exc)
    elif path.suffix in {".js", ".cjs", ".mjs"} and shutil.which("node"):
        try:
            proc = subprocess.run(["node", "--check", str(path)], capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError):
            return None  # no usable node here; the check runs where node exists
        if proc.returncode != 0:
            return proc.stderr.strip()[:300]
    return None


def blocking_questions(contract: dict[str, Any]) -> list[dict[str, Any]]:
    return [q for q in contract["open_questions"] if q["blocking"]]


def freeze_contract(version_dir: Path, contract: dict[str, Any], architecture_text: str,
                    oracle_root: Path) -> dict[str, str]:
    """Copy a validated contract into a controller-owned version directory, read-only."""
    if version_dir.exists():
        raise BuildctlError(f"contract version directory already exists: {version_dir}")
    version_dir.mkdir(parents=True)
    files = {
        "contract.json": atomic_write_json(version_dir / "contract.json", contract),
        "architecture.md": atomic_write_text(version_dir / "architecture.md", architecture_text),
    }
    for oracle in contract["oracle_artifacts"]:
        target = version_dir / "oracle" / oracle["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(oracle_root / oracle["path"], target)
        files[f"oracle/{oracle['path']}"] = sha256_file(target)
    for path in version_dir.rglob("*"):
        if path.is_file():
            os.chmod(path, 0o444)
    # Directories too: running the frozen oracle (e.g. a builder's development check) must not be able
    # to add __pycache__ or other files beside it. This is protection against accidents, not hostile users.
    for dirpath, _dirnames, _filenames in os.walk(version_dir, topdown=False):
        os.chmod(dirpath, 0o555)
    return files


def verify_frozen(version_dir: Path, files: dict[str, str]) -> None:
    """Raise IntegrityError if any frozen contract file changed, disappeared or was added."""
    problems = []
    for rel, expected in files.items():
        path = version_dir / rel
        if not path.is_file():
            problems.append(f"missing {rel}")
        elif sha256_file(path) != expected:
            problems.append(f"modified {rel}")
    for path in version_dir.rglob("*"):
        if path.is_file() and path.relative_to(version_dir).as_posix() not in files:
            problems.append(f"unexpected file {path.relative_to(version_dir).as_posix()}")
    if problems:
        raise IntegrityError("frozen contract integrity violation: " + "; ".join(problems))


def required_ids(contract: dict[str, Any]) -> list[str]:
    return [r["id"] for r in contract["requirements"] if r["criticality"] == "required"]


def specs_by_id(contract: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {s["id"]: s for s in contract["verification_specs"]}


def requirement_diff(old: dict[str, Any], new: dict[str, Any]) -> dict[str, list[str]]:
    """Which user-explicit requirements an amendment removes or weakens."""
    new_reqs = {r["id"]: r for r in new["requirements"]}
    removed, weakened = [], []
    for req in old["requirements"]:
        if req["origin"] != "user_explicit":
            continue
        replacement = new_reqs.get(req["id"])
        if replacement is None:
            removed.append(req["id"])
            continue
        for key in ("behavior", "acceptance_rule", "criticality", "origin"):
            if replacement[key] != req[key]:
                weakened.append(req["id"])
                break
    return {"removed": removed, "changed": weakened}
