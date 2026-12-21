"""Claude Code adapter (`claude -p --output-format stream-json --json-schema`, explicit sessions)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from ..procutil import ProcOutcome
from .base import AgentAdapter, AgentRequest, AgentResult, classify_error_text, read_jsonl, terminal_status


# The diagnostic profile (diagnosis_build.py), distinct from the builder's acceptEdits: a fresh session in the default
# permission mode with prompts off, so only the listed tools run. Reading is allowed; writing only inside its scratch
# directories (the call's writable_dirs); no shell, no network tools. The pre-fix source and the controller's evidence
# are readable through --add-dir and read-only on disk; the task worktree is never given to it, and the controller
# checks it is untouched after the call.
# The recovery director (stages/recovering.py) runs the same way: it reads the task directory and writes its plan
# and any amendment bundle only in its recovery_out directory; the controller executes the plan, never the director.
RESTRICTED = {"diagnostic", "recovery_direction"}
DIAGNOSTIC_READ = ["Read", "Grep", "Glob"]
DIAGNOSTIC_DENIED = ["Bash", "NotebookEdit", "WebFetch", "WebSearch", "Task"]


def diagnostic_tools(writable: list[Any]) -> list[str]:
    scoped = [f"{tool}(/{Path(d).resolve()}/**)" for d in writable for tool in ("Write", "Edit")]
    return DIAGNOSTIC_READ + scoped


class ClaudeAdapter(AgentAdapter):
    provider = "claude"

    def __init__(self, settings: dict[str, Any]):
        self.settings = settings

    def preflight(self, req: AgentRequest) -> AgentResult | None:
        if self.settings.get("forbid_api_key_env", True) and os.environ.get("ANTHROPIC_API_KEY"):
            return AgentResult("error", error_kind="permission_denied",
                               error_detail="ANTHROPIC_API_KEY is set; refusing to switch Claude Code to "
                                            "API-key billing")
        if req.profile not in {"builder", *RESTRICTED}:
            return AgentResult("error", error_kind="provider_error",
                               error_detail=f"claude adapter has no permission profile {req.profile}")
        return None

    def argv(self, req: AgentRequest) -> list[str]:
        diagnostic = req.profile in RESTRICTED
        tools = diagnostic_tools(req.writable_dirs) if diagnostic else self.settings.get("allowed_tools", [])
        argv = [self.settings.get("executable", "claude"), "-p", "--output-format", "stream-json", "--verbose",
                "--model", req.model, "--json-schema", json.dumps(req.output_schema),
                "--permission-mode", "default" if diagnostic else self.settings.get("permission_mode", "acceptEdits"),
                "--permission-prompts", "none",
                "--allowedTools", ",".join(tools), "--no-chrome"]
        if diagnostic:
            if req.resume_session_id:
                raise ValueError("a diagnostic call never resumes a writable builder session")
            argv += ["--disallowedTools", ",".join(DIAGNOSTIC_DENIED)]
        if req.resume_session_id:
            argv += ["--resume", req.resume_session_id]
        elif req.new_session_id:
            argv += ["--session-id", req.new_session_id]
        for directory in req.readable_dirs:
            argv += ["--add-dir", str(directory)]
        return [*argv, *[str(a) for a in self.settings.get("extra_args", [])]]

    def stream_usage(self, event: dict[str, Any]) -> tuple[str, int] | None:
        """An assistant message's usage (one event per content block repeats it, so callers key by message id)."""
        message = event.get("message") if event.get("type") == "assistant" else None
        usage = message.get("usage") if isinstance(message, dict) else None
        if not isinstance(usage, dict) or not message.get("id"):
            return None
        return str(message["id"]), int(usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0)
                                       + usage.get("cache_read_input_tokens", 0) + usage.get("output_tokens", 0))

    def parse(self, req: AgentRequest, outcome: ProcOutcome | None) -> AgentResult:
        events, bad_lines = read_jsonl(req.events_path)
        init = next((e for e in events if e.get("type") == "system" and e.get("subtype") == "init"), {})
        result = next((e for e in reversed(events) if e.get("type") == "result"), None)
        session = (result or {}).get("session_id") or init.get("session_id")
        reported = init.get("model")
        usage = None
        extra: dict[str, Any] = {"unparsed_event_lines": bad_lines, "api_key_source": init.get("apiKeySource")}
        if result is not None and isinstance(result.get("usage"), dict):
            raw = result["usage"]
            usage = {
                "input_tokens": int(raw.get("input_tokens", 0)),
                "cache_creation_input_tokens": int(raw.get("cache_creation_input_tokens", 0)),
                "cache_read_input_tokens": int(raw.get("cache_read_input_tokens", 0)),
                "output_tokens": int(raw.get("output_tokens", 0)),
                "cost_usd_reported": result.get("total_cost_usd"),
                "models": sorted((result.get("modelUsage") or {}).keys()),
            }
            extra["permission_denials"] = result.get("permission_denials", [])
        early = terminal_status(outcome)
        if early is not None:
            early.session_id, early.reported_model, early.extra = session, reported, extra
            return early
        exit_code = outcome.exit_code if outcome else None
        stderr = req.stderr_path.read_text(encoding="utf-8", errors="replace") if req.stderr_path.exists() else ""
        if result is None or result.get("is_error") or (outcome is not None and exit_code != 0):
            detail = json.dumps(result)[:2000] if result else ""
            detail = (detail + "\n" + stderr[-2000:]).strip() or f"exit code {exit_code}"
            return AgentResult("error", exit_code=exit_code, session_id=session, usage=usage, reported_model=reported,
                               error_kind=classify_error_text(detail), error_detail=detail[:4000], extra=extra)
        parsed = result.get("structured_output")
        parse_error = None if parsed is not None else "result event has no structured_output"
        return AgentResult("ok", exit_code=exit_code, parsed=parsed, parse_error=parse_error, session_id=session,
                           usage=usage, reported_model=reported,
                           identity_note="model reported by Claude Code init event and result modelUsage",
                           error_kind="malformed_output" if parse_error else None, extra=extra)
