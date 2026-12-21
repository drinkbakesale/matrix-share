"""`buildctl dashboard`: the build inbox as a local web page a person can act from. It shows what `buildctl inbox`
shows (the same `inbox.entries`, so every stop is classified once, in stops.py) and adds four actions, each of which
is an existing controller operation: cancel a build, answer its pending question, resume it with the grants the person
types, and reopen the chat that is building it.

The server listens on 127.0.0.1 only. Every write needs the token the page was served with, a Host header naming this
server and a JSON body: a web page on another site cannot cancel a build by pointing a form or a script at it. Grants
spend money, so no grant field has a default and nothing is granted that was not typed."""

from __future__ import annotations

import json
import os
import re
import secrets
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

from . import chat, decisions, notify
from .config import load_config
from .controller import Controller
from .dashboard_page import PAGE
from .inbox import entries, health_problems, question_text
from .stops import capacity_park, parked
from .store import TERMINAL_STATES
from .util import BuildctlError

TASK_ID = re.compile(r"^t-\d{8}-[0-9a-f]{8}$")
MAX_BODY = 64 * 1024
MAX_GRANT = {"calls": 500, "seconds": 7 * 24 * 3600.0, "repairs": 50}
# What a person may choose when the stored question lists no options of its own (decisions.answer).
DEFAULT_CHOICES = {"recovery_escalation": ["guidance", "cancel"], "planning_questions": ["answer"],
                   "astra_question": ["answer"]}


def load_key(state_root: Path) -> str:
    """The dashboard's secret, created once and readable only by its owner, so the address stays the same across
    restarts and can be bookmarked."""
    path = Path(state_root) / "dashboard.key"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(secrets.token_urlsafe(32))
    if path.stat().st_mode & 0o077:
        raise BuildctlError(f"{path} is readable by other users; remove it and start the dashboard again")
    key = path.read_text(encoding="utf-8").strip()
    if len(key) < 32:
        raise BuildctlError(f"{path} does not hold a dashboard key; remove it and start the dashboard again")
    return key


def _decision(ctrl: Any, task: dict[str, Any]) -> dict[str, Any] | None:
    waiting = task["state"] == "NEEDS_USER" or (task["state"] == "BLOCKED"
                                                and task["blocked_reason"] == "missing_user_decision")
    if not waiting or not task["pending_decision_id"]:
        return None
    row = ctrl.store.one("SELECT kind, question_json FROM decisions WHERE decision_id=?",
                         (task["pending_decision_id"],))
    if row is None:
        return None
    question = json.loads(row["question_json"])
    choices = list(question.get("options") or DEFAULT_CHOICES.get(row["kind"], ["answer"]))
    if row["kind"] == "recovery_escalation" and question.get("staged_dir") and "approve_amendment" not in choices:
        choices.append("approve_amendment")
    return {"decision_id": task["pending_decision_id"], "kind": row["kind"], "choices": choices,
            "question": question_text(row["kind"], question)}


def _resume(task: dict[str, Any]) -> dict[str, Any] | None:
    """Which grants a resume of this build takes, and which one it cannot go without."""
    if parked(task):
        return {"grants": ["calls", "seconds"], "required": "calls" if capacity_park(task) else None}
    reason = task["blocked_reason"]
    if task["state"] != "BLOCKED" or reason == "missing_user_decision" or reason not in decisions.RESUMABLE:
        return None
    if reason == "repair_limit":
        return {"grants": ["repairs", "calls", "seconds"], "required": "repairs"}
    return {"grants": ["calls", "seconds"], "required": None}


