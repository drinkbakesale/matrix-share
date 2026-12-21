"""Which stopped tasks wait on a person, and what that person runs next. One place, read by `wait`, `follow`, `check`,
the inbox, the watchdog and notifications, so a build never sits waiting for someone no surface tells.

Two waits are easy to miss because their state is not BLOCKED or NEEDS_USER:
- a session build in BUILDING waits for the chat that submitted it to build and run `buildctl check`;
- a WAITING_DEPENDENCY with nothing scheduled (spent recovery capacity, or a dependency circuit left open) waits for an
  operator grant or resume. Before 2026-09-18 nothing reported it: task t-20260917-123e456a sat parked ~24 h."""

from __future__ import annotations

from typing import Any


def chat_builds(task: dict[str, Any]) -> bool:
    """A session build whose chat edits the worktree itself. A session build submitted since 2026-10-25 is built by
    the workers (ctx.session_builder = "worker") while the chat watches: its questions and stops still go to that
    chat (notify._to_session keys on builder='session'), but BUILDING is ordinary worker work. A session build
    without the key (submitted before, or with --chat-builds) keeps the chat as its builder."""
    return task.get("builder") == "session" and ((task.get("ctx") or {}).get("session_builder") != "worker")


def session_turn(task: dict[str, Any]) -> bool:
    """The chat that submitted this session build must build (BUILDING is never advanced by a worker)."""
    return task["state"] == "BUILDING" and chat_builds(task)


def parked(task: dict[str, Any]) -> bool:
    """Parked with no scheduled probe: only an operator grant, resume or cancellation ends the wait."""
    waiting = (task.get("ctx") or {}).get("waiting") or {}
    return (task["state"] == "WAITING_DEPENDENCY" and task.get("wake_ts") is None
            and waiting.get("reason") != "maintenance")


def capacity_park(task: dict[str, Any]) -> bool:
    return parked(task) and ((task.get("ctx") or {}).get("waiting") or {}).get("reason") == "capacity_exhausted"


def awaits_user(task: dict[str, Any]) -> bool:
    return task["state"] in {"BLOCKED", "NEEDS_USER"} or parked(task)


def park_next(task: dict[str, Any], prog: str) -> str:
    if capacity_park(task):
        return (f"{prog} accept {task['task_id']} --by-user  (finish it as it is), or {prog} resume "
                f"{task['task_id']} --grant-calls N  (N stated by the user: more calls this build may spend)")
    return f"{prog} resume {task['task_id']}  (after the dependency is fixed)"


def park_summary(task: dict[str, Any]) -> str:
    waiting = (task.get("ctx") or {}).get("waiting") or {}
    if capacity_park(task):
        return f"out of calls ({waiting.get('cause', '')})"
    return f"parked: {waiting.get('reason')} ({waiting.get('cause', '')}) with no retry scheduled"
