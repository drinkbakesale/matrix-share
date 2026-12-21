"""Session builds: the interactive chat that submitted a task (`buildctl submit --builder session`) is its builder.

Workers still plan, verify, review and recover, every model call a fresh `codex exec`. BUILDING is the chat's turn:
`buildctl build-packet` prints exactly what a worker's headless builder would be given, the chat edits the task
worktree, and `buildctl check --report` validates the builder report, snapshots the candidate and hands it to
verification. `check` then waits and exits on the next thing the chat must act on. Acceptance is decided by the
controller from the frozen checks and review output, never by the chat."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Callable

from .controller import DELETE
from .identity import stamp
from .review import validate_builder_report
from .schemas import provider_schema
from .stages.building import builder_inputs, deliver_candidate
from .stops import awaits_user, chat_builds, park_next, session_turn
from .util import BuildctlError, new_id

# `buildctl check` exit codes: what the chat does next.
ACCEPTED, BUILD, NEEDS_USER, TIMEOUT, STOPPED = 0, 10, 20, 30, 1
EXIT_FOR = {"accepted": ACCEPTED, "build": BUILD, "needs_user": NEEDS_USER, "blocked": NEEDS_USER,
            "waiting": TIMEOUT, "cancelled": STOPPED}


def delegate(ctrl: Any, task_id: str, force: bool = False) -> dict[str, Any]:
    """Hand a chat-built session build to the workers. Its questions and stops still come back to the chat; a chat
    that wants to build again submits with --chat-builds. Refused while the chat may be mid-edit with no way to tell:
    only between turns, or in BUILDING before the chat has run build-packet. A clean worktree does not prove the chat
    has stopped, so a turn whose packet was issued is refused unless `force` (the user says that chat has stopped)."""
    task = ctrl.task(task_id)
    if task.get("builder") != "session":
        raise BuildctlError(f"{task_id} is built by the workers already (not a session build)")
    if not chat_builds(task):
        return {"task_id": task_id, "session_builder": "worker", "changed": False}
    if task["state"] in {"ACCEPTED", "CANCELLED"}:
        raise BuildctlError(f"{task_id} is {task['state']}; there is nothing left to build")
    if session_turn(task) and task.get("worktree_path") and Path(task["worktree_path"]).exists():
        from .workspace import user_changes

        edits = [e.path for e in user_changes(Path(task["worktree_path"]))]
        if edits:  # the chat may be mid-edit: two builders in one worktree would collide
            raise BuildctlError(f"{task_id}'s worktree has uncommitted edits ({', '.join(edits[:5])}); finish the "
                                f"chat's turn with `buildctl check {task_id} --report ...`, or discard them, first")
        issued = ctrl.store.one("SELECT 1 AS x FROM events WHERE task_id=? AND type='build_packet_issued' AND "
                                "idempotency_key=?", (task_id, f"packet:{task_id}:{task['version']}"))
        if issued and not force:
            raise BuildctlError(f"a chat took {task_id}'s build packet this turn and may still be editing; finish its "
                                f"turn with `buildctl check {task_id} --report ...`, or, once that chat has stopped, "
                                f"`buildctl delegate-build {task_id} --force`")

    def pause(conn: Any) -> None:
        if session_turn(task):
            ctrl._pause_clock(conn, task)  # the chat's turn was the user's time, not the build's

    if ctrl.transition(task, task["state"], "session_builder_delegated", {"from": "chat", "to": "worker"},
                       before=pause, ctx={"session_builder": "worker"}):
        ctrl.notify()
        return {"task_id": task_id, "session_builder": "worker", "changed": True}
    raise BuildctlError(f"{task_id} changed while delegating; run the command again")


def require_turn(ctrl: Any, task_id: str) -> dict[str, Any]:
    task = ctrl.task(task_id)
    if task.get("builder") != "session":
        raise BuildctlError(f"{task_id} is built by a worker, not by a chat session")
    if not chat_builds(task):
        raise BuildctlError(f"the workers build {task_id} while this chat watches; `buildctl check {task_id} "
                            "--wait-only` reports progress and stops here for any question")
    if not session_turn(task):
        raise BuildctlError(f"{task_id} is {task['state']}, so it is not the chat's turn to build; "
                            f"`buildctl check {task_id} --wait-only` waits for it")
    held = ctrl.store.one("SELECT worker_id FROM worker_leases WHERE task_id=? AND expires_ts>?",
                          (task_id, time.time()))
    if held is not None:
        raise BuildctlError(f"{task_id} is leased by worker {held['worker_id']}; wait for it to release")
    return task


def packet(ctrl: Any, task_id: str, prog: str) -> str:
    task = require_turn(ctrl, task_id)
    from .store import add_event

    with ctrl.store.tx() as conn:  # this turn now has a chat building it: delegate() refuses until the turn ends
        add_event(conn, task_id, "build_packet_issued", {"turn_version": task["version"]},
                  key=f"packet:{task_id}:{task['version']}")
    prompt, context = builder_inputs(ctrl, task)
    report = f"$TMPDIR/buildctl-report-{task_id}.json"
    return "\n".join([
        prompt, "",
        "===== SESSION BUILD: controller instructions for the chat =====",
        f"You are this task's builder, working in your own chat. Edit only inside {context['worktree']}.",
        f"Never edit the frozen contract and oracle ({context['contract_dir']}) or the task records "
        f"({context['task_dir']}): the controller hash-checks them and verifies against its own copies.",
        "Do not commit, merge or push: the controller snapshots the candidate itself.",
        "When the build (or repair) is done, write the builder report below as JSON to a file outside the worktree "
        f"(for example {report}) and run, in the background:",
        f"  {prog} check {task_id} --report {report}",
        "check validates the report, runs the frozen checks on a clean export and the reviews, then exits: "
        f"{ACCEPTED} accepted · {BUILD} your turn to build again (findings printed) · {NEEDS_USER} a decision for "
        f"the user · {TIMEOUT} still running (`{prog} check {task_id} --wait-only`) · {STOPPED} cancelled.",
        f"Builder mode: {context['mode']}. Open finding ids: {', '.join(context['finding_ids']) or 'none'}.",
        "Builder report JSON schema:",
        json.dumps(provider_schema("builder_report"), indent=1),
    ])


def deliver(ctrl: Any, task_id: str, report_path: str) -> list[str]:
    """Hand the chat's build to verification. Returns validation errors; on errors nothing changes."""
    task = require_turn(ctrl, task_id)
    try:
        report = json.loads(Path(report_path).expanduser().read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        return [f"cannot read builder report {report_path}: {exc}"]
    _, vrow, _ = ctrl.contract(task)
    # A report written against an OLDER contract version is genuinely stale and must be redone. Any other mismatch in
    # the controller-owned identity is a copying slip: the controller stamps it (identity.py).
    if isinstance(report, dict) and report.get("contract_hash") != vrow["contract_hash"]:
        older = ctrl.store.one("SELECT version FROM contract_versions WHERE task_id=? AND contract_hash=? AND version<?",
                               (task_id, report.get("contract_hash"), vrow["version"]))
        if older:
            return [f"builder report was written for contract version {older['version']}; the task is now on version "
                    f"{vrow['version']} (run build-packet again and rebuild against it)"]
    stamp(report, {"task_id": task_id, "contract_hash": vrow["contract_hash"]})
    errors = validate_builder_report(report, task_id=task_id, contract_hash=vrow["contract_hash"])
    if errors:
        return errors
    from .diagnosis_build import DiagnosisRequired

    try:
        delivered = deliver_candidate(ctrl, task, report, label=new_id("session"), consume_call=None,
                                      ctx={"format_errors": DELETE}, builder="session")
    except DiagnosisRequired as exc:
        return str(exc).splitlines()
    if not delivered:
        raise BuildctlError(f"{task_id} changed while the report was delivered; run check again")
    return []


def wait_for_turn(reader: Any, task_id: str, *, timeout: float, poll_seconds: float, worker_grace: float,
                  prog: str, emit: Callable[[str], None]) -> int:
    """Follow the task through verification, review and recovery until the chat or the user must act."""
    from .waiting import Waiter

    started, cursor = time.monotonic(), None
    while True:
        left = timeout - (time.monotonic() - started) if timeout else 0
        if timeout and left <= 0:
            emit(f"status: waiting\nnext: {prog} check {task_id} --wait-only")
            return TIMEOUT
        result = Waiter(reader, task_id, after=cursor, timeout=max(left, 0.05) if timeout else 0,
                        poll_seconds=poll_seconds, worker_grace=worker_grace, emit=_quiet_next(emit),
                        prog=prog).run()
        if result.status == "continue":
            if result.cursor == cursor:
                time.sleep(poll_seconds)  # no new milestone: never spin on the same one
            cursor = result.cursor
            continue
        cursor = result.cursor
        task = reader.task(task_id)
        if result.status == "build":
            emit(f"next: {prog} build-packet {task_id}")
        elif result.status in {"needs_user", "blocked"} and awaits_user(task):
            action = (park_next(task, prog) if task["state"] == "WAITING_DEPENDENCY" else
                      f"{prog} answer {task_id} --file answer.json, or {prog} resume {task_id} with the grant they state")
            emit(f"next: put this to the user in plain words; run {action} with their own words and numbers; "
                 f"then {prog} check {task_id} --wait-only")
        elif result.status == "waiting":
            emit(f"next: {prog} check {task_id} --wait-only")
        return EXIT_FOR[result.status]


def _quiet_next(emit: Callable[[str], None]) -> Callable[[str], None]:
    """check prints its own next step; the wait's `next: buildctl wait ...` line would mislead the chat."""
    return lambda line: None if line.startswith("next: ") else emit(line)
