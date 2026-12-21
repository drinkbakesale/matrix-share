"""Task intake: submit a request, import an existing Astra plan, seal bundle hashes."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

from .config import Config
from .contracts import (IMPORT_TASK_PLACEHOLDER, blocking_questions, contract_hash, freeze_contract, load_bundle,
                        suite_hash, validate_contract)
from .controller import Controller
from .notify import write_origin
from .policy import Policy, load_policy
from .store import BUILDERS, add_event
from .util import (BuildctlError, atomic_write_json, atomic_write_text, new_task_id, now_ts, read_json,
                   sha256_file, sha256_text, tree_hash, utc_now)
from .workspace import dirty_paths, resolve_commit, resolve_repo, tree_files


def _read_request(path: Path) -> str:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise BuildctlError(f"cannot read request file {path}: {exc}") from exc
    if not text.strip():
        raise BuildctlError(f"request file {path} is empty")
    return text


def _insert_task(conn: Any, *, task_id: str, state: str, repo: Path, base_ref: str, base_commit: str,
                 request_hash: str, policy: Policy, config: Config, provenance: dict[str, Any],
                 contract_version: int | None, builder: str, session_builder: str = "worker") -> None:
    """`session_builder` (session builds only): "worker" - the workers build while the chat watches and answers its
    questions (the default since 2026-10-25); "chat" - the chat edits the worktree itself (stops.chat_builds)."""
    if session_builder not in {"worker", "chat"}:
        raise BuildctlError(f"unknown session builder {session_builder!r}")
    created = now_ts()
    ctx = {"session_builder": session_builder} if builder == "session" else {}
    conn.execute(
        "INSERT INTO tasks(task_id, state, repo_path, base_ref, base_commit, request_hash, policy_hash, models_json, "
        "provenance_json, contract_version, created_at, created_ts, deadline_ts, updated_at, builder, ctx_json) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (task_id, state, str(repo), base_ref, base_commit, request_hash, policy.hash, json.dumps(config.models()),
         json.dumps(provenance), contract_version, utc_now(), created,
         created + policy["budget"]["max_wall_seconds"], utc_now(), builder, json.dumps(ctx)))


def require_builder(ctrl: Controller, builder: str) -> None:
    """A session build is safe only when every running worker is this release: an older worker does not know the
    `builder` column and would run the headless builder on the chat's task."""
    if builder not in BUILDERS:
        raise BuildctlError(f"unknown builder {builder!r}; expected one of {list(BUILDERS)}")
    if builder != "session":
        return
    from .release import identity
    from .workers import installed_release, live

    mine = identity()["release_id"]
    installed = installed_release(ctrl.store)
    if installed is not None and installed["release_id"] != mine:
        raise BuildctlError(f"the installed controller release is {installed['release_id']}, not this code "
                            f"({mine}); a session build needs the release that knows session builds installed first")
    others = sorted({w["release_id"] for w in live(ctrl.store) if w["release_id"] != mine})
    if others:
        raise BuildctlError(f"worker(s) of release(s) {others} are still running beside this code ({mine}); they "
                            "would build a session task themselves. Drain and restart the workers first.")


def submit(ctrl: Controller, repo_path: str, request_file: str, base: str | None,
           provenance: dict[str, Any] | None = None, context_file: str | None = None,
           parent: str | None = None, builder: str = "worker",
           session_builder: str = "worker") -> tuple[str, list[str]]:
    config = ctrl.config
    config.require_ready()
    require_builder(ctrl, builder)
    policy = load_policy(config.policy_file)
    repo = resolve_repo(repo_path)
    request_text = _read_request(Path(request_file))
    from .context import load_manifest, persist, resolve

    base, context = resolve(ctrl, repo, request_text, base, load_manifest(context_file), parent)
    # dirty_paths ignores the lessons registry and drafts: running records, not user work the build could lose.
    dirty = dirty_paths(repo)
    if base is None:
        if dirty:
            raise BuildctlError(
                f"{repo} has {len(dirty)} uncommitted change(s) (e.g. {dirty[:5]}). The controller never includes "
                "or disturbs uncommitted work. Re-run with --base REF naming the committed snapshot to build from.")
        base = "HEAD"
    base_commit = resolve_commit(repo, base)
    task_id = new_task_id()
    paths = ctrl.paths(task_id)
    paths.root.mkdir(parents=True)
    atomic_write_text(paths.request, request_text)
    atomic_write_json(paths.policy, policy.data)
    write_origin(paths.root)
    persist(ctrl, paths.root, context)
    with ctrl.store.tx() as conn:
        _insert_task(conn, task_id=task_id, state="QUEUED", repo=repo, base_ref=base, base_commit=base_commit,
                     request_hash=sha256_text(request_text), policy=policy, config=config,
                     provenance=provenance or {"kind": "submitted"}, contract_version=None, builder=builder,
                     session_builder=session_builder)
        add_event(conn, task_id, "task_submitted", {"repo": str(repo), "base_ref": base, "base_commit": base_commit,
                                                    "uncommitted_user_changes_ignored": len(dirty),
                                                    "builder": builder, **({"session_builder": session_builder}
                                                                           if builder == "session" else {})})
    ctrl.notify()
    return task_id, dirty


