"""Lesson drafts: every repair that actually fixed something leaves a draft lesson behind, at the moment the fix is seen.

The controller records every failure, repair and finding, and none of it used to reach the lessons registry
(`<repo>/.claude/lessons.jsonl`, read at planning, edit and Stop time by `~/.claude/hooks/lessons.py`), so what a build
learned was lost when the task ended. Two moments mean "we now know what the problem was":

- a finding goes from open to resolved on a different candidate than the one it was raised on: a builder repair changed
  the code and the failure is gone (a finding resolved on the same candidate - a reviewer retracting it, a user
  overruling it - fixed nothing and drafts nothing);
- a recovery cycle succeeds: Astra's diagnosis and approach are the root cause and the fix.

`capture_*` run inside the transaction that observed the fix, so a draft exists exactly when the resolution does
(idempotent by draft id: a replayed transition inserts nothing). `export_pending` runs right after the transition
commits: it adds the facts that need the repository (the files the repair changed, the builder's own account of the
fix) and appends the draft to `<repo>/.claude/lesson-drafts.jsonl`. Drafts are proposals for a person or a session to
accept, record as a repeat, or reject (`lessons.py drafts`); nothing here writes a lesson.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

from .store import add_event
from .util import utc_now

from .lessons import DRAFTS_FILE  # noqa: E402
# Controller bookkeeping, not product lessons: unclassified files, infrastructure faults, controller-internal checks.
SKIP_PREFIXES = ("CF-", "INFRA-", "VF-controller", "RC-")  # RC-: a recovery cycle's own finding (drafted with its cycle)
# Recovery episodes that are the repository's problem (a product defect, a contract/oracle mistake Astra corrected, a
# requirement conflict, a planning bundle), as opposed to provider waits, transport, host setup, external queues or
# controller faults. oracle_harness counts only when Astra owned it (manual evidence), not an operator runbook.
REPO_EPISODE_KINDS = {"product_defect", "requirement_conflict", "invalid_bundle", "missing_context"}
MAX_PATHS = 40


def _draft_id(task_id: str, key: str, candidate: str | None) -> str:
    return f"D-{task_id.removeprefix('t-')}-{key}-{(candidate or 'none')[:8]}"


def capture_resolution(conn: sqlite3.Connection, task_id: str, row: sqlite3.Row | dict[str, Any],
                       resolved_candidate: str | None) -> str | None:
    """A finding was just resolved (open -> resolved) at `resolved_candidate`. Draft it if a repair fixed it.

    "Raised" is the last candidate the finding was open on (upsert keeps first_candidate when a finding is re-reported
    or re-opened): resolved on that same candidate - a retraction, a user overruling it - means nothing was fixed."""
    finding_id, raised = row["finding_id"], row["last_candidate"] or row["first_candidate"]
    if (not resolved_candidate or not raised or raised == resolved_candidate or row["kind"] == "infrastructure"
            or finding_id.startswith(SKIP_PREFIXES)):
        return None
    body = json.loads(row["body_json"])
    if body.get("origin") == "follow_up":
        return None  # outside the contract: nothing was repaired
    draft_id = _draft_id(task_id, finding_id, resolved_candidate)
    facts = {"finding": {k: body.get(k) for k in ("id", "kind", "severity", "origin", "requirement_ids",
                                                  "source_locations", "corrective_action")},
             "caught_by": "verification" if row["source"] == "controller_verification" else f"review ({row['source']})"}
    cursor = conn.execute("INSERT OR IGNORE INTO lesson_drafts(draft_id, task_id, trigger, finding_id, raised_candidate, "
                          "resolved_candidate, facts_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
                          (draft_id, task_id, "finding_resolved", finding_id, raised, resolved_candidate,
                           json.dumps(facts), utc_now()))
    if cursor.rowcount:
        add_event(conn, task_id, "lesson_draft_captured", {"draft_id": draft_id, "finding_id": finding_id})
        return draft_id
    return None


def capture_recovery(conn: sqlite3.Connection, task_id: str, episode_id: str, ordinal: int) -> str | None:
    """A recovery cycle just succeeded. Its diagnosis is what was wrong; its approach is what fixed it."""
    cycle = conn.execute("SELECT diagnosis, approach, actions_json, base_binding_json "
                         "FROM recovery_cycles WHERE episode_id=? AND ordinal=?", (episode_id, ordinal)).fetchone()
    episode = conn.execute("SELECT kind, component, owner, signature FROM recovery_episodes WHERE episode_id=?",
                           (episode_id,)).fetchone()
    if cycle is None or episode is None:
        return None
    if not (episode["kind"] in REPO_EPISODE_KINDS
            or (episode["kind"] == "oracle_harness" and episode["owner"] == "director")):
        return None  # provider waits, transport, host setup, external queues and controller faults: not the repo's
    raised = (json.loads(cycle["base_binding_json"]) or {}).get("candidate_commit") if cycle["base_binding_json"] else None
    # This runs while the transition that observed success is still being applied: the task row does not yet carry
    # that transition's candidate. export_pending fills the resolved candidate once it has committed.
    resolved = None
    draft_id = _draft_id(task_id, f"{episode_id}-c{ordinal}", None)
    facts = {"recovery": {"kind": episode["kind"], "component": episode["component"], "signature": episode["signature"],
                          "diagnosis": cycle["diagnosis"], "approach": cycle["approach"],
                          "actions": [a.get("instruction") for a in json.loads(cycle["actions_json"] or "[]")][:8]},
             "caught_by": "recovery coordinator"}
    cursor = conn.execute("INSERT OR IGNORE INTO lesson_drafts(draft_id, task_id, trigger, episode_id, cycle, "
                          "raised_candidate, resolved_candidate, facts_json, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
                          (draft_id, task_id, "recovery_cycle_succeeded", episode_id, ordinal, raised, resolved,
                           json.dumps(facts), utc_now()))
    if cursor.rowcount:
        add_event(conn, task_id, "lesson_draft_captured", {"draft_id": draft_id, "episode_id": episode_id,
                                                           "cycle": ordinal})
        return draft_id
    return None


def _changed_paths(repo: Path, raised: str | None, resolved: str | None) -> list[str]:
    if not raised or not resolved or raised == resolved:
        return []
    from .workspace import git_text

    return git_text(["diff", "--name-only", raised, resolved], repo).splitlines()[:MAX_PATHS]


def _fix_summary(ctrl: Any, task_id: str, resolved: str | None) -> str | None:
    """The builder's own account of the candidate that fixed it (its report's summary)."""
    if not resolved:
        return None
    reports = sorted(ctrl.paths(task_id).candidate(resolved).glob("builder_report-*.json"))
    if not reports:
        return None
    try:
        return str(json.loads(reports[-1].read_text(encoding="utf-8")).get("summary") or "")[:3000] or None
    except (OSError, ValueError):
        return None


def export_all_pending(ctrl: Any) -> list[str]:
    """At worker start: drafts captured by a task's last transition whose export never ran (the worker died between
    the commit and the export) would otherwise wait forever for a transition that will not come."""
    exported = []
    for row in ctrl.store.query("SELECT DISTINCT task_id FROM lesson_drafts WHERE exported_at IS NULL"):
        exported += export_pending(ctrl, row["task_id"])
    return exported


def export_pending(ctrl: Any, task_id: str) -> list[str]:
    """Append this task's unexported drafts to its repository's drafts file. Never raises: a failure is recorded on
    the draft and as an event (retried on the next transition and at worker start), and if even that is impossible
    it is written to the worker log. A lesson draft must never cost a build its report or its notification."""
    try:
        return _export(ctrl, task_id)
    except Exception as exc:  # noqa: BLE001 - loud (event, else stderr), never into the state machine
        try:
            with ctrl.store.tx() as conn:
                add_event(conn, task_id, "lesson_draft_export_failed", {"error": f"{type(exc).__name__}: {exc}"[:600]})
        except Exception:  # noqa: BLE001
            import sys

            print(f"lesson draft export failed for {task_id}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return []


def _export(ctrl: Any, task_id: str) -> list[str]:
    rows = ctrl.store.query("SELECT * FROM lesson_drafts WHERE task_id=? AND exported_at IS NULL ORDER BY created_at",
                            (task_id,))
    if not rows:
        return []
    task = ctrl.task(task_id)
    repo = Path(task["repo_path"])
    target = repo / DRAFTS_FILE
    exported = []
    for row in rows:
        try:
            facts = json.loads(row["facts_json"])
            if row["resolved_candidate"] is None and row["trigger"] == "recovery_cycle_succeeded":
                row = {**row, "resolved_candidate": task["candidate_commit"]}
                with ctrl.store.tx() as conn:
                    conn.execute("UPDATE lesson_drafts SET resolved_candidate=? WHERE draft_id=?",
                                 (row["resolved_candidate"], row["draft_id"]))
            record = {"id": row["draft_id"], "status": "pending", "source": "buildctl", "task_id": task_id,
                      "trigger": row["trigger"], "created_at": row["created_at"],
                      "raised_candidate": row["raised_candidate"], "resolved_candidate": row["resolved_candidate"],
                      "paths": _changed_paths(repo, row["raised_candidate"], row["resolved_candidate"]),
                      "fix_summary": _fix_summary(ctrl, task_id, row["resolved_candidate"]),
                      "request": (ctrl.paths(task_id).request.read_text(encoding="utf-8")[:600]
                                  if ctrl.paths(task_id).request.is_file() else None),
                      **facts}
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
            with ctrl.store.tx() as conn:
                conn.execute("UPDATE lesson_drafts SET exported_at=?, export_path=?, export_error=NULL "
                             "WHERE draft_id=? AND exported_at IS NULL", (utc_now(), str(target), row["draft_id"]))
                add_event(conn, task_id, "lesson_draft_exported", {"draft_id": row["draft_id"], "path": str(target),
                                                                   "paths": record["paths"][:10]})
            exported.append(row["draft_id"])
        except Exception as exc:  # noqa: BLE001 - recorded loudly, retried on the next transition
            with ctrl.store.tx() as conn:
                conn.execute("UPDATE lesson_drafts SET export_error=? WHERE draft_id=?",
                             (f"{type(exc).__name__}: {exc}"[:2000], row["draft_id"]))
                add_event(conn, task_id, "lesson_draft_export_failed", {"draft_id": row["draft_id"],
                                                                        "error": f"{type(exc).__name__}: {exc}"[:600]})
    return exported