def state(ctrl: Any, hours: float = 24.0, prog: str = "buildctl",
          found: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    data = entries(ctrl, hours, prog, found)
    for section in ("needs_you", "running", "finished"):
        for item in data[section]:
            task = ctrl.task(item["task_id"])
            link = chat.linked(ctrl, task["task_id"])
            item.update(builder=task["builder"], can_cancel=task["state"] not in TERMINAL_STATES,
                        decision=_decision(ctrl, task), resume=_resume(task),
                        chat={"cwd": link["cwd"]} if link else None)
    return data


# ----- actions ---------------------------------------------------------------------------------------
def _task_id(value: Any) -> str:
    if not isinstance(value, str) or not TASK_ID.fullmatch(value):
        raise BuildctlError("task_id is missing or is not a task id")
    return value


def _grant(body: dict[str, Any], name: str) -> float:
    value = body.get(f"grant_{name}", 0)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0 or value > MAX_GRANT[name]:
        raise BuildctlError(f"grant_{name} must be a number from 0 to {MAX_GRANT[name]}")
    if name != "seconds" and value != int(value):
        raise BuildctlError(f"grant_{name} must be a whole number")
    return value


def do_cancel(ctrl: Any, body: dict[str, Any]) -> dict[str, Any]:
    task_id = _task_id(body.get("task_id"))
    if body.get("confirm") != task_id:
        raise BuildctlError("cancelling needs `confirm` set to the task id being cancelled")
    return {"cancelled": task_id, "stopped": decisions.cancel(ctrl, task_id)}


def do_answer(ctrl: Any, body: dict[str, Any]) -> dict[str, Any]:
    task_id = _task_id(body.get("task_id"))
    answer = {key: body.get(key) for key in ("decision_id", "choice", "text")}
    if not all(isinstance(value, str) for value in answer.values()) or not answer["choice"]:
        raise BuildctlError("an answer needs decision_id, choice and text")
    with tempfile.TemporaryDirectory(prefix="buildctl-answer-") as scratch:
        path = Path(scratch) / "answer.json"
        path.write_text(json.dumps(answer), encoding="utf-8")
        kind = decisions.answer(ctrl, task_id, path)  # validates the schema, the pending decision and the choice
    return {"answered": answer["decision_id"], "kind": kind, "state": ctrl.task(task_id)["state"]}


def do_resume(ctrl: Any, body: dict[str, Any]) -> dict[str, Any]:
    task_id = _task_id(body.get("task_id"))
    calls, seconds, repairs = (_grant(body, name) for name in ("calls", "seconds", "repairs"))
    needs = (_resume(ctrl.task(task_id)) or {}).get("required")
    if needs and not {"calls": calls, "repairs": repairs}[needs]:
        # The page marks the field required; the server holds the rule, so a resume that would park again at once
        # (no calls to spend) is refused here and not after it has changed the build's state.
        raise BuildctlError(f"this build resumes only with a grant: type how many {needs} it may use")
    target = decisions.resume(ctrl, task_id, int(calls), float(seconds), int(repairs))
    return {"resumed": task_id, "into": target}


MATRIX_SESSION = re.compile(r"^[A-Za-z0-9._~-]{1,64}$")  # a tmux session name as Matrix lists it
OPEN_TIMEOUT = 90  # seconds; a closed chat is reopened with --resume, and Claude Code takes a while to start


def do_open_chat(ctrl: Any, body: dict[str, Any], show: Callable[[str], str],
                 post: Callable[..., dict[str, Any]]) -> dict[str, Any]:
    """Show the build's chat in Matrix desktop: Matrix finds the tmux session holding the conversation (reopening it
    with --resume when it is closed), then the desktop page is brought up on that session. With `announce` the chat
    is also told the build moved, typed in by Matrix as a relay is."""
    task_id = _task_id(body.get("task_id"))
    task = ctrl.task(task_id)
    link = chat.linked(ctrl, task_id)
    if link is None:
        raise BuildctlError(f"no chat is linked to {task_id}; link one with `buildctl link-chat {task_id} "
                            "--session ID --cwd DIR`")
    matrix = getattr(ctrl.config, "matrix_url", "")
    if not matrix:
        raise BuildctlError("Open chat shows the chat in Matrix desktop, and Matrix is switched off here "
                            "(notify.matrix_url is empty)")
    if link.get("provider") == "codex":
        raise BuildctlError("Matrix has no Codex reopen endpoint; reopen the existing GPT chat with: "
                            + chat.resume_command(link))
    where = {"sessionId": link["session_id"], "cwd": link["cwd"]}
    session = post(f"{matrix}/api/claude-sessions/open", where, timeout=OPEN_TIMEOUT).get("session")
    if not isinstance(session, str) or not MATRIX_SESSION.fullmatch(session):
        raise BuildctlError(f"Matrix did not name the session holding the chat (got {session!r})")
    shown = show(f"{matrix}/desktop.html#session={urllib.parse.quote(session, safe='')}")
    from .stops import chat_builds

    role = "carry on as its builder" if chat_builds(task) else "keep watching it (the workers build it)"
    message = (f"Build {task_id} changed from the build dashboard and is now {task['state']}. Run "
               f"`buildctl check {task_id} --wait-only` and {role}.") if body.get("announce") else None
    if message:
        post(f"{matrix}/api/claude-sessions/relay", {**where, "message": message})
    return {"opened": task_id, "announced": bool(message), "session": session, "shown": shown}


# ----- http ------------------------------------------------------------------------------------------
class Dashboard:
    def __init__(self, config_path: str | None, *, host: str = "127.0.0.1", port: int = 8799, hours: float = 24.0,
                 show: Callable[[str], str] = chat.show_desktop, post: Callable[..., dict[str, Any]] | None = None):
        if host not in {"127.0.0.1", "localhost"}:
            raise BuildctlError("the dashboard cancels builds and spends grants: it listens on this machine only")
        self.config_path, self.hours, self.show = config_path, hours, show
        self.post = post or notify._post
        # One secret, kept in a file only this user can read, both opens the page and authorizes every request. A
        # process that can merely reach the port (another user, a sandboxed tool) gets nothing without it.
        self.token = load_key(load_config(config_path).state_root)
        # The health check waits on other services (ten seconds when the GPU queue is down). It runs on its own
        # thread and the page is served the last result, so the build list never waits for it.
        self.problems: list[dict[str, Any]] | None = None
        self._stop = threading.Event()
        self.server = ThreadingHTTPServer((host, port), self._handler())
        self.port = self.server.server_address[1]
        self.hosts = {f"127.0.0.1:{self.port}", f"localhost:{self.port}"}
        self.base = f"http://127.0.0.1:{self.port}"
        self.url = f"{self.base}/?key={self.token}"
        self.routes: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
            "/api/cancel": lambda body: do_cancel(self.ctrl(), body),
            "/api/answer": lambda body: do_answer(self.ctrl(), body),
            "/api/resume": lambda body: do_resume(self.ctrl(), body),
            "/api/open-chat": lambda body: do_open_chat(self.ctrl(read_only=True), body, self.show,
                                                                         self.post)}

    def ctrl(self, read_only: bool = False) -> Controller:
        return Controller(load_config(self.config_path), read_only=read_only)  # one per request, as the CLI does

    def _handler(self) -> type[BaseHTTPRequestHandler]:
        dash = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:  # the terminal that started it is not a request log
                return

            def _send(self, status: int, content_type: str, payload: bytes) -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; "
                                                            "style-src 'unsafe-inline'; frame-ancestors 'none'")
                self.end_headers()
                self.wfile.write(payload)

            def _json(self, status: int, value: dict[str, Any]) -> None:
                self._send(status, "application/json", json.dumps(value).encode("utf-8"))

            def _local(self) -> bool:
                if self.headers.get("Host") in dash.hosts:
                    return True
                self._json(403, {"error": "this dashboard answers only as 127.0.0.1 or localhost"})
                return False

            def do_GET(self) -> None:
                if not self._local():
                    return
                page, _, query = self.path.partition("?")
                if page == "/":
                    if not secrets.compare_digest(query, f"key={dash.token}"):
                        self._send(403, "text/plain; charset=utf-8",
                                   b"Open the dashboard with the address `buildctl dashboard` prints "
                                   b"(or `buildctl dashboard --open`): it carries the key this page needs.\n")
                        return
                    self._send(200, "text/html; charset=utf-8", PAGE.replace("__TOKEN__", dash.token).encode("utf-8"))
                elif self.path == "/api/state":
                    if not secrets.compare_digest(self.headers.get("X-Dashboard-Token") or "", dash.token):
                        self._json(403, {"error": "missing or stale dashboard token: reload the page"})
                        return
                    try:
                        found = dash.problems
                        data = state(dash.ctrl(read_only=True), dash.hours, found=found or [])
                        self._json(200, {**data, "problems_checked": found is not None, "hours": dash.hours})
                    except Exception as exc:  # the page shows it; a dropped connection would say nothing
                        self._json(500, {"error": f"{type(exc).__name__}: {exc}"})
                else:
                    self._json(404, {"error": "not found"})

            def do_POST(self) -> None:
                if not self._local():
                    return
                if not secrets.compare_digest(self.headers.get("X-Dashboard-Token") or "", dash.token):
                    self._json(403, {"error": "missing or stale dashboard token: reload the page"})
                    return
                if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
                    self._json(415, {"error": "send application/json"})
                    return
                length = self.headers.get("Content-Length") or ""
                if not length.isdigit() or int(length) > MAX_BODY:
                    self._json(413, {"error": f"a request body of at most {MAX_BODY} bytes is required"})
                    return
                try:
                    body = json.loads(self.rfile.read(int(length)).decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    self._json(400, {"error": "the request body is not JSON"})
                    return
                if not isinstance(body, dict):
                    self._json(400, {"error": "the request body must be a JSON object"})
                    return
                route = dash.routes.get(self.path)
                if route is None:
                    self._json(404, {"error": "not found"})
                    return
                try:
                    self._json(200, route(body))
                except BuildctlError as exc:  # the controller's own refusal, in its own words
                    self._json(400, {"error": str(exc)})
                except Exception as exc:  # a fault, reported as one: the page shows it beside the build
                    self._json(500, {"error": f"{type(exc).__name__}: {exc}"})

        return Handler

    def _watch_health(self, every: float) -> None:
        while not self._stop.is_set():
            try:
                self.problems = health_problems(self.ctrl(read_only=True))
            except Exception as exc:  # shown on the page: a health check that cannot run is itself the problem
                self.problems = [{"key": "dashboard:health", "kind": "health check failed", "project": None,
                                  "task_id": None, "message": f"The dashboard could not check for problems: {exc}"}]
            self._stop.wait(every)

    def serve_forever(self, health_every: float = 30.0) -> None:
        threading.Thread(target=self._watch_health, args=(health_every,), daemon=True).start()
        self.server.serve_forever()

    def start(self) -> threading.Thread:
        thread = threading.Thread(target=self.serve_forever, daemon=True)
        thread.start()
        return thread

    def close(self) -> None:
        self._stop.set()
        self.server.shutdown()
        self.server.server_close()
