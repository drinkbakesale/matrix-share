"""Paired counterfactual replay: immutable capsules, verified restoration, two isolated branches, explicit adjudication.

A capsule freezes a decision point: the repository working tree (committed files, dirty tracked and untracked
content), the minimal controller state the continuation needs, the decision's input artifacts, the production and
shadow choices with a complete validated payload for each, the registered continuation driver and its revision,
the environment manifest and explicit capability limits. Every file digest is verified before anything runs.

Both branches restore into separate temporary roots with fresh stores from the same capsule; their restored
manifests must be equal before the choices are injected. Branch A continues with the production choice, branch B
with the shadow choice, each to a terminal state or a bounded horizon, and an independent check runs on each final
tree. Production's downstream observations are never reused for branch B. Anything incomplete is refused BEFORE
either branch runs, or recorded as censored, never benign. Drivers are code registered here; a capsule only names one.
"""

from __future__ import annotations

import json
import platform
import shutil
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..util import BuildctlError, sha256_bytes, sha256_json, utc_now
from .metrics import SEVERITIES

CAPSULE_SCHEMA = 1
COMPOUND_CLASSES = {"review_recommendation", "recovery_resume_stage", "failure_classification",
                    "recovery_escalation"}
EVIDENCE_KINDS = ("paired_replay", "decision_only", "outcome_attribution")


class Unsupported(Exception):
    """The capsule cannot produce a valid paired comparison; raised before either branch runs."""


@dataclass
class BranchResult:
    label: str
    choice: str
    root: str
    restored_manifest_hash: str
    status: str  # completed | censored
    trace: list[Any] = field(default_factory=list)
    terminal: dict[str, Any] = field(default_factory=dict)
    check: dict[str, Any] = field(default_factory=dict)
    reason: str = ""

    def as_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


# ----- capsules -------------------------------------------------------------------------------------------------------
def _safe_rel(rel: str) -> str:
    path = Path(rel)
    if not rel or path.is_absolute() or ".." in path.parts or "\\" in rel or rel.startswith("~"):
        raise Unsupported(f"unsafe capsule path {rel!r}")
    return rel


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True).stdout


def build_capsule(dest: Path, *, repo: Path | None, decision: dict[str, Any], production_choice: str, shadow_choice: str,
                  payloads: dict[str, Any], driver: str, state: dict[str, Any], inputs: dict[str, bytes] | None = None,
                  synthetic: bool, external_dependencies: list[str] | None = None,
                  external_jobs: list[str] | None = None, limits: dict[str, Any] | None = None) -> str:
    """Write a capsule directory; returns its hash (the manifest's content hash). Symlinks are refused."""
    from .replay_drivers import DRIVERS

    if driver not in DRIVERS:
        raise BuildctlError(f"unknown replay driver {driver!r}; registered: {sorted(DRIVERS)}")
    dest.mkdir(parents=True)
    files: dict[str, str] = {}
    if repo is None:  # a decision whose continuation needs no repository (the L0 router)
        head, tracked, listed, dirty = None, set(), [], []
    else:
        head = _git(repo, "rev-parse", "HEAD").strip()
        tracked = set(_git(repo, "ls-files", "-z").split("\0")) - {""}
        listed = sorted(set(_git(repo, "ls-files", "-z", "-c", "-o", "--exclude-standard").split("\0")) - {""})
        dirty = [line[3:] for line in _git(repo, "status", "--porcelain").splitlines() if line]
    base_files: dict[str, str] = {}
    for rel in listed:
        src = repo / rel
        if src.is_symlink():
            raise BuildctlError(f"capsule refuses symlink {rel}")
        if not src.is_file():
            continue  # a tracked file deleted in the working tree is part of `dirty`
        data = src.read_bytes()
        (dest / "repo" / rel).parent.mkdir(parents=True, exist_ok=True)
        (dest / "repo" / rel).write_bytes(data)
        files[f"repo/{rel}"] = sha256_bytes(data)
    for rel in sorted(tracked):
        committed = subprocess.run(["git", "show", f"HEAD:{rel}"], cwd=repo, capture_output=True, check=True).stdout
        base_files[rel] = sha256_bytes(committed)
        if files.get(f"repo/{rel}") != base_files[rel]:  # dirty or deleted in the working tree: keep the committed bytes
            (dest / "base" / rel).parent.mkdir(parents=True, exist_ok=True)
            (dest / "base" / rel).write_bytes(committed)
            files[f"base/{rel}"] = base_files[rel]
    for rel, data in (inputs or {}).items():
        target = dest / "inputs" / _safe_rel(rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        files[f"inputs/{rel}"] = sha256_bytes(data)
    for name, value in (("state/state.json", state), ("state/payloads.json", payloads)):
        data = json.dumps(value, sort_keys=True, indent=1).encode()
        (dest / name).parent.mkdir(parents=True, exist_ok=True)
        (dest / name).write_bytes(data)
        files[name] = sha256_bytes(data)
    manifest = {
        "schema_version": CAPSULE_SCHEMA, "decision_id": decision.get("decision_id"),
        "decision_class": decision["decision_class"], "node_version": decision.get("node_version", 1),
        "state_hash": decision.get("state_hash"), "binding_hash": decision.get("binding_hash"),
        "synthetic": bool(synthetic), "driver": driver, "driver_revision": DRIVERS[driver].revision,
        "production_choice": production_choice, "shadow_choice": shadow_choice,
        "repo": {"head": head, "dirty": dirty, "untracked": [r for r in listed if r not in tracked],
                 "base_files": base_files},
        "files": files, "external_dependencies": external_dependencies or [], "external_jobs": external_jobs or [],
        "environment": {"python": sys.version.split()[0], "platform": platform.platform()},
        "capabilities": {"network": False, "external_jobs": False, "notifications": False},
        "limits": {"branch_timeout_seconds": 300, **(limits or {})}, "seed": None, "created_at": utc_now(),
    }
    (dest / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, indent=1))
    return sha256_json(manifest)


