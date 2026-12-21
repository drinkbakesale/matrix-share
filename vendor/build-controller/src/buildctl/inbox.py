"""`buildctl inbox`: every build on one screen: problems, what needs the user, what is running, what finished recently.
Read-only and model-free; the operator tab reads it instead of checking tasks one by one.

Rendered as boxed tables with a visual hierarchy: problems and what needs the user first and loudest, running builds in
a calmer color, finished builds dimmed. Every build shows its project, stage or result, when it started and when it last
changed. Task ids and branches are in `--json` only. Color is used only on a terminal (never when piped, or with
NO_COLOR set)."""

from __future__ import annotations

import json
import re
import textwrap
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .activity import clip
from .stops import capacity_park, park_next, park_summary, parked, session_turn

NEXT = {
    "missing_user_decision": "{prog} answer {task} --file answer.json  (answer the question above)",
    "needs_user": "{prog} answer {task} --file answer.json  (guidance, cancel, waive or approve_amendment)",
    "repair_limit": "{prog} resume {task} --grant-repairs N  (N stated by the user)",
    "budget_exhausted": "{prog} resume {task} --grant-calls N [--grant-seconds S]  (numbers stated by the user)",
}
WHY = {
    "missing_user_decision": "question for you", "repair_limit": "repairs used up",
    "budget_exhausted": "budget used up", "infrastructure_failure": "infrastructure error",
    "invalid_agent_output": "agent output rejected", "unavailable_provider": "model unavailable",
    "permission_denied": "permission denied", "needs_user": "recovery failed 3 times",
    "capacity_exhausted": "out of calls", "parked": "parked, nothing scheduled",
}
STAGE = {
    "QUEUED": "queued", "PLANNING": "Astra planning", "CONTRACT_READY": "preparing worktree",
    "BUILDING": "Claude building", "VERIFYING": "running checks", "REVIEWING": "luna reviewing",
    "ASTRA_REVIEWING": "Astra reviewing", "RECOVERING": "recovering", "WAITING_DEPENDENCY": "waiting on a dependency",
}
_CODES = {"bold": "1", "dim": "2", "red": "31", "green": "32", "yellow": "33", "blue": "34", "cyan": "36",
          "gray": "90"}
_ANSI = re.compile(r"\x1b\[[0-9;]*m")


# ----- data ------------------------------------------------------------------------------------------
def _age(stamp: str) -> str:
    seconds = max(0.0, time.time() - datetime.fromisoformat(stamp).timestamp())
    return f"{int(seconds // 60)}m" if seconds < 3600 else f"{seconds / 3600:.1f}h"


def _clock(ts: float) -> str:
    moment = datetime.fromtimestamp(ts)
    return moment.strftime("%H:%M") if moment.date() == datetime.now().date() else moment.strftime("%b %d %H:%M")


def _plain(value: Any) -> str:
    if isinstance(value, (list, tuple)):
        return ", ".join(_plain(v) for v in value) or "none"
    if isinstance(value, dict):
        return "; ".join(f"{k} {_plain(v)}" for k, v in sorted(value.items()))
    return str(value)


def question_text(kind: str, question: dict[str, Any]) -> str:
    """Plain words for every decision shape. A person reads this in their chat, so it is never raw JSON."""
    if kind == "amendment_approval":
        parts = [f"Astra wants to change what your own requirement has to prove, as contract "
                 f"v{question.get('new_contract_version')}."]
        if question.get("astra_declared_user_change") is False:
            parts.append("Astra did not flag this as changing your requirement; the controller did.")
        parts.append(f"Reworded: {_plain(question.get('changed_user_requirements') or [])}. "
                     f"Dropped: {_plain(question.get('removed_user_requirements') or [])}.")
        parts.append(f"Astra's reason: {clip(question.get('rationale', ''), 900)}")
        parts.append("approve = the new wording and its checks replace the old ones and the build carries on under "
                     "them. reject = the contract stands unchanged and Astra has to satisfy it as written.")
        return " ".join(parts)
    for key in ("requested_decisions", "questions"):
        items = question.get(key)
        if items:
            text = " | ".join(i if isinstance(i, str) else str(i.get("question", i)) for i in items)
            options = question.get("options")
            return f"{text} (choices: {_plain(options)})" if options else text
    skip = {"staged_dir", "findings", "unverified_items"}
    return " · ".join(f"{key.replace('_', ' ')}: {_plain(value)}"
                      for key, value in sorted(question.items()) if key not in skip and value not in (None, [], ""))


def _question(ctrl: Any, decision_id: str | None) -> str | None:
    if not decision_id:
        return None
    row = ctrl.store.one("SELECT kind, question_json FROM decisions WHERE decision_id=?", (decision_id,))
    if row is None:
        return f"decision {decision_id} is not recorded"
    return question_text(row["kind"], json.loads(row["question_json"]))


