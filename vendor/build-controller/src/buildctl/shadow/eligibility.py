"""Whether a Claude Code view can be shown to a provider at all (shadow v3). One rule, applied at capture (the hook),
brief rendering, live dispatch (including a retry that reuses a frozen request snapshot), offline dispatch and report
assembly (including results completed before v3):

  empty_cc_view        no usable visible transcript entry: nothing to judge from
  request_unavailable  the latest user request before the decision is not in the view (none found, or not provable
                       within bounds); deciding whether a turn is done without the task it serves is not scored
  malformed_cc_view    the frozen state of a Claude Code decision is not JSON, not an object, not a
                       claude_code_transcript view, or has no list of entries: nothing provable can be shown

All three are input gaps: the provider is never called, and the row is never in an eligible, answered or scored
denominator. A historical result that was produced from such a view keeps its stored response for audit and is
reported as an exclusion with its reason. Expired or unreadable source material is `source_expired`: unknown, never
assumed valid.
"""

from __future__ import annotations

import json
from typing import Any

from ..util import BuildctlError

EMPTY_VIEW = "empty_cc_view"
REQUEST_UNAVAILABLE = "request_unavailable"
SOURCE_EXPIRED = "source_expired"
MALFORMED_VIEW = "malformed_cc_view"
VIEW_GAPS = frozenset({EMPTY_VIEW, REQUEST_UNAVAILABLE, MALFORMED_VIEW})


def _shape_problem(entries: list[Any]) -> str | None:
    """Why these stored entries are not the shape the hook writes (each an object whose `blocks`, when present, is a
    list of objects), else None. Every entry is checked, so the eligibility rules below only ever see that shape."""
    for i, entry in enumerate(entries):
        if not isinstance(entry, dict):
            return f"entry {i} is not an object"
        blocks = entry.get("blocks")
        if blocks is None:
            continue  # no blocks: an entry with nothing visible (never usable), as before
        if not isinstance(blocks, list):
            return f"entry {i} blocks is not a list"
        if any(not isinstance(b, dict) for b in blocks):
            return f"entry {i} has a block that is not an object"
    return None


def _usable(entry: Any) -> bool:
    if not isinstance(entry, dict) or entry.get("role") not in ("user", "assistant"):
        return False
    blocks = [b for b in entry.get("blocks") or [] if isinstance(b, dict)]
    return any(any(v not in (None, "", False) for k, v in b.items() if k != "is_error") for b in blocks)


def _has_user_text(entries: list[Any]) -> bool:
    return any(isinstance(e, dict) and e.get("role") == "user" and any(
        isinstance(b, dict) and isinstance(b.get("text"), str) and b["text"].strip() for b in e.get("blocks") or [])
        for e in entries)


def cc_view_gap(raw_state: str) -> tuple[str, str] | None:
    """(reason, detail) when this Claude Code view must not be shown or scored, else None. Only called for Claude
    Code decisions, so a state that is not a valid Claude Code view is itself an attributable gap (malformed_cc_view),
    never None: report assembly and frozen-snapshot retries never reach the brief renderer, and None means eligible."""
    try:
        view = json.loads(raw_state)
    except (ValueError, TypeError) as exc:
        return MALFORMED_VIEW, f"the frozen view is not JSON ({type(exc).__name__})"
    if not isinstance(view, dict):
        return MALFORMED_VIEW, "the frozen view is not an object"
    if view.get("view") != "claude_code_transcript":
        return MALFORMED_VIEW, "not a claude_code_transcript view"
    if not isinstance(view.get("entries"), list):
        return MALFORMED_VIEW, "the view has no list of entries"
    shape = _shape_problem(view["entries"])
    if shape is not None:  # checked before any traversal or short-circuit: a usable entry never hides a later bad one
        return MALFORMED_VIEW, shape
    if not any(_usable(e) for e in view["entries"]):
        return EMPTY_VIEW, "no visible transcript entries (empty view)"
    pinned = view.get("latest_request")
    if pinned is None:  # a v1 view: only a request already among its stored entries can be shown
        if _has_user_text(view["entries"]):
            return None
        return REQUEST_UNAVAILABLE, ("no user request in the stored entries of this legacy (v1) view; "
                                     "`buildctl shadow recover-requests` can prove it from the session transcript")
    if not isinstance(pinned, dict) or pinned.get("status") != "found":
        status = pinned.get("status") if isinstance(pinned, dict) else "malformed"
        reason = pinned.get("reason") if isinstance(pinned, dict) else ""
        detail = "no user request found before the decision" if status == "none_found" else \
            f"the user request could not be proven ({reason or status})"
        return REQUEST_UNAVAILABLE, detail
    return None


def decision_gap(store: Any, decision: dict[str, Any], cache: dict[str, Any] | None = None) -> tuple[str, str] | None:
    """The input gap of a stored Claude Code decision (from its frozen raw state), or None. Controller classes have
    no view gap here (their brief renderer decides)."""
    from .protocol import CLAUDE_CODE_NODES

    if decision.get("decision_class") not in CLAUDE_CODE_NODES:
        return None
    key = decision.get("state_hash")
    if cache is not None and key in cache:
        return cache[key]
    try:
        raw = store.get(key).decode()
    except (OSError, BuildctlError, UnicodeDecodeError, AttributeError, TypeError):
        out: tuple[str, str] | None = (SOURCE_EXPIRED, "frozen state unavailable")
    else:
        out = cc_view_gap(raw)
    if cache is not None:
        cache[key] = out
    return out
