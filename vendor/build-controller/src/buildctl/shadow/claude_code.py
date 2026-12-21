"""Claude Code hook capture (`buildctl shadow hook`): observe interactive coding sessions, never steer them.

Claude Code runs this command on PreToolUse, PostToolUse, UserPromptSubmit and Stop with the hook JSON on stdin. The
hook only appends to the local sidecar; the existing external `shadow worker` later asks the providers. Contract:

* Always exit 0 and write nothing to stdout or stderr (Claude Code reads hook stdout as decisions/context, and exit 2
  blocks). Every error, including bad input, bad configuration, a missing/locked/read-only store and an unreadable
  transcript, fails open. No provider, worker thread, network call, migration or store creation happens here.
* Bounded work: stdin, the transcript tail window, the lag search, the state and each fact are size-capped, the SQLite
  lock wait is a few milliseconds and a monotonic deadline abandons a capture rather than delay Claude.
* No answer leakage: a tool capture's state ends before the transcript entry that carries the current tool_use (and
  every entry of the same assistant message); a Stop capture's state ends at the last user/tool-result entry, before
  the final response. The hook's own tool name/input, ids and labels never enter the state. Audit flags that differ
  by event (`tool_use_id_found`, boundary diagnostics) stay in the stored completeness record; requests and exports
  see only `protocol.CC_VISIBLE_COMPLETENESS`.
* Sampling: a tool call is captured iff int(sha256(tool_use_id), 16) % sample_every == 0 (both classes, label
  `continue` plus the tool category); every Stop is captured (label `stop`). The first capture of an identity stands.
* Outcomes are observations (`cc_tool_result`, `cc_user_prompt`, `cc_turn_stop`) with explicit unknowns. They are
  never correctness labels, and a Stop is a turn ending, not session or task success.
"""

from __future__ import annotations

import hashlib
import json
import mmap
import os
import re
import shlex
import sqlite3
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO

from ..util import sha256_json, utc_now
from . import labels as labels_mod
from .protocol import NODES
from .eligibility import REQUEST_UNAVAILABLE, cc_view_gap
from .store import HOOK_MIN_SCHEMA, LABEL_SCHEMA, ShadowStore, _secret_env_values, cached_usage, redact, shadow_root

EVENTS = ("PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop")
TOOL_NODE, TURN_NODE = "cc_tool_category", "cc_continue_vs_stop"
COHORT = "real/claude_code/partial_context"
PROJECTION = "cc-transcript-v2"  # recorded as the decision's template fingerprint
# v2 (2026-10-14, shadow v3): every view pins the latest genuine user request before the decision boundary
# (`latest_request`), found in the tail or by a bounded backward search of the unread prefix; see `_latest_request`.
LEGACY_PROJECTIONS = ("cc-transcript-v1",)
ASYMMETRY = ("claude_code_partial_transcript: the shadow sees a bounded, redacted transcript tail only; no system "
             "prompt, tool definitions, file contents read off-screen or thinking")

MAX_STDIN_BYTES = 2 * 1024 * 1024
WINDOW_BYTES = 256 * 1024             # transcript tail read per capture
MAX_READ_CALLS = 4                    # pread calls per capture (short reads are retried at most this often)
PREFIX_SEARCH_MAX_BYTES = 8 * 1024 * 1024  # lag proof: whole-file id search only below this size
MAX_TEXT_BYTES = 64 * 1024            # any single hook string field considered
FACT_EXCERPT_BYTES = 300
REQUEST_EXCERPT_BYTES = 600          # fixed excerpt of the pinned request (head), part of the projection
# Abandon (fail open) a capture that is already this late before writing: the write itself measures ~1-5 ms, so a
# later capture would exceed the 50 ms budget anyway, while an earlier cutoff loses captures that would have fit.
CAPTURE_DEADLINE_SECONDS = 0.042
BUSY_TIMEOUT_MS = 10
ROW_ALLOWANCE_BYTES = 16384           # per captured row beyond its state: rows, manifest, invocations, WAL growth (measured)
_ID = re.compile(r"^[A-Za-z0-9_.:@-]{1,200}$")

_CORRECTION_SIGNALS = (
    ("leading_no", re.compile(r"^\s*(no|nope)\s*($|[,.!;:-])", re.I)),
    ("leading_stop_or_wait", re.compile(r"^\s*(stop|wait|hold on)\b", re.I)),
    ("undo_or_revert", re.compile(r"\b(undo|revert|roll ?back)\b", re.I)),
    ("thats_wrong", re.compile(r"\b(that'?s|this is|it'?s) (wrong|incorrect|not right)\b", re.I)),
    ("not_what_asked", re.compile(r"\bnot what i (asked|wanted|meant)\b", re.I)),
)


# ----- identities and sampling ----------------------------------------------------------------------------------------
def _h(*parts: str) -> str:
    return hashlib.sha256("\x00".join(parts).encode()).hexdigest()


def sampled(tool_use_id: str, sample_every: int) -> bool:
    """The frozen selection rule: independent of process hash seed, transcript, outcome, category or counters."""
    return int(hashlib.sha256(tool_use_id.encode("utf-8")).hexdigest(), 16) % sample_every == 0


def session_key(session_id: str) -> str:
    return "cc-session:" + _h("cc-session", session_id)[:32]


def turn_key(session_id: str, prompt_id: str | None) -> str | None:
    return None if not prompt_id else "cc-turn:" + _h("cc-turn", session_id, prompt_id)[:32]


def tool_source(session_id: str, tool_use_id: str) -> str:
    return "cc-tool:" + _h("cc-tool", session_id, tool_use_id)[:40]


def stop_source(session_id: str, prompt_id: str | None, occurrence: str | None) -> str | None:
    if prompt_id:
        return "cc-stop:p:" + _h("cc-stop-prompt", session_id, prompt_id)[:40]
    if occurrence:
        return "cc-stop:o:" + _h("cc-stop-occurrence", session_id, occurrence)[:40]
    return None


def decision_id(source_key: str, decision_class: str) -> str:
    return "dec-" + sha256_json([source_key, decision_class])[7:27]


# ----- tool categories ------------------------------------------------------------------------------------------------
# The label policy (functional Bash classification, versioned) lives in labels.py; re-exported here for callers.
tool_category = labels_mod.tool_category
CATEGORY_BY_TOOL = labels_mod.CATEGORY_BY_TOOL


