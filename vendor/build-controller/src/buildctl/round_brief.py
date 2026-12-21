"""The brief a repair round's fresh builder session starts from.

A builder that resumes one Claude conversation for every repair round re-sends the whole conversation on every turn
(one build's session grew from 93k to 734k tokens of context). With policy builder.resume_across_rounds off, a repair
round is a new session and this brief stands in for the memory it no longer has: what earlier reviews said, which
findings are already closed, the candidate as it stands, and where the detail lives. The open findings, the frozen
contract and the request are already in the builder prompt (stages/building.builder_inputs) and are not repeated.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

MAX_REVIEWS, MAX_CLOSED, MAX_FILES = 8, 10, 40


def _clip(text: Any, n: int) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1] + "…"


def _reviews(ctrl: Any, task_id: str) -> tuple[list[str], str | None]:
    """One line per valid review (oldest first) and the path of the latest review's result."""
    rows = ctrl.store.query("SELECT role, purpose, candidate_commit, recommendation, result_path FROM reviews "
                            "WHERE task_id=? AND valid=1 ORDER BY created_at, rowid", (task_id,))
    lines, latest = [], None
    for number, row in enumerate(rows, 1):
        at = (row["candidate_commit"] or "")[:10]
        lines.append(f"- review {number}: {row['role']} said {row['recommendation'] or 'no recommendation'} on "
                     f"candidate {at}")
        latest = row["result_path"] or latest
    return lines[-MAX_REVIEWS:], latest


def _closed(ctrl: Any, task_id: str) -> list[str]:
    lines = []
    for row in ctrl.store.query("SELECT finding_id, severity, status, body_json, last_candidate FROM findings "
                                "WHERE task_id=? AND status!='open' ORDER BY updated_at, finding_id", (task_id,)):
        body = json.loads(row["body_json"])
        if body.get("origin") == "follow_up":
            continue
        lines.append(f"- {row['finding_id']} [{row['severity']}] {row['status']}"
                     f"{' at ' + row['last_candidate'][:10] if row['last_candidate'] else ''}: "
                     f"{_clip(body.get('corrective_action') or body.get('summary') or body.get('description'), 160)}")
    return lines[-MAX_CLOSED:]


def _candidate(ctrl: Any, task: dict[str, Any]) -> list[str]:
    commit, base = task.get("candidate_commit"), task["base_commit"]
    lines = [f"- branch {task.get('branch')}, worktree {task['worktree_path']}",
             f"- base {base[:10]}, current candidate {(commit or 'none yet')[:10]}"]
    if commit:
        from .workspace import changed_files
        try:
            names = [f["path"] for f in changed_files(Path(task["repo_path"]), base, commit)]
        except Exception:  # a brief never fails a build: the files are one `git diff --stat` away
            names = []
        if names:
            more = f" (+{len(names) - MAX_FILES} more)" if len(names) > MAX_FILES else ""
            lines.append(f"- files changed against base ({len(names)}, names only): "
                         + ", ".join(names[:MAX_FILES]) + more)
    return lines


def _where(ctrl: Any, task: dict[str, Any], latest_review: str | None) -> list[str]:
    paths = ctrl.paths(task["task_id"])
    found = []
    commit = task.get("candidate_commit")
    if commit:
        cdir = paths.candidate(commit)
        found += [("candidate manifest", cdir / "manifest.json"), ("candidate diff against base", cdir / "diff.patch")]
    found += [("your last builder report", Path(task["ctx"]["builder_report_path"]))
              if task["ctx"].get("builder_report_path") else ("", Path("")),
              ("latest review result", Path(latest_review) if latest_review else Path("")),
              ("task report", paths.report)]
    return [f"- {label}: {path}" for label, path in found if label and str(path) and path.is_file()]


def repair_brief(ctrl: Any, task: dict[str, Any]) -> str | None:
    """None when there is nothing to carry (a first build, or no review and no candidate yet)."""
    reviews, latest = _reviews(ctrl, task["task_id"])
    closed = _closed(ctrl, task["task_id"])
    if not (reviews or closed or task.get("candidate_commit")):
        return None
    parts = ["THIS IS A NEW SESSION FOR A REPAIR ROUND. You have no memory of earlier rounds of this build; this "
             "brief replaces it. The open FINDINGS above are the work. Read the files below for detail instead of "
             "asking for it, and do not undo what earlier rounds fixed."]
    if reviews:
        parts.append("EARLIER ROUNDS:\n" + "\n".join(reviews))
    if closed:
        parts.append("FINDINGS ALREADY CLOSED (keep them fixed):\n" + "\n".join(closed))
    parts.append("CANDIDATE NOW:\n" + "\n".join(_candidate(ctrl, task)))
    where = _where(ctrl, task, latest)
    if where:
        parts.append("DETAIL ON DISK:\n" + "\n".join(where))
    return "\n\n".join(parts)
