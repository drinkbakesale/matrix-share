"""The same diagnosis protocol for recovery: Astra's cycle plans and Terra's micro-repairs.

Recovery acts on infrastructure more often than on source, so its baseline is an immutable incident snapshot the
controller creates for the episode: the recorded failure details, the episode's state and the current check results,
copied read-only and hashed. Its revision is "sha256:" plus that snapshot's digest (diagnosis.py accepts exactly this
form beside a 40-hex commit). A record's evidence must be files of that snapshot; a level 1/2 test runs in the same
isolated sandbox with the snapshot as its read-only working directory. Recovery runbooks are never rerun as tests.

Rules per role:
- Astra: a plan with actions runs only with an authorized record (confirmed or exploratory). A plan that only asks the
  user (requires_user) may carry an unresolved record: it is kept, and no action runs.
- Terra: runbook actions run only with an authorized record; an escalation (escalate true) may be unresolved.
Deterministic retries and waits need no diagnosis. Every evaluated record is appended to the episode's family ledger,
so a cause falsified in one cycle stays falsified in the next; from the second failed cycle on, level 2 is required.
"""

from __future__ import annotations

import json
import shutil
import threading
from pathlib import Path
from typing import Any

from . import diagnosis as dx
from . import diagnosis_gate as gate
from . import diagnosis_ledger as ledger
from .util import atomic_write_json, sha256_file, tree_hash, utc_now
from .workspace import remove_tree, set_read_only


def family_key(episode: dict[str, Any]) -> str:
    return f"episode:{episode['incident_key']}"


def snapshot(ctrl: Any, task: dict[str, Any], episode: dict[str, Any]) -> tuple[str, Path, dict[str, str]]:
    """(revision, root, index) of the episode's current incident snapshot, created once per distinct content."""
    base = ctrl.paths(task["task_id"]).root / "diagnosis" / "incidents"
    staging = base / f"staging-{episode['episode_id']}"
    remove_tree(staging)
    staging.mkdir(parents=True)
    rows = ctrl.store.query("SELECT failure_id, kind, cause, source_stage, detail_path FROM recovery_failures WHERE "
                            "episode_id=? ORDER BY created_at", (episode["episode_id"],))
    for row in rows:
        if row["detail_path"] and Path(row["detail_path"]).is_file():
            (staging / "failures").mkdir(exist_ok=True)
            shutil.copyfile(row["detail_path"], staging / "failures" / f"{row['failure_id']}.json")
    atomic_write_json(staging / "episode.json", {k: episode.get(k) for k in (
        "episode_id", "incident_key", "kind", "component", "origin_stage", "owner", "failed_cycles",
        "micro_repairs_used", "escalation_round")})
    binding_hash = task["ctx"].get("binding_hash")
    if binding_hash:
        for row in ctrl.store.query("SELECT verification_id, result_path FROM verifications WHERE task_id=? AND "
                                    "binding_hash=? AND result_path IS NOT NULL", (task["task_id"], binding_hash)):
            if Path(row["result_path"]).is_file():
                (staging / "checks").mkdir(exist_ok=True)
                shutil.copyfile(row["result_path"], staging / "checks" / f"{row['verification_id']}.json")
    digest = tree_hash(staging)
    root = base / digest[7:31]
    if not root.is_dir():
        staging.rename(root)
        set_read_only(root)
    else:
        remove_tree(staging)
    index = {p.relative_to(root).as_posix(): sha256_file(p) for p in sorted(root.rglob("*")) if p.is_file()}
    return digest, root, index


def context(ctrl: Any, task: dict[str, Any], episode: dict[str, Any]) -> dict[str, Any]:
    """What a recovery prompt (and the fake agent) needs to write a record: subject, revision, evidence index,
    minimum level and the causes already falsified."""
    revision, root, index = snapshot(ctrl, task, episode)
    conn = ctrl.store.conn()
    fam = family_key(episode)
    return {"diagnosis_revision": revision, "diagnosis_subject": episode["episode_id"], "evidence_root": str(root),
            "subjects": [{"id": episode["episode_id"], "family": fam, "minimum_level": min_level(ctrl, episode),
                          "falsified_causes": sorted(ledger.excluded_causes(conn, task["task_id"], fam)),
                          "evidence": [{"path": p, "sha256": h} for p, h in sorted(index.items())]}],
            "falsified_causes": sorted(ledger.excluded_causes(conn, task["task_id"], fam))}


def min_level(ctrl: Any, episode: dict[str, Any]) -> int:
    conn = ctrl.store.conn()
    level = ledger.min_level(conn, episode["task_id"], family_key(episode))
    if int(episode.get("failed_cycles") or 0) >= ledger.SAME_FAILURE_REPAIRS:
        level = 2
    return level


def evaluate(ctrl: Any, task: dict[str, Any], episode: dict[str, Any], record: Any, *, attempt_key: str,
             cancel_event: threading.Event | None = None) -> dx.Evaluation:
    """Authorize (or not) one recovery record, and append what was observed to the episode's ledger."""
    revision, root, index = snapshot(ctrl, task, episode)
    fam = family_key(episode)
    with ctrl.store.tx() as conn:
        conn.execute("INSERT OR IGNORE INTO diagnosis_families(task_id, family_key, updated_at) VALUES (?,?,?)",
                     (task["task_id"], fam, utc_now()))
    conn = ctrl.store.conn()
    scope = dx.Scope(task["task_id"], episode["episode_id"], revision, min_level(ctrl, episode),
                     ledger.excluded_causes(conn, task["task_id"], fam))
    policy = ctrl.policy(task)
    python = policy.python_for(policy.profile("local") or {"python": "python3"})
    runner = gate.probe_runner(ctrl.store, task["task_id"], attempt_key, revision, root,
                               ctrl.paths(task["task_id"]).root / "diagnosis" / "probes", python, cancel_event)
    dx.relative_evidence_paths(record, root)  # the plan's record is stored as evaluated
    ev = dx.evaluate(record, scope, evidence_root=root, allowed=index, run_probe=runner)
    if ev.kind != "invalid":
        with ctrl.store.tx() as conn:
            ledger.record_evaluation(conn, task["task_id"], fam, attempt_key, record, ev)
    return ev


def summary(record: Any) -> str:
    """The readable line kept in text columns and packets; the full record is stored beside it."""
    if not isinstance(record, dict):
        return str(record)[:4000] if record else ""
    if record.get("exploratory_intervention"):
        return f"EXPLORATORY: {record.get('intervention_reason', '')}"[:4000]
    if record.get("diagnosis"):
        return f"level {record.get('level')}: {record['diagnosis'].get('summary', '')}"[:4000]
    return f"UNRESOLVED: {len(record.get('hypotheses') or [])} open hypotheses"


def as_json(record: Any) -> str | None:
    return json.dumps(record, sort_keys=True) if isinstance(record, dict) else None


def refusal(ev: dx.Evaluation) -> list[str]:
    return [f"diagnosis not authorized ({', '.join(ev.reason_codes)}): " + "; ".join(ev.errors[:5])]