def is_test_command(command: Any) -> bool:
    """Recognize an executed test invocation in shell text without running or evaluating it. `echo pytest` and
    `cat pytest.log` are not test runs; each command of a pipeline/list is checked from its first word. Used for the
    PostToolUse test observation; the decision label itself comes from labels.classify_bash."""
    if not isinstance(command, str):
        return False
    for line in command[:4096].splitlines():
        try:
            lexer = shlex.shlex(line, posix=True, punctuation_chars=True)
            lexer.whitespace_split = True
            tokens = list(lexer)
        except ValueError:
            continue
        segment: list[str] = []
        skip_next = False
        for token in [*tokens, ";"]:
            if skip_next:
                skip_next = False
                continue
            if token and set(token) <= set("<>"):
                skip_next = True  # a redirection target is a file name, not a command
                continue
            if token and set(token) <= set("&|;()"):
                if labels_mod.test_segment(segment):
                    return True
                segment = []
                continue
            segment.append(token)
    return False


# ----- transcript projection ------------------------------------------------------------------------------------------
@dataclass
class Projection:
    state: str
    completeness: dict[str, Any]
    occurrence: str | None = None  # Stop fallback identity: the boundary record (last user/tool-result record)
    turn_anchor: str | None = None  # the last user PROMPT record before the cut (turn identity without prompt_id)


@dataclass
class _Entry:
    offset: int
    raw: bytes
    obj: dict[str, Any] | None
    conversational: bool = False
    meta: dict[str, Any] = field(default_factory=dict)


def _cut_bytes(text: str, limit: int) -> tuple[str, bool]:
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text, False
    return data[:max(0, limit)].decode("utf-8", errors="ignore"), True


class _Renderer:
    """Turns transcript records into a compact, redacted, bounded view. Never renders ids or uuids."""

    def __init__(self) -> None:
        self.env = _secret_env_values()
        self.redactions = 0
        self.cut = False
        self.thinking_omitted = 0

    def text(self, value: Any, limit: int) -> str:
        if not isinstance(value, str):
            value = json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
        # redact before cutting (with headroom) so a secret is never half-kept at the boundary
        value, n = redact(value[: limit + 512], self.env)
        self.redactions += n
        value, cut = _cut_bytes(value, limit)
        self.cut = self.cut or cut or False
        return value

    def entry(self, obj: dict[str, Any], limit: int) -> dict[str, Any]:
        message = obj.get("message") or {}
        role = message.get("role") if message.get("role") in ("user", "assistant") else obj.get("type")
        content = message.get("content")
        blocks: list[dict[str, Any]] = []
        remaining = max(0, limit)
        pieces = [{"type": "text", "text": content}] if isinstance(content, str) else (
            content if isinstance(content, list) else [])
        for block in pieces:
            if not isinstance(block, dict) or remaining <= 0:
                if remaining <= 0:
                    self.cut = True
                break
            kind = block.get("type")
            if kind == "text":
                out = {"text": self.text(block.get("text", ""), remaining)}
            elif kind == "tool_use":
                out = {"tool_use": self.text(block.get("name", ""), 200),
                       "input": self.text(block.get("input", {}), remaining)}
            elif kind == "tool_result":
                body = block.get("content")
                if isinstance(body, list):
                    body = "\n".join(b.get("text", "") for b in body if isinstance(b, dict) and b.get("type") == "text")
                out = {"tool_result": self.text(body if body is not None else "", remaining),
                       "is_error": block.get("is_error") is True}
            elif kind in ("thinking", "redacted_thinking"):
                self.thinking_omitted += 1
                continue
            elif kind == "image":
                out = {"image": True}
            else:
                out = {"other_block": self.text(str(kind), 100)}
            blocks.append(out)
            remaining -= len(json.dumps(out, ensure_ascii=False).encode())
        return {"role": role, "blocks": blocks}


def _open_regular(path: Any) -> int | None:
    """Open without following into a FIFO/device read that could block. Returns an fd for a regular file only."""
    if not isinstance(path, str) or not path or len(path) > 4096:
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            return None
    except OSError:
        os.close(fd)
        return None
    return fd


def _read_at(fd: int, size: int, offset: int) -> bytes:
    """Read up to `size` bytes at `offset` with at most MAX_READ_CALLS calls. A short read that does not complete is
    reported by the caller as an unread suffix, never silently treated as the end of the transcript."""
    chunks: list[bytes] = []
    got = 0
    for _ in range(MAX_READ_CALLS):
        if got >= size:
            break
        chunk = os.pread(fd, size - got, offset + got)
        if not chunk:
            break
        chunks.append(chunk)
        got += len(chunk)
    return b"".join(chunks)


def _parse_window(data: bytes, start: int) -> tuple[list[_Entry], dict[str, Any]]:
    """Complete lines of the window. A partial first line (window starts mid-file) and a partial last line (no newline
    yet) are never parsed as records; malformed records are counted, not rendered."""
    flags = {"unread_prefix": start > 0, "partial_final_line": False, "malformed_entries": 0}
    pos = 0
    if start > 0:
        first = data.find(b"\n")
        pos = len(data) if first < 0 else first + 1
    end = len(data)
    if data and not data.endswith(b"\n"):
        last = data.rfind(b"\n", pos)
        end = pos if last < 0 else last + 1
        flags["partial_final_line"] = True
    entries = []
    for line in data[pos:end].split(b"\n")[:-1] if end > pos else []:
        offset = start + pos
        pos += len(line) + 1
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            flags["malformed_entries"] += 1
            entries.append(_Entry(offset, line, None))
            continue
        ok = isinstance(obj, dict) and obj.get("type") in ("user", "assistant") and isinstance(obj.get("message"), dict)
        entries.append(_Entry(offset, line, obj if isinstance(obj, dict) else None, ok))
    return entries, flags


def _record_identity(entry: _Entry) -> str:
    """A stable, hashed identity for a transcript record (its uuid, else its bytes and offset). Only the hash is ever
    stored, so nothing raw from the transcript (however odd its uuid field) reaches the sidecar this way."""
    uid = entry.obj.get("uuid") if entry.obj else None
    basis = f"uuid\x00{uid}" if isinstance(uid, str) and uid else \
        f"record\x00{entry.offset}\x00{hashlib.sha256(entry.raw).hexdigest()}"
    return "rec:" + hashlib.sha256(basis.encode()).hexdigest()[:40]


def _is_prompt(entry: _Entry) -> bool:
    """A user record that starts a turn: typed text, not a tool result and not a meta record."""
    if not entry.conversational or entry.obj["type"] != "user" or entry.obj.get("isMeta") is True:
        return False
    content = entry.obj["message"].get("content")
    if isinstance(content, str):
        return True
    return isinstance(content, list) and not any(isinstance(b, dict) and b.get("type") == "tool_result"
                                                 for b in content)


