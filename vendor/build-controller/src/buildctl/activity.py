"""One-line, human-readable activity from agent event streams, shown by `buildctl wait`.

Shapes follow the live captures of 2026-09-14: Claude Code `-p --output-format stream-json` (assistant
tool_use blocks, user tool_result errors, result) and `codex exec --json` (item.started command_execution,
item.completed agent_message / command_execution)."""

from __future__ import annotations

import json
import os
import shlex
from pathlib import Path
from typing import Any, Callable

MAX_CHARS = 140
_PATH_TOOLS = {"Read", "Edit", "Write", "MultiEdit", "NotebookEdit"}


def clip(text: Any, limit: int = MAX_CHARS) -> str:
    """One line of at most `limit` characters; leading indentation is kept, inner whitespace collapsed."""
    raw = str(text)
    line = raw[: len(raw) - len(raw.lstrip(" "))] + " ".join(raw.split())
    return line if len(line) <= limit else line[: limit - 1] + "…"


def short_path(path: str, cwd: str | None) -> str:
    if cwd and path:
        rel = os.path.relpath(os.path.realpath(path), os.path.realpath(cwd))
        if not rel.startswith(".."):
            return rel
    home = str(Path.home())
    return "~" + path[len(home):] if path.startswith(home + os.sep) else path


def _tool_line(name: str, data: dict[str, Any], cwd: str | None) -> str:
    if name == "Bash":
        return f"Bash: {data.get('command', '')}"
    if name in _PATH_TOOLS:
        return f"{name} {short_path(str(data.get('file_path') or data.get('notebook_path') or ''), cwd)}"
    if name in {"Glob", "Grep"}:
        where = f" in {short_path(str(data['path']), cwd)}" if data.get("path") else ""
        return f"{name} {data.get('pattern', '')}{where}"
    if name == "StructuredOutput":
        return f"submitted report (status {data['status']})" if data.get("status") else "submitted report"
    if name in {"Task", "Agent"}:
        return f"{name}: {data.get('description') or data.get('prompt', '')}"
    return name


def _result_text(content: Any) -> str:
    if isinstance(content, list):
        return " ".join(str(block.get("text", "")) for block in content if isinstance(block, dict))
    return str(content)


def claude_lines(event: dict[str, Any], cwd: str | None) -> list[str]:
    kind = event.get("type")
    # Provider status events can carry a plain string instead of a message object.
    message = event.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
    if kind == "assistant":
        return [clip(_tool_line(str(b.get("name")), b.get("input") or {}, cwd)) for b in blocks
                if b.get("type") == "tool_use"]
    if kind == "user":
        return [clip(f"tool error: {_result_text(b.get('content'))}") for b in blocks
                if b.get("type") == "tool_result" and b.get("is_error")]
    if kind == "result":
        return [f"claude session ended: {event.get('subtype')}" + (" (error)" if event.get("is_error") else "")]
    return []


def unwrap_shell(command: str) -> str:
    """`/bin/zsh -lc '<script>'` -> `<script>`; anything else unchanged."""
    try:
        argv = shlex.split(command)
    except ValueError:
        return command
    if len(argv) == 3 and os.path.basename(argv[0]) in {"sh", "bash", "zsh"} and argv[1] in {"-c", "-lc"}:
        return argv[2]
    return command


def codex_lines(event: dict[str, Any], cwd: str | None) -> list[str]:
    kind = event.get("type")
    item = event.get("item") or {}
    item_type = item.get("type")
    if kind == "item.started":
        if item_type == "command_execution":
            return [clip(f"$ {unwrap_shell(str(item.get('command', '')))}")]
        return [] if item_type in {"agent_message", "reasoning"} else [clip(str(item_type))]
    if kind == "item.completed" and item_type == "command_execution":
        return [f"exit {item['exit_code']}"] if item.get("exit_code") not in (0, None) else []
    if kind == "item.completed" and item_type == "agent_message":
        text = str(item.get("text") or "").strip()
        if text.startswith("{"):
            return ["returned structured result"]
        return [clip(f"says: {text}")] if text else []
    if kind in {"error", "turn.failed"}:
        return [clip(f"error: {json.dumps(event)}")]
    return []


def fake_lines(event: dict[str, Any], cwd: str | None) -> list[str]:
    if event.get("type") == "result":
        return ["submitted result"]
    if event.get("type") == "error":
        return [clip(f"error: {event.get('message')}")]
    return []


RENDERERS: dict[str, Callable[[dict[str, Any], str | None], list[str]]] = {
    "claude": claude_lines, "codex": codex_lines, "fake": fake_lines}


class EventTail:
    """Renders complete lines appended to an events.jsonl since the previous read."""

    def __init__(self, path: Path, provider: str, cwd: str | None):
        if provider not in RENDERERS:
            raise ValueError(f"no activity renderer for provider {provider!r}")
        self.path, self.render, self.cwd = path, RENDERERS[provider], cwd
        self.offset = 0
        self.partial = b""

    def skip_existing(self) -> None:
        """Start after the last complete line already written; a line still being written is rendered later."""
        if self.path.exists():
            self.offset = self.path.read_bytes().rfind(b"\n") + 1
            self.partial = b""

    def read(self) -> list[str]:
        if not self.path.exists():
            return []
        with open(self.path, "rb") as handle:
            handle.seek(self.offset)
            chunk = handle.read()
        self.offset += len(chunk)
        *complete, self.partial = (self.partial + chunk).split(b"\n")
        lines: list[str] = []
        for raw in complete:
            if not raw.strip():
                continue
            try:
                event = json.loads(raw)
            except ValueError:
                lines.append("(unparseable event line)")
                continue
            if isinstance(event, dict):
                lines.extend(self.render(event, self.cwd))
        return lines
