"""What earlier repairs already tried on a finding that is still open, for the builder and the reviewer.

A finding a review raises again keeps its id, and upsert_findings overwrites its body with the new wording. Nothing
else carried the earlier rounds forward, so the builder saw one instruction with no sign it had already failed, and
the reviewer saw the builder's latest report with no sign the same defect had survived earlier repairs
(t-20261130-0cba19cc: A1-1 raised by all five Astra reviews; each builder round reported it addressed). The result was
the same repair, sent again and again.

The history is rebuilt from what is already on disk: each valid review's result (what it asked) and the builder report
stored with each reviewed candidate (what the builder said it did). It is prompt context only; nothing is validated
against it, so a replayed call that sees one more recorded review is still correct (L-003)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

MAX_FINDINGS, MAX_ATTEMPTS, ASK_CHARS, DID_CHARS = 8, 3, 320, 420
MAX_CHARS = 12000  # well under the reviewer's carry-over allowance; the full asks are in the stored review results


def _clip(text: Any, n: int) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1] + "…"


def _read(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(data, dict) and isinstance(data.get("parsed"), dict):
        data = data["parsed"]
    return data if isinstance(data, dict) else None


def _ask(finding: dict[str, Any]) -> str:
    return _clip(finding.get("corrective_action") or finding.get("summary") or finding.get("description"), ASK_CHARS)


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _builder_report(ctrl: Any, task_id: str, commit: str) -> dict[str, Any] | None:
    reports = sorted(ctrl.paths(task_id).candidate(commit).glob("builder_report-*.json"), key=_mtime)
    return _read(reports[-1]) if reports else None


def _what_builder_did(report: dict[str, Any] | None, finding_id: str, quiet: bool = False) -> str:
    """The sentences of the builder's summary that name this finding, or a note that it did not name it (an empty
    string when quiet)."""
    if not report:
        return "" if quiet else "no builder report stored for this candidate"
    summary = str(report.get("summary") or "")
    pieces = [p.strip() for p in re.split(r"(?<=[.;])\s+|\n+", summary) if p.strip()]
    pattern = re.compile(rf"\b{re.escape(finding_id)}\b")
    named = [p for p in pieces if pattern.search(p)]
    if named:
        return _clip(" ".join(named), DID_CHARS)
    if quiet:
        return ""
    return "the builder's report did not say what it changed for this finding (summary: " \
        + _clip(summary, DID_CHARS // 2) + ")"


def _candidate_order(ctrl: Any, task_id: str) -> list[str]:
    """Every candidate commit of the task in the order it was made (a builder round or a changed candidate)."""
    order: list[str] = []
    for row in ctrl.store.query("SELECT type, payload_json FROM events WHERE task_id=? AND type IN "
                                "('candidate_created', 'candidate_changed') ORDER BY rowid", (task_id,)):
        try:
            payload = json.loads(row["payload_json"])
        except (TypeError, ValueError):
            continue
        commit = payload.get("commit") if row["type"] == "candidate_created" else payload.get("new")
        if isinstance(commit, str) and commit and commit not in order:
            order.append(commit)
    return order


def _attempt(ctrl: Any, task_id: str, order: list[str], before: str, after: str, finding_id: str) -> str:
    """What the builder said about this finding in every candidate made after `before` up to and including `after`:
    a verification repair between two reviews makes a later candidate whose report is about the failing check, while
    the report that tried the finding belongs to the candidate before it."""
    if before in order and after in order and order.index(before) < order.index(after):
        span = order[order.index(before) + 1:order.index(after) + 1]
    else:
        span = [after]
    said = [s for s in (_what_builder_did(_builder_report(ctrl, task_id, c), finding_id, quiet=True) for c in span)
            if s]
    if said:
        return _clip(" | ".join(said), DID_CHARS)
    return _what_builder_did(_builder_report(ctrl, task_id, after), finding_id)


def history(ctrl: Any, task_id: str) -> dict[str, list[dict[str, str]]]:
    """For each open finding raised on two or more candidates: one entry per candidate it was raised on, oldest first,
    with what the review asked and (from the second on) what the builder said it did between the two. Several reviews
    of one candidate (routine then Astra, an oracle approval then a review, a re-review) are one entry. Oracle approvals
    count: a builder looping on a rejected oracle is the case this was written for (t-20261130-0cba19cc). A review that resolved the finding starts its history over: a later re-raise is a regression, not a failed
    repair. A finding raised on one candidate only has no failed repair yet and is left out."""
    open_ids = {r["finding_id"] for r in ctrl.store.query(
        "SELECT finding_id FROM findings WHERE task_id=? AND status='open'", (task_id,))}
    if not open_ids:
        return {}
    raised: dict[str, list[dict[str, str]]] = {}
    for row in ctrl.store.query("SELECT candidate_commit, result_path FROM reviews WHERE task_id=? AND valid=1 "
                                "ORDER BY created_at, rowid", (task_id,)):
        result = _read(Path(row["result_path"])) if row["result_path"] else None
        if not result or not row["candidate_commit"]:
            continue
        for fid in result.get("resolved_finding_ids") or []:
            raised.pop(fid, None)
        for finding in result.get("findings") or []:
            fid = finding.get("id")
            if fid not in open_ids or finding.get("origin") == "follow_up":
                continue
            rows = raised.setdefault(fid, [])
            entry = {"candidate": row["candidate_commit"], "ask": _ask(finding)}
            if rows and rows[-1]["candidate"] == entry["candidate"]:
                rows[-1] = entry  # the latest review of a candidate states what is still wrong with it
            else:
                rows.append(entry)
    repeated = {fid: rows for fid, rows in raised.items() if len(rows) >= 2}
    order = _candidate_order(ctrl, task_id) if repeated else []
    for fid, rows in repeated.items():
        for previous, entry in zip(rows, rows[1:]):
            entry["did"] = _attempt(ctrl, task_id, order, previous["candidate"], entry["candidate"], fid)
    return repeated


def _lines(found: dict[str, list[dict[str, str]]]) -> list[str]:
    lines = []
    # most-failed first, so the cap drops the findings with the shortest history
    ranked = sorted(found, key=lambda f: (-len(found[f]), f))
    for fid in ranked[:MAX_FINDINGS]:
        rows = found[fid]
        failed = len(rows) - 1
        lines.append(f"- {fid}: raised by {len(rows)} reviews; {failed} repair attempt(s) did not close it.")
        lines.append(f"  first asked (on {rows[0]['candidate'][:10]}): {rows[0]['ask']}")
        shown = rows[1:][-MAX_ATTEMPTS:]
        if failed > len(shown):
            lines.append(f"  ({failed - len(shown)} earlier attempt(s) omitted)")
        for number, entry in enumerate(shown, failed - len(shown) + 1):
            lines.append(f"  attempt {number} -> candidate {entry['candidate'][:10]}: builder said: {entry['did']}")
            lines.append(f"    review still rejected it: {entry['ask']}")
    if len(ranked) > MAX_FINDINGS:
        lines.append(f"- ({len(ranked) - MAX_FINDINGS} more repeated finding(s) omitted)")
    text = "\n".join(lines)
    return [text if len(text) <= MAX_CHARS else text[:MAX_CHARS - 1] + "…"]


def builder_text(ctrl: Any, task_id: str) -> str | None:
    found = history(ctrl, task_id)
    if not found:
        return None
    return ("REPEATED FINDINGS: earlier repairs of these did not satisfy the reviewer. Read what was tried and why it "
            "was rejected before you change anything. Do not resubmit an approach listed here; find the cause the "
            "earlier attempts missed. In your report summary, start one sentence per finding with its id and say what "
            "you changed and why it differs from the earlier attempts.\n" + "\n".join(_lines(found)))


def reviewer_text(ctrl: Any, task_id: str) -> str | None:
    found = history(ctrl, task_id)
    if not found:
        return None
    return ("REPAIR HISTORY OF FINDINGS STILL OPEN: the builder has already tried to fix these and earlier reviews "
            "rejected the result. If you keep one open, its corrective_action must say specifically what is still "
            "wrong in the latest attempt and give a concrete approach that differs from those already tried; do not "
            "restate an earlier instruction the builder has already failed to satisfy. If the same instruction keeps "
            "failing, say what evidence would show the cause.\n" + "\n".join(_lines(found)))