def _prompt_text(entry: _Entry) -> str:
    content = entry.obj["message"].get("content")
    if isinstance(content, str):
        return content.strip()
    return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text").strip()


def prompt_records(path: Any) -> tuple[list[tuple[str, str, str | None]], bool] | None:
    """(records, complete): (record identity, prompt text, promptId) for the user prompt records in the transcript
    tail, oldest first, stopping at the first malformed record; `complete` is true only when the view is the whole
    transcript with nothing unread, short-read, partial or cut, so absence from it means "not written". None when
    the transcript cannot be read."""
    fd = _open_regular(path)
    if fd is None:
        return None
    try:
        size = os.fstat(fd).st_size
        start = max(0, size - WINDOW_BYTES)
        data = _read_at(fd, size - start, start)
        entries, flags = _parse_window(data, start)
    except (OSError, ValueError):
        return None
    finally:
        os.close(fd)
    malformed = next((i for i, e in enumerate(entries) if e.obj is None), None)
    safe = entries if malformed is None else entries[:malformed]
    complete = (start == 0 and len(data) == size and not flags["partial_final_line"] and malformed is None)
    return [(_record_identity(e), _prompt_text(e),
             e.obj.get("promptId") if isinstance(e.obj.get("promptId"), str) else None)
            for e in safe if _is_prompt(e)], complete


def predecessor_record(records: list[tuple[str, str, str | None]], complete: bool, prompt_id: str,
                       text: str) -> str | None:
    """The prompt record that immediately precedes this prompt in the transcript, or None when not provable.

    Located placement: with promptId on the records (current Claude Code), a prompt found in the view is preceded by
    the prompt record just before it in the same contiguous valid segment (none in view: unknown). Absence placement
    ("not written yet, so it follows the last prompt record") is valid only for a complete view; in a bounded,
    short, partial or cut view the prompt may simply be outside it, so the result is unknown. Without promptId
    (older transcripts) any text match is ambiguous (this prompt or an earlier identical one): unknown."""
    if any(pid is not None for _, _, pid in records):
        mine = next((i for i, (_, _, pid) in enumerate(records) if pid == prompt_id), None)
        if mine is not None:
            return records[mine - 1][0] if mine > 0 else None
    elif any(t == text.strip() for _, t, _ in records):
        return None
    if not complete:
        return None
    return records[-1][0] if records else None


def _turn_anchor(kept: list[_Entry]) -> str | None:
    prompts = [e for e in kept if _is_prompt(e)]
    return _record_identity(prompts[-1]) if prompts else None


def _carries_tool_use(obj: dict[str, Any] | None, tool_use_id: str) -> bool:
    content = ((obj or {}).get("message") or {}).get("content")
    return isinstance(content, list) and any(
        isinstance(b, dict) and b.get("type") == "tool_use" and b.get("id") == tool_use_id for b in content)


def _mentions_tool(obj: dict[str, Any] | None, tool_use_id: str) -> bool:
    """Any parsed record, whatever its shape, holding the id as a JSON string value anywhere. The record is re-encoded
    after decoding, so escaped forms (\\u0065...) are normalized; unusual or unsupported shapes are caught too."""
    if obj is None:
        return False
    # accepted ids (_ID) contain no character JSON must escape, so the quoted id is the exact encoded string value
    return f'"{tool_use_id}"' in json.dumps(obj, ensure_ascii=False)


# A JSON \u escape of a character accepted ids may contain (_ID: A-Z a-z 0-9 _ . : @ -), hex in either case.
_ID_CHAR_ESCAPE = re.compile(rb"\\u00(?:2[dDeE]|3[0-9aA]|4[0-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])")
# Longest JSON encoding of a quoted accepted id: two quotes plus every character as a 6-byte escape.
_MAX_ENCODED_ID = 2 + 6 * 200


# A JSON \u escape of one of the characters of `user` (u s e r = 0x75 0x73 0x65 0x72).
_USER_CHAR_ESCAPE = re.compile(rb"\\u00(?:7[235]|65)")


def _cannot_be_user_record(raw: bytes) -> bool:
    """True only when this prefix line provably is not a user record, so it may be skipped unparsed: it is a complete
    object line (`{...}`) and holds the string "user" in no JSON encoding, neither literally nor with any of its
    characters written as a \\u escape. A record with type "user" must contain one of those encodings, whatever else
    it holds. Any other line is parsed, so a malformed line that could be the newer prompt (unbalanced, truncated, or
    carrying an escaped token) is detected and blocks the search instead of being passed over. An escape behind an
    escaped backslash only causes an extra parse, never a skip."""
    body = raw.strip()
    if not (body.startswith(b"{") and body.endswith(b"}")):
        return False
    return b'"user"' not in body and _USER_CHAR_ESCAPE.search(body) is None


def _decode_id_escapes(chunk: bytes) -> bytes:
    return _ID_CHAR_ESCAPE.sub(lambda m: bytes([int(m.group(0)[4:], 16)]), chunk)


def _prefix_holds_id(mm: mmap.mmap, end: int, tool_use_id: str) -> bool:
    """Whether bytes [0, end) hold the quoted id as a JSON string, literally or with some of its characters escaped.

    In JSON each character of an accepted id is written either literally or as \\u00XX for that same ASCII character,
    and its delimiting quotes are literal. So, after replacing every escape of an id character by that character (and
    nothing else), every occurrence becomes the literal quoted id. A plain search finds a fully literal occurrence; an
    occurrence with at least one escape contains an `_ID_CHAR_ESCAPE` match and spans at most
    `_MAX_ENCODED_ID` bytes, so it lies wholly inside the region within that distance of the match. Overlapping regions
    are merged before decoding, so no occurrence or escape is split, and regions are joined by a newline, which no JSON
    string contains raw, so joining cannot create an occurrence. Decoding an apparent escape behind an escaped
    backslash can only add matches: a false positive declines a capture, never admits one."""
    needle = b'"' + tool_use_id.encode() + b'"'
    if mm.find(needle, 0, end) >= 0:
        return True
    regions: list[list[int]] = []
    for match in _ID_CHAR_ESCAPE.finditer(mm, 0, end):
        lo, hi = max(0, match.start() - _MAX_ENCODED_ID), min(end, match.end() + _MAX_ENCODED_ID)
        if regions and lo <= regions[-1][1]:
            regions[-1][1] = max(regions[-1][1], hi)
        else:
            regions.append([lo, hi])
    return bool(regions) and needle in _decode_id_escapes(b"\n".join(mm[lo:hi] for lo, hi in regions))


