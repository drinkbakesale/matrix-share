"""QUEUED and PLANNING: Astra architecture into a validated, frozen contract."""

from __future__ import annotations

import json
import os
import threading
import uuid
from pathlib import Path
from typing import Any

from ..calls import Prepared, run_agent
from ..contracts import (blocking_questions, contract_hash, correct_oracle_paths, freeze_contract, load_bundle,
                         suite_hash,
                         validate_contract)
from ..controller import DELETE
from ..identity import stamp
from ..intake import seal_contract
from ..prompts import render
from ..schemas import SCHEMAS, validation_errors
from ..util import atomic_write_json, utc_now
from ..workspace import export_commit, git_text, set_read_only, tree_files
from .common import check_call, format_retry


def handle_queued(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    ctrl.transition(task, "PLANNING", "planning_started")


def _repo_map(repo: Path, commit: str, limit: int = 400) -> str:
    names = git_text(["ls-tree", "-r", "--name-only", commit], repo).splitlines()
    text = "\n".join(names[:limit])
    if len(names) > limit:
        text += f"\n... {len(names) - limit} more paths omitted"
    return text


def handle_planning(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    policy = ctrl.policy(task)
    task_id = task["task_id"]
    paths = ctrl.paths(task_id)
    repo = Path(task["repo_path"])
    if not paths.base_snapshot.exists():
        tmp = paths.root / f".base_snapshot.{uuid.uuid4().hex[:8]}"
        export_commit(repo, task["base_commit"], tmp)
        os.rename(tmp, paths.base_snapshot)  # rename before chmod: macOS cannot rename a read-only directory
        set_read_only(paths.base_snapshot)
    schema_path = paths.root / "schemas" / "contract.schema.json"
    if not schema_path.exists():
        atomic_write_json(schema_path, SCHEMAS["contract"])
    request_text = paths.request.read_text(encoding="utf-8")
    answers = task["ctx"].get("answers", [])
    format_errors = task["ctx"].get("format_errors")
    profiles = {name: {"available": p["available"], "network": p["network"]}
                for name, p in policy["environment_profiles"].items()}
    from ..lessons import snapshot as lessons_snapshot
    from ..util import BuildctlError

    try:
        known_lessons, lessons_dir = lessons_snapshot(repo, paths.root)
    except BuildctlError as exc:
        ctrl.block(task, "infrastructure_failure", str(exc)[:2000], resume_state="PLANNING", hard=True)
        return

    def prepare(attempt_dir: Path) -> Prepared:
        bundle = attempt_dir / "bundle"
        bundle.mkdir()
        values = {
            "task_id": task_id, "request_path": str(paths.request), "repo_path": str(repo),
            "base_commit": task["base_commit"], "base_snapshot_dir": str(paths.base_snapshot),
            "contract_schema_path": str(schema_path), "output_dir": str(bundle),
            "request_hash": task["request_hash"], "environment_profiles": json.dumps(profiles),
            "mandatory_tags": ", ".join(policy["mandatory_astra_risk_tags"]),
            "repo_map": _repo_map(repo, task["base_commit"]),
            "answers": "User answers to your earlier questions are in TASK DATA." if answers else "",
        }
        data = [f"ORIGINAL REQUEST:\n{request_text}"]
        data += [f"USER ANSWER {i + 1}:\n{a}" for i, a in enumerate(answers)]
        if format_errors:
            data.append("YOUR PREVIOUS BUNDLE WAS REJECTED BY CONTROLLER VALIDATION; complete or fix:\n"
                        + "\n".join(format_errors))
        from ..context import planner_text

        preserved = planner_text(ctrl, paths.root)
        if preserved:
            data.append(preserved)
        if known_lessons:
            data.append(known_lessons)
        guidance = task["ctx"].get("recovery_guidance")
        if guidance:
            data.append(f"RECOVERY DIRECTION (Astra, cycle {guidance['cycle']}): {guidance['approach']}\n"
                        + "\n".join(f"- {a['instruction']}" for a in guidance["actions"]))
        context = {"task_id": task_id, "base_commit": task["base_commit"], "request_hash": task["request_hash"],
                   "bundle_dir": str(bundle)}
        readable = [paths.base_snapshot] + ([lessons_dir] if lessons_dir else [])
        return Prepared(render("architect", values, "\n\n".join(data)), bundle, readable=readable,
                        writable=[bundle], context=context)

    outcome = run_agent(ctrl, task, policy, role="architect", purpose="architecture", profile="architect",
                        prepare=prepare, cancel_event=cancel_event)
    result = check_call(ctrl, task, outcome)
    if result is None:
        return
    parsed = result.parsed
    stamp(parsed, {"task_id": task_id})  # controller-owned identity is stamped, not transcribed (identity.py)
    errors = [result.parse_error] if result.parse_error else validation_errors("architect_result", parsed)
    if not errors and parsed["task_id"] != task_id:
        errors.append(f"architect result task_id {parsed['task_id']!r} != {task_id!r}")
    if errors:
        format_retry(ctrl, task, outcome.call_id, errors)
        return
    if parsed["status"] == "needs_user_input":
        ctrl.block(task, "missing_user_decision", "architect needs user input: " + "; ".join(parsed["questions"])[:2000],
                   resume_state="PLANNING", consume_call=outcome.call_id,
                   decision=("planning_questions", {"questions": parsed["questions"], "summary": parsed["summary"],
                                                    "options": None}))
        return
    bundle = outcome.attempt_dir / "bundle"
    contract, architecture, load_errors = load_bundle(bundle)
    if load_errors or not isinstance(contract, dict):
        format_retry(ctrl, task, outcome.call_id, load_errors or ["contract.json must be a JSON object"])
        return
    corrections = correct_oracle_paths(contract, bundle / "oracle")
    seal_contract(contract, architecture, bundle / "oracle")
    stamp(contract, {"task_id": task_id, "base_commit": task["base_commit"], "request_hash": task["request_hash"]})
    errors = validate_contract(contract, architecture_text=architecture, oracle_root=bundle / "oracle",
                               base_commit=task["base_commit"], request_hash=task["request_hash"], task_id=task_id,
                               policy=policy, base_files=tree_files(repo, task["base_commit"]))
    if errors:
        format_retry(ctrl, task, outcome.call_id, ["contract rejected before build: " + e for e in errors])
        return
    if blocking_questions(contract):
        questions = [q["question"] for q in blocking_questions(contract)]
        ctrl.block(task, "missing_user_decision", "contract has blocking open questions: " + "; ".join(questions),
                   resume_state="PLANNING", consume_call=outcome.call_id,
                   decision=("planning_questions", {"questions": questions, "summary": "blocking open questions",
                                                    "options": None}))
        return
    version_dir = paths.contract_version(1)
    files = freeze_contract(version_dir, contract, architecture, bundle / "oracle")
    provenance = {"kind": "architect_call", "call_id": outcome.call_id, "hashes_sealed_by_controller": True,
                  **({"bundle_corrections": corrections} if corrections else {})}

    def before(conn: Any) -> None:
        conn.execute("INSERT INTO contract_versions(task_id, version, contract_hash, suite_hash, dir_path, files_json, "
                     "provenance_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
                     (task_id, 1, contract_hash(contract), suite_hash(contract, policy), str(version_dir),
                      json.dumps(files), json.dumps(provenance), utc_now()))

    ctrl.transition(task, "CONTRACT_READY", "contract_frozen", {"version": 1, "contract_hash": contract_hash(contract)},
                    consume_call=outcome.call_id, before=before, ctx={"format_errors": DELETE},
                    contract_version=1, format_retries_used=0)
