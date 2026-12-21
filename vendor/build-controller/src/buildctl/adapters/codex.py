"""Codex CLI adapter (`codex exec --json --output-schema`). Every call is a new session: resume is refused."""

from __future__ import annotations

import json
import os
from typing import Any

from ..procutil import ProcOutcome
from ..util import BuildctlError
from .base import AgentAdapter, AgentRequest, AgentResult, classify_error_text, read_jsonl, terminal_status

SANDBOX = {"builder": "workspace-write", "architect": "workspace-write", "astra_review": "workspace-write", "routine_review": "read-only",
           # Astra writes an amendment bundle into its output directory; Terra only reads and proposes actions.
           "recovery_direction": "workspace-write", "recovery_operator": "read-only",
           # A builder diagnosis (diagnosis_build.py) writes scratch only in its own cwd, never the task worktree.
           "diagnostic": "workspace-write"}
IDENTITY_NOTE = "codex exec --json events do not report the serving model; requested model recorded only"


class CodexAdapter(AgentAdapter):
    provider = "codex"

    def __init__(self, settings: dict[str, Any]):
        self.settings = settings

    def preflight(self, req: AgentRequest) -> AgentResult | None:
        if self.settings.get("forbid_api_key_env", True) and os.environ.get("CODEX_API_KEY"):
            return AgentResult("error", error_kind="permission_denied",
                               error_detail="CODEX_API_KEY is set; refusing to switch Codex to API-key billing")
        if req.profile not in SANDBOX:
            return AgentResult("error", error_kind="provider_error",
                               error_detail=f"codex adapter has no permission profile {req.profile}")
        return None

    def argv(self, req: AgentRequest) -> list[str]:
        sandbox = SANDBOX[req.profile]
        last = req.attempt_dir / "last_message.json"
        common = ["--json", "-m", req.model, "--output-schema", str(req.schema_path), "-o", str(last),
                  "--skip-git-repo-check", "-c", 'approval_policy="never"']
        extra = [str(a) for a in self.settings.get("extra_args", [])]
        exe = self.settings.get("executable", "codex")
        if req.resume_session_id:  # every Codex call is a new session (calls.run_agent refuses earlier); never resume
            raise BuildctlError(f"refusing to resume Codex session {req.resume_session_id}: Codex calls are always "
                                "fresh `codex exec` sessions")
        argv = [exe, "exec", *common, "-s", sandbox, "-C", str(req.cwd)]
        for directory in req.writable_dirs:
            argv += ["--add-dir", str(directory)]
        return [*argv, *extra, "-"]

    def parse(self, req: AgentRequest, outcome: ProcOutcome | None) -> AgentResult:
        events, bad_lines = read_jsonl(req.events_path)
        session = next((e.get("thread_id") for e in events if e.get("type") == "thread.started"), None)
        usage: dict[str, Any] | None = None
        final_text = None
        errors = []
        completed = False
        for event in events:
            kind = event.get("type")
            if kind == "turn.completed":
                completed = True
                data = event.get("usage") or {}
                usage = usage or {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0,
                                  "reasoning_tokens": 0}
                usage["input_tokens"] += int(data.get("input_tokens", 0))
                usage["cached_input_tokens"] += int(data.get("cached_input_tokens", 0))
                usage["output_tokens"] += int(data.get("output_tokens", 0))
                usage["reasoning_tokens"] += int(data.get("reasoning_output_tokens", 0))
            elif kind == "item.completed" and (event.get("item") or {}).get("type") == "agent_message":
                final_text = event["item"].get("text")
            elif kind in {"error", "turn.failed"}:
                errors.append(json.dumps(event)[:1000])
        last = req.attempt_dir / "last_message.json"
        if last.exists():
            final_text = last.read_text(encoding="utf-8")
        early = terminal_status(outcome)
        if early is not None:
            early.session_id, early.identity_note = session, IDENTITY_NOTE
            early.usage = None  # partial or absent usage is unknown, not zero
            return early
        stderr = req.stderr_path.read_text(encoding="utf-8", errors="replace") if req.stderr_path.exists() else ""
        exit_code = outcome.exit_code if outcome else None
        if (outcome is not None and exit_code != 0) or errors or (outcome is None and not completed):
            detail = ("\n".join(errors) + "\n" + stderr[-2000:]).strip() or f"exit code {exit_code}"
            return AgentResult("error", exit_code=exit_code, session_id=session, usage=usage if completed else None,
                               identity_note=IDENTITY_NOTE, error_kind=classify_error_text(detail),
                               error_detail=detail[:4000], extra={"unparsed_event_lines": bad_lines})
        parsed, parse_error = None, None
        try:
            parsed = json.loads(final_text) if final_text is not None else None
            if parsed is None:
                parse_error = "no final agent message"
        except ValueError as exc:
            parse_error = f"final message is not JSON: {exc}"
        return AgentResult("ok", exit_code=exit_code, parsed=parsed, parse_error=parse_error, session_id=session,
                           usage=usage, identity_note=IDENTITY_NOTE,
                           error_kind="malformed_output" if parse_error else None,
                           extra={"unparsed_event_lines": bad_lines,
                                  **({"rejected_output": final_text[:20000]} if parse_error and final_text else {})})