def _message_id(obj: dict[str, Any] | None) -> str | None:
    value = ((obj or {}).get("message") or {}).get("id")
    return value if isinstance(value, str) and value else None


def _prompt_entry(raw: bytes, offset: int) -> _Entry | None | bool:
    """A parsed prefix line: an _Entry, None for a non-record line, False when malformed."""
    try:
        obj = json.loads(raw)
    except ValueError:
        return False
    if not isinstance(obj, dict):
        return None
    ok = obj.get("type") in ("user", "assistant") and isinstance(obj.get("message"), dict)
    return _Entry(offset, raw, obj, ok)


def _request_value(entry: _Entry, renderer: _Renderer, source: str) -> dict[str, Any]:
    text = _prompt_text(entry)
    total = len(text.encode("utf-8"))
    shown = renderer.text(text, REQUEST_EXCERPT_BYTES) if text else ""
    return {"status": "found", "source": source, "text": shown if text else "[a prompt with no text]",
            "omitted_bytes": max(0, total - len(shown.encode("utf-8"))) if text else 0}


def _latest_request(kept: list[_Entry], fd: int, size: int, prefix_end: int, request_blocked: bool,
                    renderer: _Renderer, deadline: float | None) -> dict[str, Any]:
    """The latest genuine user prompt (typed text: not a tool result, not a meta record) strictly before the decision
    boundary, as a fixed redacted excerpt. Every pre-boundary record is either in `kept` (the window up to the cut) or
    in the unread prefix [0, prefix_end), so the newest prompt in `kept`, else the newest in the prefix, is the latest.
    Anything that prevents proving that (a malformed record, a transcript beyond the bounded search, the capture
    deadline) is `unavailable` with its reason: an older prompt is never substituted for an unfound newer one.
    `request_blocked`: a malformed record could hide a newer pre-boundary prompt (see `project`)."""
    if request_blocked:
        return {"status": "unavailable", "reason": "malformed_record"}
    prompts = [e for e in kept if _is_prompt(e)]
    if prompts:
        return _request_value(prompts[-1], renderer, "window")
    if prefix_end <= 0:
        return {"status": "none_found", "reason": "no user prompt before the decision in the transcript"}
    if size > PREFIX_SEARCH_MAX_BYTES:
        return {"status": "unavailable", "reason": "transcript_unsearchable"}
    with mmap.mmap(fd, 0, access=mmap.ACCESS_READ) as mm:
        end = min(prefix_end, len(mm))
        pos = end
        if pos > 0 and mm[pos - 1:pos] == b"\n":
            pos -= 1
        lines = 0
        while pos > 0:
            lines += 1
            if deadline is not None and lines % 64 == 0 and time.monotonic() > deadline:
                return {"status": "unavailable", "reason": "search_deadline"}
            start = mm.rfind(b"\n", 0, pos) + 1
            raw = mm[start:pos]
            pos = start - 1
            if not raw.strip() or _cannot_be_user_record(raw):
                continue  # provably not a user record (assistant, system, summary ...)
            if deadline is not None and time.monotonic() > deadline:
                return {"status": "unavailable", "reason": "search_deadline"}
            entry = _prompt_entry(raw, start)
            if entry is False:
                return {"status": "unavailable", "reason": "malformed_record"}
            if entry is not None and _is_prompt(entry):
                return _request_value(entry, renderer, "prefix")
    return {"status": "none_found", "reason": "no user prompt before the decision in the transcript"}


