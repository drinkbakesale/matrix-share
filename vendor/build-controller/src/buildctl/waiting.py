"""`buildctl wait`: block until a task's next milestone, streaming readable agent activity meanwhile.

Read-only: the database is opened with mode=ro, so it runs inside a Codex read-only or workspace-write sandbox.
It never opens the worker's wake FIFO (reading it would consume the worker's wakeups); between milestones it polls
the database at a fixed interval."""

from __future__ import annotations

import json
import shlex
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .activity import EventTail, clip
from .milestones import OPERATOR_EVENTS, STOP_STATUS, is_milestone, summarize
from .stops import chat_builds, park_next, parked, session_turn
from .store import ACTIVE_STATES
from .util import BuildctlError


@dataclass
class WaitResult:
    status: str  # continue | accepted | blocked | needs_user | cancelled | waiting | build (a session build's turn)
    cursor: int


def program_name(config_path: str | None) -> str:
    argv0 = Path(sys.argv[0])
    prog = str(argv0) if argv0.name == "buildctl" else "buildctl"
    return f"{prog} --config {shlex.quote(config_path)}" if config_path else prog


class Waiter:
    def __init__(self, ctrl: Any, task_id: str, *, after: int | None, timeout: float, poll_seconds: float,
                 worker_grace: float, emit: Callable[[str], None], prog: str = "buildctl",
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep):
        self.ctrl, self.task_id, self.after = ctrl, task_id, after
        self.timeout, self.poll_seconds, self.worker_grace = timeout, poll_seconds, worker_grace
        self.emit, self.prog, self.clock, self.sleep = emit, prog, clock, sleep
        self.polls = 0
        self.tails: dict[str, EventTail] = {}
        self.finished_calls: set[str] = set()
        self.checks_done: set[str] = set()
        self.checks_running: set[str] = set()

    def run(self) -> WaitResult:
        self.ctrl.task(self.task_id)  # unknown task: loud error before cursor validation
        cursor = self._cursor()
        pending = next((e for e in self._events(cursor) if is_milestone(e)), None)
        if pending is not None:
            return self._report(pending, pending["seq"])
        # State is read after the events: a stop committed in between is found by _report_stopped.
        task = self.ctrl.task(self.task_id)
        if self._stopped(task):
            return self._report_stopped(task, cursor)
        self.checks_done = {r["id"] for r in self._check_rows() if r["status"] != "running"}
        for row in self.ctrl.store.query("SELECT call_id FROM calls WHERE task_id=? AND status='started' "
                                         "ORDER BY started_at", (self.task_id,)):
            started = self.ctrl.store.one("SELECT seq FROM events WHERE task_id=? AND idempotency_key=?",
                                          (self.task_id, f"call_started:{row['call_id']}"))
            if started is None:
                raise BuildctlError(f"call {row['call_id']} is running but has no call_started event")
            # Activity up to the cursor was streamed by the wait that printed it; continue from the file's end.
            self._track(row["call_id"], from_start=started["seq"] > cursor)
        self.emit(f"waiting for the next milestone of {self.task_id} (now {task['state']})")
        started, idle_since, seq = self.clock(), None, cursor
        while True:
            self.polls += 1
            self._check_activity()
            for event in self._events(seq):
                seq = event["seq"]
                if is_milestone(event):
                    self._drain()
                    return self._report(event, seq)
                self._activity(event)
            self._drain()
            current = self.ctrl.task(self.task_id)
            if self._stopped(current):  # reached by a start transition (a resume into the chat's turn)
                return self._report_stopped(current, seq)
            idle_since = self._check_worker(idle_since, current)
            if self.timeout and self.clock() - started >= self.timeout:
                state = self.ctrl.task(self.task_id)["state"]
                self.emit(f"no milestone within {self.timeout:g}s; task is still {state}")
                return self._footer("waiting", seq)
            self.sleep(self.poll_seconds)

    # ----- database reads --------------------------------------------------------------------------
    def _events(self, after: int) -> list[dict[str, Any]]:
        rows = self.ctrl.store.query("SELECT * FROM events WHERE task_id=? AND seq>? ORDER BY seq",
                                     (self.task_id, after))
        for row in rows:
            row["payload"] = json.loads(row["payload_json"])
        return rows

    def _cursor(self) -> int:
        if self.after is None:
            return self._max_seq()
        if self.after and self.ctrl.store.one("SELECT 1 AS ok FROM events WHERE seq=? AND task_id=?",
                                              (self.after, self.task_id)) is None:
            raise BuildctlError(f"--after {self.after}: event {self.after} is not an event of task {self.task_id}; "
                                "use the `next:` line printed for this task")
        return self.after

    def _max_seq(self) -> int:
        return self.ctrl.store.one("SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE task_id=?",
                                   (self.task_id,))["n"]

    def _check_rows(self) -> list[dict[str, Any]]:
        return self.ctrl.store.query("SELECT id, verification_id, status, failure_class FROM verifications "
                                     "WHERE task_id=? ORDER BY started_at", (self.task_id,))

    # ----- activity ---------------------------------------------------------------------------------
    def _track(self, call_id: str, from_start: bool = True) -> None:
        if call_id in self.tails or call_id in self.finished_calls:
            return
        row = self.ctrl.store.one("SELECT role, provider, model, purpose, attempt_dir FROM calls WHERE call_id=?",
                                  (call_id,))
        if row is None:
            raise BuildctlError(f"call {call_id} appears in the event stream but not in the calls table")
        attempt = Path(row["attempt_dir"])
        request = attempt / "request.json"
        if not request.is_file():
            raise BuildctlError(f"call {call_id} has no request record at {request}")
        cwd = json.loads(request.read_text(encoding="utf-8"))["cwd"]
        tail = EventTail(attempt / "events.jsonl", row["provider"], cwd)
        if not from_start:
            tail.skip_existing()
        self.tails[call_id] = tail
        verb = "started" if from_start else "still running"
        self.emit(f"▸ {row['role']} {verb} · {row['provider']} {row['model']} · {row['purpose']}")

    def _drain(self, call_id: str | None = None) -> None:
        for key in [call_id] if call_id else list(self.tails):
            tail = self.tails.get(key)
            if tail is not None:
                for line in tail.read():
                    self.emit(f"  {line}")

    def _activity(self, event: dict[str, Any]) -> None:
        kind, payload = event["type"], event["payload"]
        if kind == "call_started":
            self._track(payload["call_id"])
        elif kind == "call_finished":
            self._drain(payload["call_id"])
            self.tails.pop(payload["call_id"], None)
            self.finished_calls.add(payload["call_id"])
            detail = f" ({payload['error_kind']})" if payload.get("error_kind") else ""
            self.emit(f"▸ {payload['role']} finished: {payload['status']}{detail}")
        elif "from" in payload and "to" in payload:
            self.emit(f"· {kind.replace('_', ' ')} [{payload['from']} → {payload['to']}]")
        else:
            self.emit(clip(f"· {kind.replace('_', ' ')}: {json.dumps(payload, sort_keys=True)}", 200))

    def _check_activity(self) -> None:
        for row in self._check_rows():
            if row["id"] in self.checks_done:
                continue
            if row["status"] == "running":
                if row["id"] not in self.checks_running:
                    self.checks_running.add(row["id"])
                    self.emit(f"  running check {row['verification_id']}")
                continue
            self.checks_done.add(row["id"])
            mark = "✓" if row["status"] == "passed" else "✗"
            why = f" ({row['failure_class']})" if row["failure_class"] else ""
            self.emit(f"  {mark} check {row['verification_id']} {row['status']}{why}")

    @staticmethod
    def _stopped(task: dict[str, Any]) -> bool:
        """Nothing will move this task on without a person: the user, an operator, or the session's chat. A parked
        wait with a scheduled probe is not stopped: the worker probes it."""
        if session_turn(task):
            return True
        return task["state"] not in ACTIVE_STATES and (task["state"] != "WAITING_DEPENDENCY" or parked(task))

    def _check_worker(self, idle_since: float | None, task: dict[str, Any]) -> float | None:
        """A task that is active while no worker holds any lease will never progress: fail loudly."""
        if not self.worker_grace or task["state"] not in ACTIVE_STATES:
            return None
        live = self.ctrl.store.one("SELECT COUNT(*) AS n FROM worker_leases WHERE expires_ts>?", (time.time(),))["n"]
        if live:
            return None
        now = self.clock()
        if idle_since is None:
            return now
        if now - idle_since >= self.worker_grace:
            state = self.ctrl.task(self.task_id)["state"]
            raise BuildctlError(
                f"task {self.task_id} is {state} but no worker has held any task lease for {self.worker_grace:g}s: "
                "no worker is running. Check `launchctl list | grep agent-build-controller`, or run "
                "`buildctl worker`.")
        return idle_since

    # ----- reports ----------------------------------------------------------------------------------
    def _report(self, event: dict[str, Any], seq: int) -> WaitResult:
        for line in summarize(self.ctrl, self.task_id, event, self.prog):
            self.emit(line)
        to, task = event["payload"]["to"], self.ctrl.task(self.task_id)
        status = STOP_STATUS.get(to, "continue")
        if to == "BUILDING" and chat_builds(task):
            status = "build"  # the chat's turn: nothing else moves a session build out of BUILDING
        elif to == "WAITING_DEPENDENCY" and event["payload"].get("circuit_open"):
            status = "needs_user"  # parked with nothing scheduled: only an operator grant or resume ends it
        if status != "continue":
            # A stop is current only if no transition followed it (a resumed and re-blocked task is a new block).
            if any("from" in e["payload"] and "to" in e["payload"] and e["type"] not in OPERATOR_EVENTS
                   for e in self._events(event["seq"])):
                self.emit(f"  (the task has since moved on: now {self.ctrl.task(self.task_id)['state']})")
                status = "continue"
        return self._footer(status, seq)

    def _report_stopped(self, task: dict[str, Any], cursor: int) -> WaitResult:
        # The transition that put the task here: a milestone, or a start transition (a resume or an answer that
        # moved a session build back to the chat's turn).
        event = next((e for e in reversed(self._events(0))
                      if "from" in e["payload"] and "to" in e["payload"] and e["type"] not in OPERATOR_EVENTS
                      and e["payload"]["to"] == task["state"]), None)
        if event is None:
            raise BuildctlError(f"task {self.task_id} is {task['state']} but no event records that transition")
        self.emit(f"no new milestone after event {cursor}: the task is stopped at {task['state']}")
        return self._report(event, max(cursor, event["seq"]))

    def _footer(self, status: str, seq: int) -> WaitResult:
        self.emit(f"status: {status}")
        task = self.ctrl.task(self.task_id)
        if status == "build":
            self.emit(f"next: {self.prog} build-packet {self.task_id}")
        elif status == "needs_user" and parked(task):
            self.emit(f"next: {park_next(task, self.prog)}")
        elif status not in {"accepted", "cancelled"}:
            self.emit(f"next: {self.prog} wait {self.task_id} --after {seq}")
        return WaitResult(status, seq)
