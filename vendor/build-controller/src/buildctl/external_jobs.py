"""External work a verification check may start (a GPU experiment through the pod queue): one persisted identity.

A networked check gets BUILDCTL_IDEMPOTENCY_KEY, derived from the task, the check and the exact binding, and recorded
before the check starts. Every rerun of the same check on the same binding carries the same key, so a queue that
deduplicates by key (pod-dispatch does, per project) returns the job it already has instead of starting a second
experiment. A run that timed out, was cancelled or was interrupted by a crash leaves its job `uncertain`. Before that
check runs again the controller observes the queue for the key and records the checkpoint. A job the queue itself
reports as uncertain, or a configured queue that does not answer, means the check is not run again: that needs
reconciliation, and a rerun could only wait on it or, with a different key, duplicate it.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

from .store import add_event
from .util import sha256_json, utc_now

SUBMITTING, FINISHED, UNCERTAIN = "submitting", "finished", "uncertain"
UNCERTAIN_CLASSES = {"timeout", "cancelled", "controller_interrupted"}
JOB_UNCERTAIN = "external_job_uncertain"
QUEUE_UNAVAILABLE = "external_queue_unavailable"
RECONCILE_CLASSES = {JOB_UNCERTAIN, QUEUE_UNAVAILABLE}


def key_for(task_id: str, spec: dict[str, Any], binding_hash: str) -> str:
    """Stable across reruns, worker restarts and crashes; new for a new candidate, contract, suite or environment."""
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", spec["id"])[:60]
    digest = sha256_json({"binding_hash": binding_hash, "spec": spec}).split(":", 1)[1][:16]
    return f"bc-{task_id}-{safe}-{digest}"


def tracked(spec: dict[str, Any]) -> bool:
    """Only a check allowed to reach the network can start external work."""
    return spec["network_policy"] != "none"


@dataclass
class Admission:
    key: str
    run: bool
    failure_class: str | None = None
    detail: str = ""
    checkpoint: dict[str, Any] | None = None


def observe(ctrl: Any, task: dict[str, Any], key: str) -> dict[str, Any]:
    """What the queue says about jobs with this key (read-only; never resubmits)."""
    from .runbooks import Context, _queue_env, _reconcile_job

    ctx = Context(ctrl, task, None)
    url, token = _queue_env(ctx)
    if not url or not token:
        return {"configured": False, "answering": False, "observed_at": utc_now(),
                "note": "no queue is configured for the controller; the rerun reuses the same key"}
    return {"configured": True, **_reconcile_job(ctx, {"idempotency_key": key}), "observed_at": utc_now()}


def admit(ctrl: Any, task: dict[str, Any], spec: dict[str, Any], binding_hash: str, run_id: str) -> Admission:
    """Decide whether a check may run now, and persist its identity before it does."""
    task_id = task["task_id"]
    key = key_for(task_id, spec, binding_hash)
    if not tracked(spec):
        return Admission(key, True)
    row = ctrl.store.one("SELECT status, attempts FROM external_jobs WHERE idempotency_key=?", (key,))
    checkpoint = None
    refusal: tuple[str, str] | None = None
    if row is not None and row["status"] in {SUBMITTING, UNCERTAIN}:
        checkpoint = observe(ctrl, task, key)
        if checkpoint["configured"] and not checkpoint["answering"]:
            refusal = (QUEUE_UNAVAILABLE, f"{spec['id']}: its previous run's external job ({key}) is uncertain and "
                                          f"the queue is not answering: {checkpoint.get('problem')}")
        elif any(j.get("status") == "uncertain" for j in checkpoint.get("jobs") or []):
            refusal = (JOB_UNCERTAIN, f"{spec['id']}: the queue reports job(s) {checkpoint['jobs']} for {key} as "
                                      "uncertain; the check is not rerun until the job is reconciled")
    with ctrl.store.tx() as conn:
        now = utc_now()
        conn.execute("INSERT OR IGNORE INTO external_jobs(idempotency_key, task_id, verification_id, candidate_commit, "
                     "binding_hash, status, attempts, created_at, updated_at) VALUES (?,?,?,?,?,?,0,?,?)",
                     (key, task_id, spec["id"], task["candidate_commit"], binding_hash, SUBMITTING, now, now))
        if checkpoint is not None:
            conn.execute("UPDATE external_jobs SET checkpoint_json=?, updated_at=? WHERE idempotency_key=?",
                         (json.dumps(checkpoint, sort_keys=True), now, key))
            if checkpoint["answering"]:
                from .episodes import observe as observe_markers

                observe_markers(conn, task_id, {"call_ok:queue"})
        if refusal is not None:
            conn.execute("UPDATE external_jobs SET status=?, updated_at=? WHERE idempotency_key=?",
                         (UNCERTAIN, now, key))
            add_event(conn, task_id, "external_job_not_rerun", {"key": key, "verification_id": spec["id"],
                                                                "failure_class": refusal[0], "run_id": run_id})
            return Admission(key, False, refusal[0], refusal[1], checkpoint)
        conn.execute("UPDATE external_jobs SET status=?, attempts=attempts+1, last_run_id=?, updated_at=? "
                     "WHERE idempotency_key=?", (SUBMITTING, run_id, now, key))
        add_event(conn, task_id, "external_job_attempt",
                  {"key": key, "verification_id": spec["id"], "run_id": run_id,
                   "attempt": (row["attempts"] if row else 0) + 1, "after": row["status"] if row else None})
    return Admission(key, True, checkpoint=checkpoint)


def settle(ctrl: Any, key: str, result: dict[str, Any]) -> None:
    status = UNCERTAIN if result["failure_class"] in UNCERTAIN_CLASSES else FINISHED
    with ctrl.store.tx() as conn:
        conn.execute("UPDATE external_jobs SET status=?, last_result=?, updated_at=? WHERE idempotency_key=? "
                     "AND status=?", (status, f"{result['status']}:{result['failure_class']}", utc_now(), key,
                                      SUBMITTING))


def mark_interrupted(conn: Any, task_id: str) -> int:
    """Crash reconciliation: a check that was running when the controller died has an uncertain external effect."""
    return conn.execute("UPDATE external_jobs SET status=?, last_result='interrupted', updated_at=? WHERE task_id=? "
                        "AND status=?", (UNCERTAIN, utc_now(), task_id, SUBMITTING)).rowcount