def health_problems(ctrl: Any, now: float | None = None) -> list[dict[str, Any]]:
    """Everything that stopped or is not being watched. It probes other services (the GPU queue, launchd) and can
    take as long as their timeouts, so a caller that redraws often checks it apart from the task list."""
    from .health import problems, watchdog_problem

    now = time.time() if now is None else now
    watchdog = watchdog_problem(ctrl, now)
    return problems(ctrl, now) + ([watchdog] if watchdog else [])


def entries(ctrl: Any, hours: float, prog: str = "buildctl",
            found: list[dict[str, Any]] | None = None) -> dict[str, list[dict[str, Any]]]:
    """`found`: problems already checked by the caller (`health_problems`); None checks them now."""
    from .health import last_update, since
    from .presentation import outcome

    now = time.time()
    cutoff = datetime.fromtimestamp(now - hours * 3600, timezone.utc).isoformat()
    rows = ctrl.store.query("SELECT task_id FROM tasks WHERE state NOT IN ('ACCEPTED', 'CANCELLED') "
                            "OR updated_at >= ? ORDER BY updated_at DESC", (cutoff,))
    out: dict[str, list[dict[str, Any]]] = {"problems": health_problems(ctrl, now) if found is None else found,
                                            "needs_you": [], "running": [], "finished": []}
    for row in rows:
        task = ctrl.task(row["task_id"])
        item = {"task_id": task["task_id"], "repo": Path(task["repo_path"]).name, "state": task["state"],
                "age": _age(task["updated_at"]), "started_at": task["created_at"],
                "started": _clock(task["created_ts"]), "updated": since(now - last_update(ctrl, task))}
        item["outcome"] = outcome(ctrl, task["task_id"])
        item["result_summary"] = item["outcome"]["summary"]
        if task["state"] in {"BLOCKED", "NEEDS_USER"}:
            reason = task["blocked_reason"]
            item.update(reason=reason, detail=clip(task["blocked_detail"] or "", 300),
                        question=_question(ctrl, task["pending_decision_id"]),
                        next=NEXT.get(reason, "{prog} resume {task}  (once the cause is fixed)").format(
                            prog=prog, task=task["task_id"]))
            out["needs_you"].append(item)
        elif parked(task):
            item.update(reason="capacity_exhausted" if capacity_park(task) else "parked",
                        detail=clip(park_summary(task), 300), question=None, next=park_next(task, prog))
            out["needs_you"].append(item)
        elif task["state"] in {"ACCEPTED", "CANCELLED"}:
            item.update(branch=task["branch"], candidate=task["candidate_commit"],
                        report=str(ctrl.paths(task["task_id"]).report))
            out["finished"].append(item)
        else:
            if session_turn(task):
                item["stage"] = "building in your chat"
            out["running"].append(item)
    return out


# ----- rendering -------------------------------------------------------------------------------------
class _Paint:
    def __init__(self, enabled: bool):
        self.enabled = enabled

    def __call__(self, text: str, *styles: str) -> str:
        if not self.enabled or not styles:
            return text
        return f"\x1b[{';'.join(_CODES[s] for s in styles)}m{text}\x1b[0m"


def _fit(text: str, width: int) -> str:
    return text if len(text) <= width else text[:max(0, width - 1)] + "…"


def _table(paint: _Paint, headers: list[str], rows: list[dict[str, Any]], caps: list[int], total: int, *,
           fill: int | None = None, separators: bool = True) -> list[str]:
    """Boxed table. Cells are (text, styles); `notes` are full-width rows under a row, wrapped, never truncated.
    `fill` widens that column so the table spans the terminal (for rows with long notes)."""
    cols = len(headers)
    widths = [min(caps[i], max([len(headers[i])] + [len(r["cells"][i][0]) for r in rows])) for i in range(cols)]
    while sum(widths) + 3 * cols + 1 > total and max(widths) > 8:
        widths[widths.index(max(widths))] -= 1
    if fill is not None:
        widths[fill] += max(0, total - (sum(widths) + 3 * cols + 1))
    span = sum(widths) + 3 * (cols - 1)
    bar = paint("│", "gray")

    def edge(left: str, mid: str, right: str) -> str:
        return paint(left + mid.join("─" * (w + 2) for w in widths) + right, "gray")

    def line(cells: list[tuple[str, tuple[str, ...]]]) -> str:
        parts = []
        for (text, styles), width in zip(cells, widths):
            shown = _fit(text, width)
            parts.append(" " + paint(shown, *styles) + " " * (width - len(shown)) + " ")
        return bar + bar.join(parts) + bar

    out = [edge("┌", "┬", "┐"), line([(h, ("bold",)) for h in headers]), edge("├", "┼", "┤")]
    for index, row in enumerate(rows):
        out.append(line(row["cells"]))
        for note, styles in row.get("notes", []):
            for piece in textwrap.wrap(note, span, break_on_hyphens=False) or [""]:
                out.append(bar + " " + paint(piece, *styles) + " " * (span - len(piece)) + " " + bar)
        if separators and index < len(rows) - 1:
            out.append(edge("├", "┼", "┤"))
    out.append(edge("└", "┴", "┘"))
    return out


