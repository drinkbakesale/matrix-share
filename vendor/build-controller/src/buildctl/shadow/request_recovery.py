"""Recover the latest user request of legacy Claude Code captures (shadow v3.1, 2026-10-26).

A cc-transcript-v1 view froze only a transcript tail: when the turn's prompt was older than the tail, the brief could
not show what the user asked, and the decision was an input gap (`request_unavailable`) although production had the
whole conversation. The capture recorded hashed keys only: `session_key = h(session_id)` and, for a turn with a
prompt id, `turn_key = h(session_id, promptId)`. That is enough to prove the request exactly:

1. the transcript is the `<session_id>.jsonl` under the projects root whose session key matches;
2. the pre-decision records are those before the first conversational record timestamped after the capture
   (the transcript is append-only);
3. the latest genuine prompt among them (`claude_code._is_prompt`, not a sidechain record) must carry the turn's own
   promptId, or nothing is recovered.

Anything that prevents that proof (no transcript, an anchor-keyed turn without a prompt id, a malformed or untimed
record before the boundary, a different promptId) is recorded as `refused` with its reason: an older prompt is never
substituted. A recovered request becomes a NEW state object (the v1 view plus `latest_request`, in the v2 shape, and
`recovered_request` naming the method and the original state); the decision row and its frozen state never change.
Bake-off runs created afterwards render the recovered state (bakeoff.select_sources) and record its hash per unit.
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from ..util import BuildctlError, utc_now
from .claude_code import _Entry, _is_prompt, _Renderer, session_key, turn_key
from .store import ShadowStore

METHOD = "cc-request-recovery-v1"
RECOVERED_REQUEST_BYTES = 2000  # fixed excerpt (head) of the recovered request; the brief shows its own excerpt of it
CC_CLASSES = ("cc_tool_category", "cc_continue_vs_stop")


def _ts(obj: dict[str, Any]) -> float | None:
    value = obj.get("timestamp")
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _images(entry: _Entry) -> int:
    content = entry.obj["message"].get("content")
    if not isinstance(content, list):
        return 0
    return sum(1 for b in content if isinstance(b, dict) and b.get("type") == "image")


def transcript_index(projects_root: Path) -> dict[str, Path]:
    """session key -> transcript path, for every `<session_id>.jsonl` one level under the projects root."""
    if not projects_root.is_dir():
        raise BuildctlError(f"no Claude Code projects directory at {projects_root}")
    return {session_key(p.stem): p for p in sorted(projects_root.glob("*/*.jsonl"))}


def _read(path: Path) -> list[_Entry | None]:
    """Every non-blank line as an _Entry (conversational when a user/assistant record), None when malformed."""
    out: list[_Entry | None] = []
    offset = 0
    with path.open("rb") as fh:
        for raw in fh:
            line = raw.rstrip(b"\n")
            if line.strip():
                try:
                    obj = json.loads(line)
                except ValueError:
                    out.append(None)
                else:
                    if isinstance(obj, dict):
                        ok = obj.get("type") in ("user", "assistant") and isinstance(obj.get("message"), dict)
                        out.append(_Entry(offset, line, obj, ok))
            offset += len(raw)
    return out


def prove_request(records: list[_Entry | None], session_id: str, turn: str, captured_ts: float,
                  renderer: _Renderer) -> tuple[dict[str, Any] | None, str]:
    """(pinned request, "") when the latest pre-capture prompt is provably the turn's own prompt, else (None, reason)."""
    latest: _Entry | None = None
    for entry in records:
        if entry is None:
            return None, "malformed_record"
        if not entry.conversational:
            continue
        ts = _ts(entry.obj)
        if ts is None:
            return None, "untimed_record"
        if ts > captured_ts:
            break
        if entry.obj.get("isSidechain") is True:
            continue
        if _is_prompt(entry):
            latest = entry
    if latest is None:
        return None, "no_prompt_before_capture"
    prompt_id = latest.obj.get("promptId")
    if not isinstance(prompt_id, str) or turn_key(session_id, prompt_id) != turn:
        return None, "prompt_mismatch"
    content = latest.obj["message"].get("content")
    if isinstance(content, str):
        text = content.strip()
    else:
        text = "\n".join(b.get("text", "") for b in content
                         if isinstance(b, dict) and b.get("type") == "text").strip()
    total = len(text.encode("utf-8"))
    shown = renderer.text(text, RECOVERED_REQUEST_BYTES) if text else ""
    return {"status": "found", "source": "transcript_recovery",
            "text": shown if text else "[a prompt with no text]",
            "omitted_bytes": max(0, total - len(shown.encode("utf-8"))) if text else 0,
            "images": _images(latest)}, ""