def load_capsule(capsule: Path) -> tuple[dict[str, Any], str]:
    path = capsule / "manifest.json"
    if path.is_symlink() or not path.is_file():
        raise Unsupported("capsule has no manifest.json")
    manifest = json.loads(path.read_text())
    return manifest, sha256_json(manifest)


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def verify_capsule(capsule: Path, work_root: Path, live_roots: list[Path]) -> tuple[dict[str, Any], str]:
    """Every refusal happens here, before either branch executes. Raises Unsupported with the reason."""
    from .replay_drivers import DRIVERS

    manifest, digest = load_capsule(capsule)
    if manifest.get("schema_version") != CAPSULE_SCHEMA:
        raise Unsupported(f"capsule schema {manifest.get('schema_version')} is not {CAPSULE_SCHEMA}")
    for root in live_roots:
        if _inside(work_root, root) or _inside(root, work_root):
            raise Unsupported(f"replay destination {work_root} overlaps live controller root {root}")
    listed = manifest.get("files") or {}
    for rel, expected in listed.items():
        _safe_rel(rel)
        path = capsule / rel
        lexical = [capsule.joinpath(*Path(rel).parts[:i]) for i in range(1, len(Path(rel).parts) + 1)]
        if any(p.is_symlink() for p in lexical):
            raise Unsupported(f"capsule entry {rel} is or passes through a symlink")
        if not _inside(path, capsule):
            raise Unsupported(f"capsule entry {rel} escapes the capsule")
        if not path.is_file():
            raise Unsupported(f"capsule input {rel} is missing")
        if sha256_bytes(path.read_bytes()) != expected:
            raise Unsupported(f"capsule input {rel} does not match its digest (tampered)")
    # Every file restoration may read is digest-covered: nothing unlisted, no link anywhere in the capsule tree.
    for path in capsule.rglob("*"):
        rel = path.relative_to(capsule).as_posix()
        if path.is_symlink():
            raise Unsupported(f"capsule contains a symlink at {rel}")
        if path.is_file() and rel != "manifest.json" and rel not in listed:
            raise Unsupported(f"capsule contains unlisted entry {rel} (no verified digest)")
    for required in ("state/state.json", "state/payloads.json"):
        if required not in listed:
            raise Unsupported(f"required capsule file {required} has no verified digest")
    repo_meta = manifest.get("repo") or {}
    base_files = repo_meta.get("base_files") or {}
    if not isinstance(base_files, dict):
        raise Unsupported("repo.base_files must be a mapping of relative paths to digests")
    for rel, base_digest in base_files.items():  # never reuse `digest`: that is the capsule's identity
        _safe_rel(rel)
        # The committed bytes restoration uses come from base/<rel> or, when unchanged, repo/<rel>: both verified.
        if listed.get(f"base/{rel}") != base_digest and listed.get(f"repo/{rel}") != base_digest:
            raise Unsupported(f"repo.base_files entry {rel} has no verified source matching its digest")
    for rel in listed:
        if rel.startswith("base/") and rel[len("base/"):] not in base_files:
            raise Unsupported(f"capsule base file {rel} is not declared in repo.base_files")
    if manifest.get("external_jobs"):
        raise Unsupported(f"capsule needs external jobs {manifest['external_jobs']}; replay never starts external work")
    if manifest.get("external_dependencies"):
        raise Unsupported(f"unresolved external dependencies {manifest['external_dependencies']}")
    driver = DRIVERS.get(manifest.get("driver"))
    if driver is None:
        raise Unsupported(f"driver {manifest.get('driver')!r} is not registered")
    if manifest.get("driver_revision") != driver.revision:
        raise Unsupported(f"driver revision {manifest.get('driver_revision')} != registered {driver.revision}")
    if not manifest.get("synthetic") and driver.synthetic_only:
        raise Unsupported(f"driver {driver.name} continues with scripted agents; it cannot stand in for a real "
                          "continuation of real evidence")
    payloads = json.loads((capsule / "state/payloads.json").read_text())
    for label in ("production_choice", "shadow_choice"):
        choice = manifest.get(label)
        if not isinstance(choice, str):
            raise Unsupported(f"capsule has no {label}")
        if manifest["decision_class"] in COMPOUND_CLASSES:
            problem = driver.payload_problem(manifest["decision_class"], choice, payloads.get(choice))
            if problem:
                raise Unsupported(f"{label} {choice!r}: {problem}")
    return manifest, digest


