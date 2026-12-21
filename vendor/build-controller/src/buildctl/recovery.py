"""Crash reconciliation: owned processes, uncertain calls, interrupted verifications, builder worktrees."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import budget
from .adapters import AgentRequest, make_adapter
from .calls import finalize, reconcile_builder_worktree, schema_for
from .procutil import kill_group, owned_process_alive
from .store import add_event
from .util import utc_now


def reconcile(ctrl: Any, task: dict[str, Any]) -> None:
    for row in ctrl.store.query("SELECT * FROM calls WHERE task_id=? AND status='started'", (task["task_id"],)):
        _reconcile_call(ctrl, task, row)
    for row in ctrl.store.query("SELECT * FROM verifications WHERE task_id=? AND status='running'",
                                (task["task_id"],)):
        killed = False
        if owned_process_alive(row["pid"], row["proc_start"]):
            kill_group(row["pgid"])
            killed = True
        with ctrl.store.tx() as conn:
            conn.execute("UPDATE verifications SET status='interrupted', failure_class='controller_interrupted', "
                         "finished_at=? WHERE id=? AND status='running'", (utc_now(), row["id"]))
            add_event(conn, task["task_id"], "verification_interrupted",
                      {"verification_row": row["id"], "killed_process": killed})
    from .external_jobs import mark_interrupted

    with ctrl.store.tx() as conn:
        if mark_interrupted(conn, task["task_id"]):
            add_event(conn, task["task_id"], "external_jobs_uncertain_after_crash", {})


def _reconcile_call(ctrl: Any, task: dict[str, Any], row: dict[str, Any]) -> None:
    attempt_dir = Path(row["attempt_dir"])
    killed = False
    if owned_process_alive(row["pid"], row["proc_start"]):
        kill_group(row["pgid"])
        killed = True
    if not killed:
        req = AgentRequest(call_id=row["call_id"], role=row["role"], provider=row["provider"], model=row["model"],
                           profile="", cwd=attempt_dir, attempt_dir=attempt_dir, prompt_path=attempt_dir / "prompt.txt",
                           schema_name=schema_for(row["role"], row["purpose"]), deadline_ts=0)
        recovered = make_adapter(row["provider"], ctrl.config).recover(req)
        if recovered is not None:
            finalize(ctrl, task["task_id"], row["call_id"], row["role"], row["stage"], attempt_dir, recovered, 0.0)
            with ctrl.store.tx() as conn:
                add_event(conn, task["task_id"], "call_recovered_from_artifacts", {"call_id": row["call_id"]})
            return
    with ctrl.store.tx() as conn:
        conn.execute("UPDATE calls SET status='uncertain', error_kind='uncertain_after_controller_crash', "
                     "error_detail=?, finished_at=? WHERE call_id=? AND status='started'",
                     ("controller lost ownership mid-call; provider effects and usage unknown", utc_now(),
                      row["call_id"]))
        budget.record_usage(conn, task["task_id"], row["call_id"], row["role"], row["stage"], None, 0.0,
                            "uncertain after controller crash; reservation stays charged")
        add_event(conn, task["task_id"], "call_uncertain", {"call_id": row["call_id"], "killed_process": killed})
    if row["role"] == "builder":
        reconcile_builder_worktree(ctrl, task, row["call_id"], attempt_dir, row["pre_snapshot"])
