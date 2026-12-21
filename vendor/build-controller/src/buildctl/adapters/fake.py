"""Deterministic fake provider. Runs a real subprocess that follows a scripted step per role."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import buildctl

from ..procutil import ProcOutcome
from ..util import atomic_write_json
from .base import AgentAdapter, AgentRequest, AgentResult, read_jsonl, terminal_status


class FakeAdapter(AgentAdapter):
    provider = "fake"

    def __init__(self, script: Path):
        self.script = Path(script)

    def argv(self, req: AgentRequest) -> list[str]:
        request_file = req.attempt_dir / "fake_request.json"
        atomic_write_json(request_file, {
            "call_id": req.call_id, "role": req.role, "model": req.model, "profile": req.profile,
            "schema_name": req.schema_name,
            "cwd": str(req.cwd), "attempt_dir": str(req.attempt_dir),
            "resume_session_id": req.resume_session_id, "new_session_id": req.new_session_id,
            "context": req.context,
        })
        return [sys.executable, "-m", "buildctl.adapters.fake_agent", "--script", str(self.script),
                "--request", str(request_file)]

    def env(self, req: AgentRequest) -> dict[str, str]:
        env = dict(os.environ)
        src = str(Path(buildctl.__file__).resolve().parent.parent)
        env["PYTHONPATH"] = src + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        return env

    def parse(self, req: AgentRequest, outcome: ProcOutcome | None) -> AgentResult:
        events, bad = read_jsonl(req.events_path)
        session = next((e["session_id"] for e in events if e.get("type") == "session"), None)
        result = next((e for e in reversed(events) if e.get("type") == "result"), None)
        error = next((e for e in reversed(events) if e.get("type") == "error"), None)
        usage = result.get("usage") if result else None
        early = terminal_status(outcome)
        if early is not None:
            early.session_id = session
            return early
        exit_code = outcome.exit_code if outcome else None
        if error is not None or (outcome is not None and exit_code != 0) or result is None:
            kind = (error or {}).get("error_kind") or "provider_error"
            detail = (error or {}).get("message") or f"fake agent exit code {exit_code}"
            return AgentResult("error", exit_code=exit_code, session_id=session, usage=usage,
                               error_kind=kind, error_detail=detail, extra={"unparsed_event_lines": bad})
        if "raw" in result:
            return AgentResult("ok", exit_code=exit_code, parsed=None, parse_error="final output is not JSON",
                               session_id=session, usage=usage, error_kind="malformed_output",
                               reported_model=req.model, identity_note="fake provider")
        return AgentResult("ok", exit_code=exit_code, parsed=result.get("structured_output"), session_id=session,
                           usage=usage, reported_model=req.model, identity_note="fake provider",
                           extra={"unparsed_event_lines": bad})