def recover(store: ShadowStore, projects_root: Path, *, dry_run: bool = False) -> dict[str, Any]:
    """Attempt every legacy Claude Code capture that has no recovery row yet. Idempotent; prints counts."""
    index = transcript_index(projects_root)
    done = {r["decision_id"] for r in store.query("SELECT decision_id FROM cc_request_recoveries")}
    rows = store.query("SELECT decision_id, state_hash, envelope_json, captured_ts FROM decisions WHERE synthetic=0 "
                       "AND decision_class IN (?, ?) ORDER BY captured_ts, decision_id", CC_CLASSES)
    counts: dict[str, int] = {}
    cache: dict[Path, list[_Entry | None]] = {}
    renderer = _Renderer()
    writes: list[tuple[str, str, str | None, str, str | None]] = []
    for row in rows:
        if row["decision_id"] in done:
            counts["already_attempted"] = counts.get("already_attempted", 0) + 1
            continue
        try:
            view = json.loads(store.get(row["state_hash"]).decode())
        except (OSError, BuildctlError, UnicodeDecodeError, ValueError):
            counts["state_unreadable"] = counts.get("state_unreadable", 0) + 1
            continue
        if not isinstance(view, dict) or "latest_request" in view:
            counts["not_legacy"] = counts.get("not_legacy", 0) + 1
            continue  # a v2 view pins its own request at capture; nothing to recover (no row written)
        envelope = json.loads(row["envelope_json"])
        sk, tk = envelope.get("session_key"), envelope.get("turn_key")
        pinned, reason = None, ""
        path = index.get(sk) if isinstance(sk, str) else None
        if path is None:
            reason = "no_transcript"
        elif not isinstance(tk, str) or tk.startswith("cc-turn:o:"):
            reason = "no_prompt_id"  # an anchor-keyed turn: the hook saw no prompt id, so nothing proves the prompt
        else:
            if path not in cache:
                cache[path] = _read(path)
            pinned, reason = prove_request(cache[path], path.stem, tk, float(row["captured_ts"]), renderer)
        if pinned is None:
            writes.append((row["decision_id"], row["state_hash"], None, "refused", reason))
            counts[f"refused:{reason}"] = counts.get(f"refused:{reason}", 0) + 1
            continue
        state = {**view, "latest_request": pinned,
                 "recovered_request": {"method": METHOD, "from_state": row["state_hash"]}}
        digest = None if dry_run else store.put(json.dumps(state, ensure_ascii=False).encode())
        writes.append((row["decision_id"], row["state_hash"], digest, "recovered", None))
        counts["recovered"] = counts.get("recovered", 0) + 1
    if not dry_run and writes:
        now = utc_now()
        with store.tx() as conn:
            conn.executemany("INSERT OR IGNORE INTO cc_request_recoveries(decision_id, original_state_hash, "
                             "state_hash, method, status, reason, created_at) VALUES (?,?,?,?,?,?,?)",
                             [(*w[:3], METHOD, w[3], w[4], now) for w in writes])
    return {"method": METHOD, "dry_run": dry_run, "transcripts": len(index), "counts": dict(sorted(counts.items())),
            "redactions": renderer.redactions}
