"""Linked maintenance work: a controller or infrastructure code change a recovery plan needs, built as its own task.

Terra and Astra never edit controller code. When a plan needs a code change outside the task's repository (for
example a harness fix in the controller itself), the controller submits a separate, bounded task against the configured
maintenance repository. It is planned, built by Claude and reviewed like any build, and the parent waits for its
acceptance. A maintenance task can never create further maintenance tasks, so there is no recursion.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .util import atomic_write_text


def settings(policy: Any) -> dict[str, Any]:
    return (policy.data.get("recovery") or {}).get("maintenance") or {}


def depth(task: dict[str, Any]) -> int:
    provenance = task.get("provenance") or {}
    return int(provenance.get("maintenance_depth", 0)) if provenance.get("kind") == "maintenance" else 0


def check(ctrl: Any, task: dict[str, Any], policy: Any, action: dict[str, Any]) -> list[str]:
    config = settings(policy)
    if not config.get("repo"):
        return ["maintenance tasks are not configured (policy recovery.maintenance.repo)"]
    if depth(task) + 1 > int(config.get("max_depth", 1)):
        return ["this task is already maintenance work; it cannot create another maintenance task"]
    if len(action["instruction"].strip()) < 40:
        return ["a maintenance task needs a complete request (at least a few sentences) in its instruction"]
    return []


def spawn(ctrl: Any, task: dict[str, Any], policy: Any, action: dict[str, Any], episode_id: str, cycle: int) -> str:
    """Submit the child task once; resubmitting the same action returns the existing child."""
    from .intake import submit

    existing = ctrl.store.one("SELECT task_id FROM tasks WHERE json_extract(provenance_json, '$.parent_action')=?",
                              (f"{episode_id}:{cycle}:{action['id']}",))
    if existing is not None:
        return existing["task_id"]
    request = ctrl.paths(task["task_id"]).root / "recovery" / "maintenance" / f"{episode_id}-{cycle}-{action['id']}.md"
    atomic_write_text(request, f"Maintenance for build {task['task_id']} (recovery episode {episode_id}, cycle "
                               f"{cycle}), requested by Astra:\n\n{action['instruction']}\n")
    provenance = {"kind": "maintenance", "parent_task": task["task_id"], "maintenance_depth": depth(task) + 1,
                  "parent_action": f"{episode_id}:{cycle}:{action['id']}"}
    child, _ = submit(ctrl, str(Path(settings(policy)["repo"]).expanduser()), str(request), "HEAD",
                      provenance=provenance)
    return child


def check_children(ctrl: Any, task: dict[str, Any], waiting: dict[str, Any]) -> bool:
    """Resume the parent when every child is accepted; a child that stopped fails the parent's cycle; otherwise wait."""
    from . import episodes as eps
    from .coordinator import handle
    from .failures import Failure
    from .util import now_ts

    states = {child: ctrl.task(child)["state"] for child in waiting["children"]}
    if all(state == "ACCEPTED" for state in states.values()):
        return ctrl.transition(task, waiting["resume_state"], "maintenance_accepted", {"children": states},
                               call_ok=False, wake_ts=None)
    stopped = {c: s for c, s in states.items() if s in {"CANCELLED", "NEEDS_USER", "BLOCKED"}}
    if stopped:
        episode = eps.episode(ctrl.store.conn(), waiting["episode_id"])
        failure = Failure(episode["kind"], episode["component"], f"maintenance task stopped: {stopped}",
                          f"maintenance children {states}", "WAITING_DEPENDENCY", "director")
        return handle(ctrl, task, failure, resume_state=waiting["resume_state"], ctx={"waiting": None})
    return ctrl.transition(task, "WAITING_DEPENDENCY", "maintenance_waiting", {"children": states}, call_ok=False,
                           wake_ts=now_ts() + float(waiting.get("interval_seconds", 300)))