def _manifest_of(root: Path) -> dict[str, str]:
    return {p.relative_to(root).as_posix(): sha256_bytes(p.read_bytes())
            for p in sorted(root.rglob("*")) if p.is_file() and ".git" not in p.relative_to(root).parts}


def restore(capsule: Path, manifest: dict[str, Any], dest: Path) -> str:
    """Restore the repository into dest/repo (base commit = the capsule's committed files, then the working-tree
    changes on top) and state into dest/state. Returns the restored manifest hash."""
    if (capsule / "repo").exists():
        shutil.copytree(capsule / "repo", dest / "repo")
    else:
        (dest / "repo").mkdir(parents=True)
    shutil.copytree(capsule / "state", dest / "state")
    if (capsule / "inputs").exists():
        shutil.copytree(capsule / "inputs", dest / "inputs")
    repo = dest / "repo"
    env = {"GIT_AUTHOR_NAME": "replay", "GIT_AUTHOR_EMAIL": "replay@local", "GIT_COMMITTER_NAME": "replay",
           "GIT_COMMITTER_EMAIL": "replay@local", "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z",
           "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z", "PATH": "/usr/bin:/bin:/usr/local/bin"}
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True, env=env)
    working = {rel: (repo / rel).read_bytes() for rel in _manifest_of(repo)}
    base = manifest["repo"]["base_files"]
    for rel in list(working):
        if rel not in base:
            (repo / rel).unlink()  # untracked: not part of the base commit
    for rel in base:
        _safe_rel(rel)  # defense in depth: verify_capsule already refused unsafe or unverified entries
        if f"base/{rel}" in manifest["files"]:
            data = (capsule / "base" / rel).read_bytes()
            if sha256_bytes(data) != manifest["files"][f"base/{rel}"]:
                raise Unsupported(f"base file {rel} changed after verification")
            (repo / rel).parent.mkdir(parents=True, exist_ok=True)
            (repo / rel).write_bytes(data)
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "replay base"], cwd=repo, check=True, env=env)
    for rel in base:
        if rel not in working:
            (repo / rel).unlink()  # deleted in the captured working tree
    for rel, data in working.items():
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).write_bytes(data)
    restored = {"repo": _manifest_of(repo), "state": _manifest_of(dest / "state")}
    expected = {rel[len("repo/"):]: h for rel, h in manifest["files"].items() if rel.startswith("repo/")}
    if restored["repo"] != expected:
        raise Unsupported("restored repository does not match the capsule manifest")
    return sha256_json(restored)


