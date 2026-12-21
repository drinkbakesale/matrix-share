"""`buildctl follow`: follow a task in the terminal with no model in the loop.

Waiting between milestones costs no model tokens. (A Codex session that follows a task with `wait` re-sends its whole
conversation on every poll of the running command.) When the task blocks, the user decides here: answer the pending
decision, grant repair attempts or budget, resume after fixing a cause, or open a fresh assistant session whose prompt
names only this task's files. Nothing is answered, granted or resumed unless the user types it."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Callable

import click

from . import decisions
from .stops import capacity_park, park_summary, parked
from .util import BuildctlError
from .waiting import Waiter

EXIT_STATUS = {"accepted": 0, "cancelled": 1, "blocked": 3, "needs_user": 3, "build": 4}
STOPPED_FOR_USER = {"BLOCKED", "NEEDS_USER"}


def discussion_prompt(ctrl: Any, task: dict[str, Any], prog: str) -> str:
    task_id = task["task_id"]
    paths = ctrl.paths(task_id)
    reads = [f"`{prog} status {task_id}`", f"the report {paths.report}"]
    if task["pending_decision_id"]:
        reads.append(f"the decision file {paths.decisions / (task['pending_decision_id'] + '.json')}")
    if task["contract_version"]:
        _, row, _ = ctrl.contract(task)
        reads.append(f"the architecture {Path(row['dir_path']) / 'architecture.md'}")
    return (f"Use the build-router skill in decision mode for Agent Build Controller task {task_id}. "
            + ("It NEEDS_USER: directed recovery cycles failed. " if task["state"] == "NEEDS_USER"
               else f"It is {park_summary(task)}. " if parked(task)
               else f"It is BLOCKED ({task['blocked_reason']}). ")
            + f"Read {', '.join(reads)}. "
            "Do not run wait or follow. When the user has decided, run the answer or resume command, "
            "then tell them to exit (/exit): `buildctl follow` continues in this terminal.")


class Follower:
    def __init__(self, ctrl: Any, writer: Callable[[], Any], task_id: str, *, after: int | None,
                 poll_seconds: float, worker_grace: float, prog: str, assistant: list[str],
                 emit: Callable[[str], None] = click.echo, ask: Callable[..., Any] = click.prompt,
                 confirm: Callable[..., bool] = click.confirm, run: Callable[..., Any] = subprocess.run,
                 sleep: Callable[[float], None] | None = None):
        self.ctrl, self.writer, self.task_id, self.after = ctrl, writer, task_id, after
        self.poll_seconds, self.worker_grace, self.prog, self.assistant = poll_seconds, worker_grace, prog, assistant
        self.emit, self.ask, self.confirm, self.run_cmd, self.sleep = emit, ask, confirm, run, sleep
        self._writer: Any = None

    def run(self) -> str:
        cursor = self.after
        while True:
            options = {} if self.sleep is None else {"sleep": self.sleep}
            result = Waiter(self.ctrl, self.task_id, after=cursor, timeout=0, poll_seconds=self.poll_seconds,
                            worker_grace=self.worker_grace, emit=self._emit, prog=self.prog, **options).run()
            if result.status == "continue" and result.cursor == cursor:
                (self.sleep or time.sleep)(self.poll_seconds)  # no new milestone: never spin on the same one
            cursor = result.cursor
            if result.status in {"accepted", "cancelled", "build"}:
                return result.status  # build: a session build waits for its chat (`buildctl build-packet`)
            if result.status in {"blocked", "needs_user"} and not self._decide():
                return result.status

    def _emit(self, line: str) -> None:
        if not line.startswith("next: "):  # follow runs the next wait itself
            self.emit(line)

    def _write_ctrl(self) -> Any:
        if self._writer is None:
            self._writer = self.writer()
        return self._writer

    # ----- decisions ----------------------------------------------------------------------------------
    def _decide(self) -> bool:
        """True: show the task again (an action ran, or the user wants the menu back). False: leave it blocked."""
        ctrl = self._write_ctrl()
        task = ctrl.task(self.task_id)
        if task["state"] not in STOPPED_FOR_USER and not parked(task):
            return True
        reason = task["blocked_reason"] or ("budget_exhausted" if capacity_park(task) else "parked")
        actions: dict[str, str] = {}
        if task["state"] == "NEEDS_USER" or reason == "missing_user_decision":
            actions["a"] = "answer the decision"
        elif reason == "repair_limit":
            actions["g"] = "grant more repair attempts"
        elif reason == "budget_exhausted":
            actions["g"] = "grant more model calls or time"
        elif reason in decisions.RESUMABLE or reason == "parked":
            actions["r"] = "resume (after fixing the cause)"
        actions["d"] = f"discuss it in a fresh {Path(self.assistant[0]).name} session"
        actions["q"] = "leave it blocked and stop following"
        self.emit("")
        for key, text in actions.items():
            self.emit(f"  [{key}] {text}")
        choice = self.ask("action", type=click.Choice(list(actions)), show_choices=False)
        if choice == "q":
            self.emit(f"{self.task_id} stays {task['state']} ({reason}); continue later with: "
                      f"{self.prog} follow {self.task_id}")
            return False
        try:
            if choice == "d":
                self._discuss(ctrl, task)
            elif choice == "a":
                self._answer(ctrl, task)
            elif reason == "repair_limit":
                self._grant_repairs(ctrl)
            elif reason == "budget_exhausted":
                self._grant_budget(ctrl)
            elif self.confirm(f"resume {self.task_id} now?", default=False):
                self.emit(f"resumed into {decisions.resume(ctrl, self.task_id)}")
        except BuildctlError as exc:
            self.emit(f"error: {exc}")
        return True

    def _answer(self, ctrl: Any, task: dict[str, Any]) -> None:
        decision_id = task["pending_decision_id"]
        row = ctrl.store.one("SELECT question_json FROM decisions WHERE decision_id=?", (decision_id,))
        if row is None:
            raise BuildctlError(f"pending decision {decision_id} is not recorded")
        options = json.loads(row["question_json"]).get("options")
        choice = self.ask("choice", type=click.Choice(options)) if options else "answer"
        text = self.ask("answer")
        data = {"decision_id": decision_id, "choice": choice, "text": text}
        self.emit(json.dumps(data))
        if not self.confirm("send this answer?", default=False):
            return
        fd, name = tempfile.mkstemp(prefix=f"buildctl-answer-{self.task_id}-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle)
            decisions.answer(ctrl, self.task_id, Path(name))
        finally:
            os.unlink(name)
        self.emit(f"answered {decision_id}")

    def _grant_repairs(self, ctrl: Any) -> None:
        repairs = self.ask("repair attempts to authorize", type=click.IntRange(min=1))
        calls = self.ask("model calls to grant as well (0 = none)", type=click.IntRange(min=0), default=0)
        command = f"resume {self.task_id} --grant-repairs {repairs}" + (f" --grant-calls {calls}" if calls else "")
        if self.confirm(f"{command}?", default=False):
            self.emit(f"resumed into {decisions.resume(ctrl, self.task_id, grant_calls=calls, grant_repairs=repairs)}")

    def _grant_budget(self, ctrl: Any) -> None:
        calls = self.ask("model calls to grant", type=click.IntRange(min=0), default=0)
        seconds = self.ask("seconds to add to the deadline", type=click.FloatRange(min=0), default=0.0)
        if not calls and not seconds:
            self.emit("nothing granted: resuming without a grant blocks again at once")
            return
        if self.confirm(f"resume {self.task_id} --grant-calls {calls} --grant-seconds {seconds:g}?", default=False):
            self.emit(f"resumed into {decisions.resume(ctrl, self.task_id, calls, seconds)}")

    def _discuss(self, ctrl: Any, task: dict[str, Any]) -> None:
        prompt = discussion_prompt(ctrl, task, self.prog)
        self.emit(f"opening {' '.join(self.assistant)} with a fresh, short context; exit it to return here")
        try:
            completed = self.run_cmd([*self.assistant, prompt], cwd=task["repo_path"])
        except OSError as exc:
            raise BuildctlError(f"cannot start {self.assistant[0]}: {exc}") from exc
        if completed.returncode:
            self.emit(f"{self.assistant[0]} exited with code {completed.returncode}")