def _times(item: dict[str, Any], *styles: str) -> list[tuple[str, tuple[str, ...]]]:
    return [(item["started"], styles), (item["updated"], styles)]


def render(data: dict[str, list[dict[str, Any]]], hours: float, color: bool = False, width: int = 120) -> list[str]:
    paint = _Paint(color)
    width = max(60, width)
    problems = data.get("problems", [])
    need, running, finished = data["needs_you"], data["running"], data["finished"]
    dot = paint("  ·  ", "gray")
    lines = [paint("BUILD INBOX", "bold") + dot
             + (paint(f"{len(problems)} problem{'s' if len(problems) != 1 else ''}", "red", "bold") + dot
                if problems else "")
             + (paint(f"{len(need)} need you", "red", "bold") if need else paint("nothing needs you", "green"))
             + dot + paint(f"{len(running)} running", "blue") + dot
             + paint(f"{len(finished)} finished in {hours:g}h", "gray"), ""]

    if problems:
        lines.append(paint(f"▌ PROBLEMS ({len(problems)}): something stopped or is not being watched", "red", "bold"))
        rows = [{"cells": [(p["project"] or "—", ("bold",)), (p["kind"], ("red", "bold"))],
                 "notes": [(p["message"], ("red",))]} for p in problems]
        lines += _table(paint, ["PROJECT", "PROBLEM"], rows, [28, 24], width, fill=1)
        lines.append("")

    lines.append(paint(f"▌ NEEDS YOU ({len(need)})", "red" if need else "gray", "bold"))
    if need:
        rows = []
        for item in need:
            loud = ("yellow", "bold") if item["reason"] == "missing_user_decision" else ("red", "bold")
            action = (f"→ {item['next']}" if item["reason"] in {"capacity_exhausted", "parked"}
                      else "→ answer in the chat that started this build (or in builds)")
            notes = [(f"question: {item['question']}", ("yellow",)) if item["question"] else (item["detail"], ("dim",)),
                     (action, ("cyan",))]
            rows.append({"cells": [(item["repo"], ("bold",)), (WHY.get(item["reason"], item["reason"]), loud),
                                   *_times(item, "dim")], "notes": notes})
        lines += _table(paint, ["PROJECT", "WHY", "STARTED", "LAST UPDATE"], rows, [28, 24, 12, 11], width, fill=1)
    else:
        lines.append(paint("  nothing is waiting on you", "dim"))

    lines += ["", paint(f"▌ RUNNING ({len(running)})", "blue" if running else "gray", "bold")]
    if running:
        rows = [{"cells": [(i["repo"], ()), (i.get("stage") or STAGE.get(i["state"], i["state"]), ("blue",)),
                           *_times(i, "dim")]} for i in running]
        lines += _table(paint, ["PROJECT", "STAGE", "STARTED", "LAST UPDATE"], rows, [28, 22, 12, 11], width,
                        separators=False)
    else:
        lines.append(paint("  nothing is running", "dim"))

    lines += ["", paint(f"▌ FINISHED IN THE LAST {hours:g}h ({len(finished)})", "gray", "bold")]
    if finished:
        rows = []
        for item in finished:
            accepted = item["state"] == "ACCEPTED"
            rows.append({"cells": [(item["repo"], ("dim",)),
                                   (item.get("result_summary", "accepted" if accepted else "cancelled"), ("dim",)),
                                   *_times(item, "dim")]})
        lines += _table(paint, ["PROJECT", "RESULT", "STARTED", "LAST UPDATE"], rows, [28, 32, 12, 11], width,
                        separators=False)
    else:
        lines.append(paint("  nothing finished", "dim"))
    return lines


def visible_width(text: str) -> int:
    return len(_ANSI.sub("", text))


_sleep = time.sleep  # module-level so tests can replace it


def watch(show: Callable[[], list[str]], interval: float, emit: Callable[[str], None], clear: bool) -> None:
    """Redraw the inbox every `interval` seconds until Ctrl-C. Reads the database each time; no model."""
    try:
        while True:
            stamp = datetime.now().strftime("%H:%M:%S")
            emit(("\x1b[H\x1b[2J" if clear else "") + "\n".join(show())
                 + f"\n\nrefreshed {stamp} · every {interval:g}s · Ctrl-C to stop")
            _sleep(interval)
    except KeyboardInterrupt:
        emit("")