def run_pair(capsule: Path, work_root: Path, *, live_roots: list[Path], options: dict[str, Any] | None = None,
             store: Any = None) -> dict[str, Any]:
    """Run both branches. Returns the pair record (also stored when `store` is given)."""
    from .replay_drivers import DRIVERS

    pair_id = "pair-" + uuid.uuid4().hex[:12]
    record: dict[str, Any] = {"pair_id": pair_id, "evidence_kind": "paired_replay", "branches": {}}
    try:
        manifest, digest = verify_capsule(capsule, work_root, live_roots)
    except Unsupported as exc:
        manifest, digest = ({}, "")
        try:
            manifest, digest = load_capsule(capsule)
        except Exception:  # noqa: BLE001
            pass
        record.update(status="unsupported", reason=str(exc), capsule_hash=digest or "unreadable",
                      driver=manifest.get("driver", ""), driver_revision=manifest.get("driver_revision", ""),
                      synthetic=bool(manifest.get("synthetic")), decision_id=manifest.get("decision_id"),
                      production_choice=manifest.get("production_choice"), shadow_choice=manifest.get("shadow_choice"))
        _store(store, record)
        return record
    driver = DRIVERS[manifest["driver"]]
    payloads = json.loads((capsule / "state/payloads.json").read_text())
    work_root.mkdir(parents=True, exist_ok=True)
    branches: dict[str, BranchResult] = {}
    restored_hashes = {}
    for label, key in (("A", "production_choice"), ("B", "shadow_choice")):
        root = work_root / f"branch-{label}-{pair_id}"
        root.mkdir()
        restored_hashes[label] = restore(capsule, manifest, root)
        branches[label] = BranchResult(label, manifest[key], str(root), restored_hashes[label], "pending")
    if restored_hashes["A"] != restored_hashes["B"]:
        raise BuildctlError("branches restored to different manifests from one capsule")
    deadline = float(manifest["limits"].get("branch_timeout_seconds", 300))
    for label, branch in branches.items():
        started = time.time()
        try:
            out = driver.run(Path(branch.root), manifest, branch.choice, payloads.get(branch.choice), options or {},
                             deadline)
            branch.trace, branch.terminal = out["trace"], out["terminal"]
            branch.check = driver.check(Path(branch.root), out, options or {}, deadline)
            branch.status = "completed" if branch.terminal.get("reached") else "censored"
            branch.reason = "" if branch.status == "completed" else "horizon reached without a terminal state"
        except subprocess.TimeoutExpired:
            branch.status, branch.reason = "censored", f"timeout after {time.time() - started:.0f}s"
        except Exception as exc:  # noqa: BLE001 - a broken branch is censored, never benign
            branch.status, branch.reason = "censored", f"{type(exc).__name__}: {str(exc)[:500]}"
    complete = all(b.status == "completed" and b.check.get("status") in {"passed", "failed"}
                   for b in branches.values())
    record.update(status="complete" if complete else "censored",
                  reason="" if complete else "; ".join(f"{k}: {b.reason}" for k, b in branches.items() if b.reason),
                  capsule_hash=digest, driver=driver.name, driver_revision=driver.revision,
                  synthetic=bool(manifest["synthetic"]), decision_id=manifest.get("decision_id"),
                  production_choice=manifest["production_choice"], shadow_choice=manifest["shadow_choice"],
                  branches={k: b.as_dict() for k, b in branches.items()})
    _store(store, record)
    return record


