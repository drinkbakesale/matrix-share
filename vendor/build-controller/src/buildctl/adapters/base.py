"""Adapter contract shared by live and fake providers."""

from __future__ import annotations

import json
import os
import re
import threading
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from ..procutil import ProcOutcome, run_owned
from ..schemas import provider_schema
from ..util import atomic_write_json


@dataclass
class AgentRequest:
    call_id: str
    role: str
    provider: str
    model: str
    profile: str  # architect | builder | routine_review | astra_review
    cwd: Path
    attempt_dir: Path
    prompt_path: Path
    schema_name: str
    deadline_ts: float
    resume_session_id: str | None = None
    new_session_id: str | None = None
    readable_dirs: list[Path] = field(default_factory=list)
    writable_dirs: list[Path] = field(default_factory=list)
    context: dict[str, Any] = field(default_factory=dict)
    # The role's schema narrowed for this one request (calls.Prepared.schema); None means the role's own schema.
    schema: dict[str, Any] | None = None
    # Called with the in-flight call's token total so far, while it runs (adapters that report usage per message).
    on_usage: Callable[[int], None] | None = None

    @property
    def output_schema(self) -> dict[str, Any]:
        return self.schema if self.schema is not None else provider_schema(self.schema_name)

    @property
    def events_path(self) -> Path:
        return self.attempt_dir / "events.jsonl"

    @property
    def stderr_path(self) -> Path:
        return self.attempt_dir / "stderr.log"

    @property
    def schema_path(self) -> Path:
        return self.attempt_dir / "schema.json"


@dataclass
class AgentResult:
    status: str  # ok | error | timeout | cancelled
    exit_code: int | None = None
    parsed: Any = None
    parse_error: str | None = None
    session_id: str | None = None
    usage: dict[str, Any] | None = None
    reported_model: str | None = None
    identity_note: str = ""
    error_kind: str | None = None
    error_detail: str = ""
    extra: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in (
            "status", "exit_code", "parsed", "parse_error", "session_id", "usage", "reported_model",
            "identity_note", "error_kind", "error_detail", "extra")}


_UNAVAILABLE = re.compile(r"(?i)(model[^\n]{0,80}(not found|not available|not supported|does not exist|unknown)"
                          r"|unknown model|rate.?limit|\b429\b|quota|overloaded|\b529\b|\b503\b|"
                          r"service unavailable|could not resolve host|network error|connection refused)")
_PERMISSION = re.compile(r"(?i)(permission denied|not permitted|unauthori[sz]ed|\b401\b|\b403\b|forbidden|"
                         r"not logged in|login required|authentication (failed|required))")


def classify_error_text(text: str) -> str:
    if _UNAVAILABLE.search(text):
        return "unavailable_provider"
    if _PERMISSION.search(text):
        return "permission_denied"
    return "provider_error"


def read_jsonl(path: Path) -> tuple[list[dict[str, Any]], int]:
    events, bad = [], 0
    if not path.exists():
        return events, bad
    with open(path, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                value = json.loads(line)
            except ValueError:
                bad += 1
                continue
            if isinstance(value, dict):
                events.append(value)
    return events, bad


class AgentAdapter(ABC):
    provider = "abstract"

    @abstractmethod
    def argv(self, req: AgentRequest) -> list[str]: ...

    @abstractmethod
    def parse(self, req: AgentRequest, outcome: ProcOutcome | None) -> AgentResult: ...

    def env(self, req: AgentRequest) -> dict[str, str]:
        return dict(os.environ)

    def preflight(self, req: AgentRequest) -> AgentResult | None:
        return None

    def run(self, req: AgentRequest, on_start: Callable[[int, int, str], None],
            cancel_event: threading.Event | None) -> AgentResult:
        blocked = self.preflight(req)
        if blocked is not None:
            return blocked
        atomic_write_json(req.schema_path, req.output_schema)
        outcome = run_owned(self.argv(req), cwd=req.cwd, stdout_path=req.events_path,
                            stderr_path=req.stderr_path, env=self.env(req), deadline_ts=req.deadline_ts,
                            on_start=on_start, cancel_event=cancel_event, stdin_path=req.prompt_path,
                            on_poll=self.usage_poller(req))
        return self.parse(req, outcome)

    def stream_usage(self, event: dict[str, Any]) -> tuple[str, int] | None:
        """(message id, total tokens) for a streamed event that reports one message's usage; None otherwise."""
        return None

    def usage_poller(self, req: AgentRequest, every: float = 5.0) -> Callable[[], None] | None:
        """Tail the events file while the call runs and report its running token total to `req.on_usage`."""
        if req.on_usage is None:
            return None
        seen: dict[str, int] = {}
        state = {"offset": 0, "next": 0.0, "tail": b""}

        def poll() -> None:
            now = time.time()
            if now < state["next"]:
                return
            state["next"] = now + every
            try:
                with open(req.events_path, "rb") as fh:
                    fh.seek(state["offset"])
                    chunk = fh.read()
                state["offset"] += len(chunk)
                lines = (state["tail"] + chunk).split(b"\n")
                state["tail"] = lines.pop()  # an incomplete last line waits for the next poll
                for line in lines:
                    try:
                        found = self.stream_usage(json.loads(line))
                    except (ValueError, AttributeError):
                        continue
                    if found:
                        seen[found[0]] = max(seen.get(found[0], 0), found[1])
                if seen:
                    req.on_usage(sum(seen.values()))
            except Exception:  # an alert must never disturb the call it watches
                pass

        return poll

    def recover(self, req: AgentRequest) -> AgentResult | None:
        """After a controller crash: a complete, parseable result already on disk, or None."""
        result = self.parse(req, None)
        if result.status == "ok" and result.parsed is not None and result.parse_error is None:
            result.extra["recovered_from_artifacts"] = True
            return result
        return None


def terminal_status(outcome: ProcOutcome | None) -> AgentResult | None:
    if outcome is None:
        return None
    if outcome.launch_error:
        return AgentResult("error", error_kind="unavailable_provider", error_detail=outcome.launch_error)
    if outcome.cancelled:
        return AgentResult("cancelled", exit_code=outcome.exit_code, error_kind="cancelled",
                           error_detail="call cancelled by controller")
    if outcome.timed_out:
        return AgentResult("timeout", exit_code=outcome.exit_code, error_kind="timeout",
                           error_detail="call exceeded its deadline; provider-side effects and usage unknown")
    return None