def seal_contract(contract: dict[str, Any], architecture_text: str, oracle_root: Path) -> None:
    contract["architecture_artifact_id"] = sha256_text(architecture_text)
    for oracle in contract.get("oracle_artifacts", []):
        path = oracle_root / str(oracle.get("path", ""))
        if oracle.get("path") and ".." not in Path(oracle["path"]).parts and path.is_file():
            oracle["sha256"] = sha256_file(path)


def seal_bundle(bundle: Path) -> dict[str, Any]:
    contract_path = bundle / "contract.json"
    contract = read_json(contract_path)
    architecture = (bundle / "architecture.md").read_text(encoding="utf-8")
    if not isinstance(contract, dict):
        raise BuildctlError("contract.json must contain a JSON object")
    request = bundle / "request.md"
    if request.is_file():
        contract["request_hash"] = sha256_text(request.read_text(encoding="utf-8"))
    seal_contract(contract, architecture, bundle / "oracle")
    atomic_write_json(contract_path, contract)
    return {"architecture_artifact_id": contract["architecture_artifact_id"],
            "request_hash": contract.get("request_hash"),
            "oracle_artifacts": [(o.get("id"), o.get("sha256")) for o in contract.get("oracle_artifacts", [])]}


def import_plan(ctrl: Controller, repo_path: str, bundle_dir: str, base: str, builder: str = "worker",
                session_builder: str = "worker") -> str:
    config = ctrl.config
    config.require_ready()
    require_builder(ctrl, builder)
    policy = load_policy(config.policy_file)
    repo = resolve_repo(repo_path)
    base_commit = resolve_commit(repo, base)
    bundle = Path(bundle_dir).expanduser().resolve()
    request_text = _read_request(bundle / "request.md")
    contract, architecture, errors = load_bundle(bundle)
    if errors:
        raise BuildctlError("imported plan rejected:\n  - " + "\n  - ".join(errors))
    if not isinstance(contract, dict) or contract.get("task_id") != IMPORT_TASK_PLACEHOLDER:
        raise BuildctlError(f'imported contract.json must use task_id "{IMPORT_TASK_PLACEHOLDER}"')
    task_id = new_task_id()
    errors = validate_contract(contract, architecture_text=architecture, oracle_root=bundle / "oracle",
                               base_commit=base_commit, request_hash=sha256_text(request_text), task_id=task_id,
                               policy=policy, allow_import_placeholder=True, base_files=tree_files(repo, base_commit))
    if errors:
        raise BuildctlError("imported plan rejected before build (complete the contract and re-import):\n  - "
                            + "\n  - ".join(errors))
    if blocking_questions(contract):
        raise BuildctlError(f"imported plan has blocking open questions: {blocking_questions(contract)}")
    contract["task_id"] = task_id
    paths = ctrl.paths(task_id)
    paths.root.mkdir(parents=True)
    atomic_write_text(paths.request, request_text)
    atomic_write_json(paths.policy, policy.data)
    write_origin(paths.root)
    version_dir = paths.contract_version(1)
    files = freeze_contract(version_dir, contract, architecture, bundle / "oracle")
    provenance = {"kind": "imported_plan", "bundle_path": str(bundle), "bundle_tree_hash": tree_hash(bundle),
                  "author_authenticated": False,
                  "note": "provenance recorded as imported; the controller did not authenticate the plan author"}
    with ctrl.store.tx() as conn:
        _insert_task(conn, task_id=task_id, state="CONTRACT_READY", repo=repo, base_ref=base,
                     base_commit=base_commit, request_hash=sha256_text(request_text), policy=policy, config=config,
                     provenance=provenance, contract_version=1, builder=builder, session_builder=session_builder)
        conn.execute("INSERT INTO contract_versions(task_id, version, contract_hash, suite_hash, dir_path, files_json, "
                     "provenance_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
                     (task_id, 1, contract_hash(contract), suite_hash(contract, policy), str(version_dir),
                      json.dumps(files), json.dumps(provenance), utc_now()))
        add_event(conn, task_id, "plan_imported", {"base_commit": base_commit, "contract_hash": contract_hash(contract),
                                                   "builder": builder, **provenance,
                                                   **({"session_builder": session_builder}
                                                      if builder == "session" else {})})
    ctrl.notify()
    return task_id


def copy_bundle(src: Path, dest: Path) -> None:
    shutil.copytree(src, dest)