def _render(kept: list[_Entry], budget: int, max_turns: int, renderer: _Renderer,
            pinned: dict[str, Any] | None = None) -> tuple[str, int, bool] | None:
    """Most recent complete entries first, within max_turns and the byte budget. Returns (state, omitted, cut). The
    pinned request is part of the state and of its budget; entries fill what remains."""
    def wrap(entries: list[dict[str, Any]]) -> str:
        body: dict[str, Any] = {"view": "claude_code_transcript", "order": "oldest_first"}
        if pinned is not None:
            body["latest_request"] = pinned
        body["entries"] = entries
        return json.dumps(body, ensure_ascii=False)

    overhead = len(wrap([]).encode())
    if budget - overhead < 64:
        return None
    per_entry = max(1024, budget // 4)
    conversational = [e for e in kept if e.conversational]
    chosen: list[dict[str, Any]] = []
    used = overhead
    omitted = 0
    for index, entry in enumerate(reversed(conversational)):
        if len(chosen) >= max_turns:
            omitted = len(conversational) - index
            break
        room = budget - used - 2
        rendered = renderer.entry(entry.obj, min(per_entry, room) - 64)
        size = len(json.dumps(rendered, ensure_ascii=False).encode()) + (2 if chosen else 0)
        if used + size > budget:
            omitted = len(conversational) - index
            break
        chosen.append(rendered)
        used += size
    chosen.reverse()
    state = wrap(chosen)
    while len(state.encode()) > budget and chosen:  # escaping can exceed the estimate: drop oldest
        chosen.pop(0)
        omitted += 1
        state = wrap(chosen)
    return state, omitted, renderer.cut


def project(path: Any, *, mode: str, budget: int, max_turns: int, tool_use_id: str | None = None,
            last_assistant_message: Any = None, deadline: float | None = None) -> Projection | str:
    """The pre-decision view, or a gap reason (str) when no leak-free view can be proven within bounds. The view pins
    the latest pre-boundary user request (`_latest_request`); `deadline` (monotonic) bounds its prefix search."""
    fd = _open_regular(path)
    if fd is None:
        return "transcript_unavailable"
    try:
        size = os.fstat(fd).st_size
        start = max(0, size - WINDOW_BYTES)
        data = _read_at(fd, size - start, start)
        start_extra: dict[str, Any] = {}
        entries, flags = _parse_window(data, start)
        flags["unread_suffix"] = len(data) < size - start
        # A malformed interior record could be (or hide) the decision itself: nothing at or after it is provably
        # pre-decision, so the view keeps only the prefix before the first one.
        malformed = next((i for i, e in enumerate(entries) if e.obj is None), None)
        flags["malformed_cut"] = malformed is not None
        safe = entries if malformed is None else entries[:malformed]
        if mode == "tool":
            assert tool_use_id is not None
            needle = b'"' + tool_use_id.encode() + b'"'
            cut: int | None = None
            found_index = next((i for i, e in enumerate(entries) if _carries_tool_use(e.obj, tool_use_id)), None)
            raw = data.find(needle)
            raw_line = None if raw < 0 else start + data.rfind(b"\n", 0, raw) + 1
            if found_index is None and start > 0:
                # The id is not a tool_use in the tail: prove it is not older than the window (else everything here
                # would come after the decision). The unread prefix and the window's unparsed partial first line are
                # searched for the quoted id, literal or with any of its characters written as \u00XX (see
                # `_prefix_holds_id`).
                if size > PREFIX_SEARCH_MAX_BYTES:
                    return "transcript_unsearchable"
                first_nl = data.find(b"\n")
                prefix_end = start + (len(data) if first_nl < 0 else first_nl + 1)
                with mmap.mmap(fd, 0, access=mmap.ACCESS_READ) as mm:
                    if _prefix_holds_id(mm, min(prefix_end, len(mm)), tool_use_id):
                        return "target_before_window"
            mention = next((e.offset for e in entries if _mentions_tool(e.obj, tool_use_id)), None)
            if found_index is not None:
                cut = entries[found_index].offset
                boundary = "tool_use"
            elif raw_line is not None:
                cut, boundary = raw_line, "raw_occurrence"  # e.g. a tool_result without its tool_use: be conservative
            else:
                boundary = "absent"  # the transcript lags the hook: keep what is there
            for line_start in (raw_line, mention):  # literal or decoded mentions (e.g. an escaped orphan result)
                if line_start is not None:
                    cut = line_start if cut is None else min(cut, line_start)
                    boundary = boundary if boundary != "absent" else "mention"
            kept = [e for e in safe if cut is None or e.offset < cut]
            if found_index is not None:
                sibling = _message_id(entries[found_index].obj)
                if sibling is not None:  # other blocks of the same assistant message are part of the decision
                    kept = [e for e in kept if _message_id(e.obj) != sibling]
            users = [i for i, e in enumerate(kept) if e.conversational and e.obj["type"] == "user"]
            kept = kept[:users[-1] + 1] if users else []
            start_extra = {"tool_use_id_found": found_index is not None, "boundary": boundary}
            occurrence = None
            # A malformed record hides a newer request only if it lies before the proven boundary (or none is proven).
            request_blocked = malformed is not None and (cut is None or entries[malformed].offset < cut)
        else:
            users = [i for i, e in enumerate(safe) if e.conversational and e.obj["type"] == "user"]
            last_user = users[-1] if users else None
            kept = safe[:last_user + 1] if last_user is not None else []
            trailing = entries[last_user + 1:] if last_user is not None else entries
            final = [e for e in trailing if e.conversational and e.obj["type"] == "assistant"]
            # Fallback identity = the cut boundary itself (the last user/tool-result record), which is the same
            # whether or not the final response has been written yet, so a lagging transcript cannot split one Stop.
            marker = safe[last_user] if last_user is not None else None
            occurrence = _record_identity(marker) if marker is not None else None
            if malformed is not None and malformed + 1 < len(entries):
                occurrence = None  # later turns may sit behind the malformed record: their Stop would reuse this one
            final_text = ""
            if final:
                content = final[-1].obj["message"].get("content")
                final_text = content if isinstance(content, str) else " ".join(
                    b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == "text")
            uncertain = (not final or last_user is None or (isinstance(last_assistant_message, str) and
                         last_assistant_message.strip()[:2000] != final_text.strip()[:2000]))
            start_extra = {"boundary": "stop_last_user_entry", "boundary_uncertain": bool(uncertain)}
            request_blocked = malformed is not None  # the malformed record may itself be the latest prompt
        renderer = _Renderer()
        first_nl = data.find(b"\n")
        prefix_end = 0 if start == 0 else start + (len(data) if first_nl < 0 else first_nl + 1)
        pinned = _latest_request(kept, fd, size, prefix_end, request_blocked, renderer, deadline)
        rendered = _render(kept, budget, max_turns, renderer, pinned)
        if rendered is None:
            return "budget_too_small"
        state, omitted, cut_strings = rendered
        completeness = {
            "complete": False, "equal_context": False, "context_asymmetry": ASYMMETRY,
            "truncated": bool(omitted or cut_strings or flags["unread_prefix"] or flags["unread_suffix"]
                              or flags["malformed_cut"]),
            "omitted_turns": omitted, "unread_prefix": flags["unread_prefix"], "unread_suffix": flags["unread_suffix"],
            "redactions": renderer.redactions,
            "malformed_entries": flags["malformed_entries"], "malformed_cut": flags["malformed_cut"],
            "partial_final_line": flags["partial_final_line"],
            "thinking_omitted": renderer.thinking_omitted, "state_bytes": len(state.encode()),
            "request_status": pinned["status"], "request_source": pinned.get("source"),
            "request_reason": pinned.get("reason"),
            "token_bound": "conservative: UTF-8 bytes >= tokens", **start_extra}
        return Projection(state, completeness, occurrence, _turn_anchor(kept))
    except (OSError, ValueError):
        return "transcript_unavailable"
    finally:
        os.close(fd)


# ----- persistence ----------------------------------------------------------------------------------------------------
def _ident(value: Any, limit: int = 512) -> str | None:
    return value if isinstance(value, str) and value.strip() and len(value) <= limit else None


class _Hook:
    def __init__(self, config: Any, payload: dict[str, Any], started: float):
        self.cfg = config.shadow
        self.cc = self.cfg.claude_code
        self.payload = payload
        self.started = started
        self.root = shadow_root(config.state_root)
        self.store = ShadowStore(self.root, create=False)  # objects only; never migrates or creates
        self.conn = sqlite3.connect(f"file:{self.store.path}?mode=rw", uri=True, timeout=BUSY_TIMEOUT_MS / 1000,
                                    isolation_level=None)
        try:
            self._open(payload)
        except BaseException:
            self.conn.close()  # the caller only closes a hook it got back; never leave this one to the collector
            raise

    def _open(self, payload: dict[str, Any]) -> None:
        self.conn.row_factory = lambda c, r: {d[0]: r[i] for i, d in enumerate(c.description)}
        self.conn.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        version = self.conn.execute("PRAGMA user_version").fetchone()["user_version"]
        if int(version) < HOOK_MIN_SCHEMA:  # later migrations add nothing the hook writes; it never migrates
            raise RuntimeError("shadow store not migrated; run `buildctl shadow init`")
        # label provenance columns exist from LABEL_SCHEMA; below it the label is stored unversioned (legacy)
        self.labels_versioned = int(version) >= LABEL_SCHEMA
        self.session = payload["session_id"]
        self.session_key = session_key(self.session)
        self.prompt_id = _ident(payload.get("prompt_id"))
        self.turn = turn_key(self.session, self.prompt_id)
        self.anchor: str | None = None
        cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else ""
        self.repo_family = hashlib.sha256(("cc-cwd\x00" + cwd).encode()).hexdigest()[:16]

    def close(self) -> None:
        self.conn.close()

    def late(self) -> bool:
        return time.monotonic() - self.started > CAPTURE_DEADLINE_SECONDS

    def gap(self, reason: str, source_key: str | None, decision_class: str | None) -> None:
        """One attempt, no retry. Reasons are fixed strings: no payload text is ever written here."""
        try:
            self.conn.execute("INSERT INTO capture_gaps(at, source_key, decision_class, reason) VALUES (?,?,?,?)",
                              (utc_now(), source_key, decision_class, "cc:" + reason))
        except sqlite3.Error:
            pass

    def over_storage(self) -> bool:
        """Last measured size plus a conservative estimate of every capture written since (state bytes plus a fixed
        allowance per row), so the ceiling holds even when no worker re-measures."""
        cached = cached_usage(self.root, with_ts=True)
        usage, measured_ts = cached if cached is not None else (0, 0.0)  # never measured: count every capture
        since = self.conn.execute(
            "SELECT COALESCE(SUM(CAST(json_extract(completeness_json, '$.state_bytes') AS INTEGER)), 0) AS b, "
            "COUNT(*) AS n FROM decisions WHERE captured_ts >= ?", (measured_ts,)).fetchone()
        return usage + int(since["b"]) + ROW_ALLOWANCE_BYTES * int(since["n"]) >= self.cfg.storage_max_bytes

    def adopt_turn(self, projection: Projection) -> None:
        """Without a prompt_id, the turn is the last user prompt record before the cut: a tool call in the turn and
        the Stop that ends it see the same record, so their decisions share one turn key. Unknown if not in view."""
        self.anchor = projection.turn_anchor
        if self.turn is None and projection.turn_anchor is not None:
            self.turn = "cc-turn:o:" + _h("cc-turn-anchor", self.session, projection.turn_anchor)[:32]

    def note_turn(self, conn: sqlite3.Connection) -> int | None:
        if self.turn is None:
            return None
        conn.execute("INSERT OR IGNORE INTO cc_turns(session_key, turn_key, first_seen_ts) VALUES (?,?,?)",
                     (self.session_key, self.turn, time.time()))
        if self.anchor is not None:  # the prompt record that started this turn, as seen by a capture in it
            conn.execute("UPDATE cc_turns SET anchor=? WHERE session_key=? AND turn_key=? AND anchor IS NULL",
                         (self.anchor, self.session_key, self.turn))
        return conn.execute("SELECT id FROM cc_turns WHERE session_key=? AND turn_key=?",
                            (self.session_key, self.turn)).fetchone()["id"]

    def fact(self, conn: sqlite3.Connection, did: str, kind: str, source_key: str, scope: str,
             value: dict[str, Any]) -> None:
        text, _ = redact(json.dumps(value, sort_keys=True, default=str))
        conn.execute("INSERT OR IGNORE INTO outcomes(decision_id, fact_kind, source_key, scope, value_json, "
                     "observed_at) VALUES (?,?,?,?,?,?)", (did, kind, source_key, scope, text, utc_now()))

    def tx(self, write: Any) -> None:
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            write(self.conn)
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        self.conn.execute("COMMIT")

    def ineligible(self, projection: Projection, source: str | None, wanted: str) -> bool:
        """Record an attributable capture gap, and capture nothing, for a view that could never be shown or scored
        (eligibility.py): empty, or without the user's latest request. Reasons are fixed strings."""
        gap = cc_view_gap(projection.state)
        if gap is None:
            return False
        reason = gap[0]
        if reason == REQUEST_UNAVAILABLE:
            status = projection.completeness.get("request_status")
            detail = status if status == "none_found" else projection.completeness.get("request_reason")
            reason += f":{detail}" if detail in ("none_found", "transcript_unsearchable", "malformed_record",
                                                 "search_deadline") else ""
        self.gap(reason, source, wanted)
        return True

    def persist(self, conn: sqlite3.Connection, source_key: str, labels: dict[str, str], projection: Projection,
                detail: str, evidence: dict[str, Any] | None = None) -> list[str]:
        state_hash = self.store.put(projection.state.encode("utf-8"))
        # the observed action's evidence is its own object, never part of the state or manifest a provider is shown
        evidence_hash = self.store.put_json(evidence) if evidence is not None and self.labels_versioned else None
        manifest_hash = self.store.put_json({"view_object": state_hash, "projection": PROJECTION,
                                             "completeness": projection.completeness})
        now, ts = utc_now(), time.time()
        envelope = {"source": "claude_code_hook", "event": self.payload["hook_event_name"],
                    "session_key": self.session_key, "turn_key": self.turn, "projection": PROJECTION,
                    "max_state_tokens": self.cc.max_state_tokens, "max_turns": self.cc.max_turns,
                    "sampling": {"rule": "int(sha256(tool_use_id), 16) % sample_every == 0",
                                 "sample_every": self.cc.sample_every, "stop": "every Stop"},
                    "providers": [p.identity() for p in self.cfg.live_providers]}
        ids = []
        for name, label in labels.items():
            node = NODES[name]
            did = decision_id(source_key, name)
            values = (did, source_key, name, node.version, COHORT, self.session_key, self.turn, "claude_code",
                      self.payload["hook_event_name"], self.repo_family, PROJECTION, state_hash, manifest_hash,
                      json.dumps(node.action_ids), json.dumps(projection.completeness, sort_keys=True),
                      json.dumps(envelope, sort_keys=True, default=str), now, ts, "ok", label, "claude_code",
                      detail[:200], now)
            columns = ("decision_id, source_key, decision_class, node_version, cohort, synthetic, task_id, call_id, "
                       "role, purpose, repo_family, template_fingerprint, state_hash, manifest_hash, actions_json, "
                       "complete, completeness_json, envelope_json, captured_at, captured_ts, production_status, "
                       "production_choice, production_model, production_detail, production_observed_at")
            marks = "?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?"
            if self.labels_versioned:
                columns += ", label_version, label_evidence_hash"
                marks += ",?,?"
                values += (labels_mod.LABEL_VERSIONS[name], evidence_hash if name == TOOL_NODE else None)
            conn.execute(f"INSERT OR IGNORE INTO decisions({columns}) VALUES ({marks})", values)
            for provider in self.cfg.live_providers:  # offline-only providers are never queued by the hook
                pending = conn.execute("SELECT COUNT(*) AS n FROM invocations WHERE provider=? AND status IN "
                                       "('pending','leased')", (provider.name,)).fetchone()["n"]
                full = pending >= self.cfg.queue_max_pending
                conn.execute(
                    "INSERT OR IGNORE INTO invocations(decision_id, provider, model, model_revision, identity_json, "
                    "status, enqueued_at, enqueued_ts, error) VALUES (?,?,?,?,?,?,?,?,?)",
                    (did, provider.name, provider.model, provider.revision,
                     json.dumps(provider.identity(), sort_keys=True), "dropped" if full else "pending", now, ts,
                     "queue_full" if full else None))
            ids.append(did)
        return ids

    # ----- events -----------------------------------------------------------------------------------------------------
    def pre_tool_use(self) -> None:
        tid = _ident(self.payload.get("tool_use_id"), 200)
        if tid is None or not _ID.match(tid):
            return
        wanted = [n for n in (TOOL_NODE, TURN_NODE) if n in self.cfg.nodes]
        if not wanted or not sampled(tid, self.cc.sample_every):
            if self.turn is not None:
                self.tx(self.note_turn)
            return
        source = tool_source(self.session, tid)
        have = {r["decision_class"] for r in self.conn.execute(
            "SELECT decision_class FROM decisions WHERE source_key=?", (source,)).fetchall()}
        if set(wanted) <= have:
            return  # a redelivery: the first capture stands
        if self.over_storage():
            self.gap("storage_cap", source, ",".join(wanted))
            return
        projection = project(self.payload.get("transcript_path"), mode="tool", tool_use_id=tid,
                             budget=self.cc.max_state_tokens, max_turns=self.cc.max_turns,
                             deadline=self.started + CAPTURE_DEADLINE_SECONDS)
        if isinstance(projection, str):
            self.gap(projection, source, ",".join(wanted))
            return
        if self.late():
            self.gap("deadline", source, ",".join(wanted))
            return
        self.adopt_turn(projection)
        if self.ineligible(projection, source, ",".join(wanted)):
            self.tx(self.note_turn)  # the turn is still known (prompt attribution); no decision is captured
            return
        category = tool_category(self.payload.get("tool_name"), self.payload.get("tool_input"))
        labels = {TOOL_NODE: category, TURN_NODE: "continue"}
        labels = {k: v for k, v in labels.items() if k in wanted}
        # Only the normalized category is persisted as the label: a raw tool name (any MCP name, even a secret) never
        # is. A Bash command is kept, bounded and redacted, as relabel evidence outside every model-visible state.
        evidence = labels_mod.observation(self.payload.get("tool_name"), self.payload.get("tool_input"))

        def write(conn: sqlite3.Connection) -> None:
            self.note_turn(conn)
            self.persist(conn, source, labels, projection, f"category:{category}", evidence)
        self.tx(write)

    def stop(self) -> None:
        if TURN_NODE not in self.cfg.nodes:
            return
        source = stop_source(self.session, self.prompt_id, None)
        if source is not None and self.conn.execute(
                "SELECT 1 FROM decisions WHERE source_key=? AND decision_class=?", (source, TURN_NODE)).fetchone():
            return
        if self.over_storage():
            self.gap("storage_cap", source, TURN_NODE)
            return
        projection = project(self.payload.get("transcript_path"), mode="stop", budget=self.cc.max_state_tokens,
                             max_turns=self.cc.max_turns,
                             last_assistant_message=self.payload.get("last_assistant_message"),
                             deadline=self.started + CAPTURE_DEADLINE_SECONDS)
        if isinstance(projection, str):
            self.gap(projection, source, TURN_NODE)
            return
        if source is None:
            source = stop_source(self.session, None, projection.occurrence)
            if source is None:
                self.gap("stop_identity_unavailable", None, TURN_NODE)
                return
        if self.late():
            self.gap("deadline", source, TURN_NODE)
            return
        self.adopt_turn(projection)
        active = self.payload.get("stop_hook_active")
        # An ineligible view (eligibility.py) is a gap for this Stop's own decision only: the turn-end observation is
        # still attached to the turn's earlier decisions, which do not depend on this view.
        eligible = not self.ineligible(projection, source, TURN_NODE)

        def write(conn: sqlite3.Connection) -> None:
            self.note_turn(conn)
            ids = self.persist(conn, source, {TURN_NODE: "stop"}, projection, "stop") if eligible else []
            targets = set(ids)
            if self.turn is not None:
                targets |= {r["decision_id"] for r in conn.execute(
                    "SELECT decision_id FROM decisions WHERE task_id=? AND call_id=?",
                    (self.session_key, self.turn)).fetchall()}
            value = {"observed": "turn_end_attempt", "stop_hook_active": active if isinstance(active, bool) else None,
                     "note": "a Stop hook fired for this turn; another hook may still force continuation. Not "
                             "session or task success."}
            for did in sorted(targets):
                self.fact(conn, did, "cc_turn_stop", source, f"turn:{self.turn}" if self.turn else "occurrence",
                          value)
        self.tx(write)

    def post_tool_use(self) -> None:
        tid = _ident(self.payload.get("tool_use_id"), 200)
        if tid is None or not _ID.match(tid):
            return
        source = tool_source(self.session, tid)
        rows = self.conn.execute("SELECT decision_id FROM decisions WHERE source_key=?", (source,)).fetchall()
        if not rows and self.turn is None:
            return
        value = tool_result_value(self.payload)

        def write(conn: sqlite3.Connection) -> None:
            self.note_turn(conn)
            for row in rows:
                self.fact(conn, row["decision_id"], "cc_tool_result", source, f"tool:{source}", value)
        self.tx(write)

    def user_prompt_submit(self) -> None:
        """Attach the new prompt to the turn the transcript proves came just before it. Arrival order of hook events
        proves nothing (a prompt event can arrive after later turns were captured), so the predecessor comes from the
        transcript (`predecessor_record`) and is matched to the single captured turn anchored on that record.
        Anything ambiguous stays unknown."""
        if self.turn is None:
            return  # without a prompt id the new turn cannot be identified: the observation stays unknown
        prompt = self.payload.get("prompt") if isinstance(self.payload.get("prompt"), str) else ""
        source = "cc-prompt:" + _h("cc-prompt", self.session, self.prompt_id or "")[:40]
        value = prompt_value(prompt)
        records = prompt_records(self.payload.get("transcript_path"))
        predecessor = None if records is None else predecessor_record(records[0], records[1], self.prompt_id or "",
                                                                      prompt)

        def write(conn: sqlite3.Connection) -> None:
            self.note_turn(conn)
            if predecessor is None:
                return
            turns = conn.execute("SELECT turn_key FROM cc_turns WHERE session_key=? AND anchor=? AND turn_key != ?",
                                 (self.session_key, predecessor, self.turn)).fetchall()
            if len(turns) != 1:
                return  # no captured turn, or several, anchored on that record: unknown
            previous = turns[0]["turn_key"]
            for row in conn.execute("SELECT decision_id FROM decisions WHERE task_id=? AND call_id=?",
                                    (self.session_key, previous)).fetchall():
                self.fact(conn, row["decision_id"], "cc_user_prompt", source, f"turn:{previous}", value)
        self.tx(write)


def _int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


_PYTEST_COUNTS = re.compile(r"\b(\d+) (passed|failed|errors?|skipped|xfailed|xpassed)\b")
# pytest's final summary: "== 2 failed, 5 passed in 0.31s ==" or, with -q, "2 failed, 5 passed in 0.31s"
_PYTEST_SUMMARY = re.compile(r"^=*\s*\d+ (passed|failed|errors?|skipped|xfailed|xpassed|warnings?|deselected)\b"
                             r"[^\n]* in \d+(\.\d+)?s\b[^\n]*$")


def _excerpt(text: str) -> str:
    """Redact the whole considered field before cutting, so a secret is never half-kept at the cut."""
    return _cut_bytes(redact(text[:MAX_TEXT_BYTES])[0], FACT_EXCERPT_BYTES)[0]


def tool_result_value(payload: dict[str, Any]) -> dict[str, Any]:
    """Observed execution facts. Absent fields are unknown (null); failure words in output prove nothing."""
    response = payload.get("tool_response")
    resp = response if isinstance(response, dict) else {}
    exit_code = next((_int(resp.get(k)) for k in ("exit_code", "exitCode", "returncode") if _int(resp.get(k))
                      is not None), None)
    flagged = resp.get("is_error") is True or resp.get("isError") is True
    explicit_error = True if flagged or (exit_code is not None and exit_code != 0) else (
        False if exit_code == 0 else None)
    interrupted = resp.get("interrupted") if isinstance(resp.get("interrupted"), bool) else None
    size = len(json.dumps(response, default=str).encode()) if response is not None else 0
    value: dict[str, Any] = {
        "observed": "post_tool_use", "status": {True: "error", False: "success"}.get(explicit_error, "unknown"),
        "exit_code": exit_code, "explicit_error": explicit_error, "interrupted": interrupted,
        "response_bytes": size, "duration_ms": _int(payload.get("duration_ms")),
        "note": "PostToolUse observes completed tool calls only; a missing fact is censored, not success"}
    error = resp.get("error")
    if isinstance(error, str):
        value["error_excerpt"] = _excerpt(error)
    tool_input = payload.get("tool_input")
    # the outcome observation keeps its pre-v3 test recognition (independent of the decision label policy)
    if payload.get("tool_name") == "Bash" and is_test_command(tool_input.get("command") if isinstance(
            tool_input, dict) else None):
        stdout = resp.get("stdout") if isinstance(resp.get("stdout"), str) else ""
        counts: dict[str, int] = {}
        lines = [line.strip() for line in stdout[-4096:].splitlines() if line.strip()]
        summary = lines[-1] if lines and _PYTEST_SUMMARY.match(lines[-1]) else ""  # echoed words elsewhere: ignored
        for number, word in _PYTEST_COUNTS.findall(summary):
            counts[word.rstrip("s") if word.startswith("error") else word] = int(number)
        if exit_code is not None:
            result = "passed" if exit_code == 0 else "failed"
        elif counts.get("failed") or counts.get("error"):
            result = "failed"
        elif counts.get("passed"):
            result = "passed"
        else:
            result = "unknown"
        value["test_observation"] = {"test_command": True, "exit_code": exit_code, "summary_counts": counts or None,
                                     "result": result,
                                     "basis": "exit code" if exit_code is not None else
                                     "summary line in output" if counts else "none"}
    return value


def prompt_value(prompt: str) -> dict[str, Any]:
    head = prompt[:MAX_TEXT_BYTES]
    signals = [name for name, pattern in _CORRECTION_SIGNALS if pattern.search(head[:2000])]
    return {"observed": "next_user_prompt", "prompt_bytes": len(prompt.encode("utf-8", errors="replace")),
            "excerpt": _excerpt(head),
            "correction_signals": signals,
            "signals_note": "heuristic keyword signals only; never a label of decision correctness"}


# ----- entry point ----------------------------------------------------------------------------------------------------
def run_hook(config_path: str | None, stdin: BinaryIO) -> None:
    """Handle one hook event. Never raises, never prints."""
    started = time.monotonic()
    try:
        raw = stdin.read(MAX_STDIN_BYTES + 1)
    except Exception:  # noqa: BLE001
        return
    try:
        _handle(config_path, raw, started)
    except Exception:  # noqa: BLE001 - fail open: an observer must never disturb the session
        return


def _handle(config_path: str | None, raw: bytes | str, started: float) -> None:
    if not raw or len(raw) > MAX_STDIN_BYTES:
        return
    payload = json.loads(raw)
    if not isinstance(payload, dict) or payload.get("hook_event_name") not in EVENTS:
        return
    if _ident(payload.get("session_id")) is None:
        return
    from ..config import load_config

    config = load_config(config_path)
    cfg = config.shadow
    if cfg is None or not cfg.enabled or not cfg.claude_code.enabled:
        return
    db = shadow_root(config.state_root) / "shadow.sqlite"
    if not db.is_file() or not (db.parent / "objects").is_dir():
        return  # never create or migrate: `buildctl shadow init` provisions the store
    hook = _Hook(config, payload, started)
    try:
        {"PreToolUse": hook.pre_tool_use, "PostToolUse": hook.post_tool_use,
         "UserPromptSubmit": hook.user_prompt_submit, "Stop": hook.stop}[payload["hook_event_name"]]()
    finally:
        hook.close()