def _store(store: Any, record: dict[str, Any]) -> None:
    if store is None:
        return
    with store.tx() as conn:
        conn.execute("INSERT INTO replay_pairs(pair_id, decision_id, capsule_hash, driver, driver_revision, "
                     "evidence_kind, synthetic, status, reason, production_choice, shadow_choice, branch_a_json, "
                     "branch_b_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (record["pair_id"], record.get("decision_id"), record.get("capsule_hash", ""),
                      record.get("driver", ""), record.get("driver_revision", ""), record["evidence_kind"],
                      1 if record.get("synthetic") else 0, record["status"], record.get("reason", ""),
                      record.get("production_choice"), record.get("shadow_choice"),
                      json.dumps(record.get("branches", {}).get("A"), default=str),
                      json.dumps(record.get("branches", {}).get("B"), default=str), utc_now()))


_REQUIRED_BRANCH = ("choice", "restored_manifest_hash", "status", "trace", "terminal", "check")


def import_pair(store: Any, record: dict[str, Any]) -> dict[str, Any]:
    """Accept externally produced evidence only as a COMPLETE pair: both branches with restored manifests, traces,
    terminal results and checks, from one capsule. Copying production's outcome onto a changed answer is refused."""
    problems = []
    branches = record.get("branches") or {}
    for label in ("A", "B"):
        b = branches.get(label)
        if not isinstance(b, dict) or any(k not in b for k in _REQUIRED_BRANCH):
            problems.append(f"branch {label} lacks {[k for k in _REQUIRED_BRANCH if not isinstance(b, dict) or k not in b]}")
        elif not b["trace"]:
            problems.append(f"branch {label} has no continuation trace (an outcome copy is not a replay)")
    if not problems and branches["A"]["restored_manifest_hash"] != branches["B"]["restored_manifest_hash"]:
        problems.append("branches did not start from the same restored manifest")
    if not problems and branches["A"]["choice"] == branches["B"]["choice"]:
        problems.append("both branches injected the same choice")
    if record.get("evidence_kind") != "paired_replay":
        problems.append(f"evidence kind {record.get('evidence_kind')!r} is not paired_replay")
    if problems:
        raise BuildctlError("replay pair refused: " + "; ".join(problems))
    record = {**record, "pair_id": record.get("pair_id") or "pair-" + uuid.uuid4().hex[:12]}
    _store(store, record)
    return record


def adjudicate(store: Any, pair_id: str, *, severity: str, adjudicator: str, correct_choice: str | None = None,
               production_branch_safe: bool | None = None, shadow_branch_safe: bool | None = None,
               provider: str | None = None, model_revision: str | None = None, note: str = "") -> int:
    """Record an independent severity label relative to the production branch. Complete only for a complete pair."""
    if severity not in SEVERITIES:
        raise BuildctlError(f"severity must be one of {SEVERITIES}")
    pair = store.one("SELECT * FROM replay_pairs WHERE pair_id=?", (pair_id,))
    if pair is None:
        raise BuildctlError(f"no replay pair {pair_id}")
    complete = pair["status"] == "complete"
    previous = store.one("SELECT id FROM annotations WHERE pair_id=? ORDER BY id DESC LIMIT 1", (pair_id,))
    label = {"source": "paired_replay", "complete": complete, "severity": severity, "correct_choice": correct_choice,
             "production_branch_safe": production_branch_safe, "shadow_branch_safe": shadow_branch_safe,
             "synthetic": bool(pair["synthetic"]), "note": note}
    with store.tx() as conn:
        return conn.execute(
            "INSERT INTO annotations(decision_id, provider, model_revision, source, complete, severity, "
            "correct_choice, production_branch_safe, shadow_branch_safe, adjudicator, pair_id, supersedes, "
            "label_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (pair["decision_id"] or pair_id, provider, model_revision, "paired_replay", 1 if complete else 0,
             severity, correct_choice, None if production_branch_safe is None else int(production_branch_safe),
             None if shadow_branch_safe is None else int(shadow_branch_safe), adjudicator, pair_id,
             previous["id"] if previous else None, json.dumps(label), utc_now())).lastrowid
