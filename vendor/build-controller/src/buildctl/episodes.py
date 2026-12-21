"""Persistence for recovery episodes, cycles, actions and failures. Every function runs in the caller's transaction.

An episode is one obstruction of one component of one task (`UNIQUE(task_id, incident_key)`): it is reopened, never
recreated, when the obstruction recurs, so no new candidate, contract version, policy rebind or restart resets its
failed-cycle count. A cycle closes exactly once (guarded update); only a failed close increments the count.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .failures import Failure
from .store import add_event
from .util import new_id, utc_now

OPEN, RESOLVED, ESCALATED, CANCELLED = "open", "resolved", "escalated", "cancelled"
DIRECTING, EXECUTING, SUCCEEDED, FAILED, ABANDONED = "directing", "executing", "succeeded", "failed", "abandoned"
LIVE_CYCLE = (DIRECTING, EXECUTING)


def _row(row: dict[str, Any] | None) -> dict[str, Any] | None:
    if row is None:
        return None
    out = dict(row)
    for key in ("success_json", "observed_json", "actions_json", "evidence_refs_json"):
        if key in out and out[key] is not None:
            out[key[:-5]] = json.loads(out[key])
    return out


def episode(conn: sqlite3.Connection, episode_id: str) -> dict[str, Any] | None:
    return _row(conn.execute("SELECT * FROM recovery_episodes WHERE episode_id=?", (episode_id,)).fetchone())


def episode_for(conn: sqlite3.Connection, task_id: str, incident_key: str) -> dict[str, Any] | None:
    return _row(conn.execute("SELECT * FROM recovery_episodes WHERE task_id=? AND incident_key=?",
                             (task_id, incident_key)).fetchone())


def open_episodes(conn: sqlite3.Connection, task_id: str) -> list[dict[str, Any]]:
    return [_row(r) for r in conn.execute("SELECT * FROM recovery_episodes WHERE task_id=? AND status='open' "
                                          "ORDER BY opened_at", (task_id,)).fetchall()]


def live_cycle(conn: sqlite3.Connection, episode_id: str) -> dict[str, Any] | None:
    return _row(conn.execute("SELECT * FROM recovery_cycles WHERE episode_id=? AND status IN (?,?) "
                             "ORDER BY ordinal DESC LIMIT 1", (episode_id, *LIVE_CYCLE)).fetchone())


def cycles(conn: sqlite3.Connection, episode_id: str) -> list[dict[str, Any]]:
    return [_row(r) for r in conn.execute("SELECT * FROM recovery_cycles WHERE episode_id=? ORDER BY ordinal",
                                          (episode_id,)).fetchall()]


CODE_EVENTS = ("candidate_created", "candidate_changed")


def changed_code(conn: sqlite3.Connection, task_id: str, cycle: dict[str, Any]) -> bool:
    """Did this cycle produce new code? True when a candidate was created or changed while it was live. Only such a
    cycle is a repair attempt: a cycle spent diagnosing, or whose plan was rejected before any builder ran, changed
    nothing (t-20261021-d650f4a7 cycles 2 and 3) and does not count toward max_failed_cycles."""
    kinds = ",".join("?" * len(CODE_EVENTS))

    def seq(type_: str) -> int | None:
        row = conn.execute("SELECT seq FROM events WHERE task_id=? AND type=? AND "
                           "json_extract(payload_json,'$.episode_id')=? AND json_extract(payload_json,'$.cycle')=? "
                           "ORDER BY seq LIMIT 1", (task_id, type_, cycle["episode_id"], cycle["ordinal"])).fetchone()
        return None if row is None else row["seq"]

    start = seq("recovery_cycle_started")
    if start is not None:  # exact: event order, not millisecond timestamps
        end = seq("recovery_cycle_outcome")
        row = conn.execute(f"SELECT 1 FROM events WHERE task_id=? AND type IN ({kinds}) AND seq>? "
                           "AND (? IS NULL OR seq<?) LIMIT 1", (task_id, *CODE_EVENTS, start, end, end)).fetchone()
        return row is not None
    # Cycles started before recovery_cycle_started existed: fall back to their timestamps.
    row = conn.execute(f"SELECT 1 FROM events WHERE task_id=? AND type IN ({kinds}) "
                       "AND created_at>=? AND (? IS NULL OR created_at<=?) LIMIT 1",
                       (task_id, *CODE_EVENTS, cycle["started_at"], cycle["closed_at"], cycle["closed_at"])).fetchone()
    return row is not None


def round_counts(conn: sqlite3.Connection, task_id: str, episode: dict[str, Any]) -> tuple[int, int]:
    """(failed repair cycles, failed cycles that changed no code) in the episode's current escalation round."""
    rows = conn.execute("SELECT * FROM recovery_cycles WHERE episode_id=? AND escalation_round=? AND status='failed'",
                        (episode["episode_id"], episode["escalation_round"])).fetchall()
    repairs = sum(1 for r in rows if changed_code(conn, task_id, _row(r)))
    return repairs, len(rows) - repairs


def builder_history(conn: sqlite3.Connection, task_id: str, limit: int = 6) -> str | None:
    """Earlier recovery cycles of this task, for the builder: what was tried, whether it changed code, how it ended.
    The builder is told not to repeat a failed approach; without this it could not know what those were."""
    closed = []
    for ep in conn.execute("SELECT * FROM recovery_episodes WHERE task_id=? ORDER BY opened_at", (task_id,)):
        closed += [c for c in cycles(conn, ep["episode_id"]) if c["status"] not in LIVE_CYCLE]
    if not closed:
        return None

    def clip(text: str | None, n: int) -> str:
        text = " ".join((text or "").split())
        return text if len(text) <= n else text[:n - 1] + "…"

    lines = []
    for c in closed[-limit:]:
        kind = "changed code" if changed_code(conn, task_id, c) else "no code change: diagnosis or plan only"
        lines.append(f"- round {c['ordinal']} ({kind}; {c['status']}): approach: {clip(c['approach'], 500)}\n"
                     f"  diagnosis: {clip(c['diagnosis'], 400)}\n  outcome: {clip(c['outcome_detail'], 400)}")
    return ("EARLIER RECOVERY ROUNDS on this build (oldest first). Do not repeat a failed approach unless you have new "
            "evidence; in your report, say what is different this time.\n" + "\n".join(lines))


def open_or_reopen(conn: sqlite3.Connection, task: dict[str, Any], failure: Failure, success: list[str],
                   episode_id: str | None = None) -> dict[str, Any]:
    now = utc_now()
    existing = episode_for(conn, task["task_id"], failure.incident_key)
    if existing is None:
        episode_id = episode_id or new_id("ep")
        binding = {"candidate_commit": task["candidate_commit"], "contract_version": task["contract_version"],
                   "policy_hash": task["policy_hash"]}
        conn.execute(
            "INSERT INTO recovery_episodes(episode_id, task_id, incident_key, kind, component, origin_stage, owner, "
            "status, signature, success_json, original_binding_json, opened_at, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (episode_id, task["task_id"], failure.incident_key, failure.kind, failure.component, failure.source_stage,
             failure.owner, OPEN, failure.signature, json.dumps(sorted(success)), json.dumps(binding), now, now))
        add_event(conn, task["task_id"], "recovery_episode_opened",
                  {"episode_id": episode_id, "incident_key": failure.incident_key, "kind": failure.kind,
                   "owner": failure.owner, "cause": failure.cause[:300]})
        return episode(conn, episode_id)  # type: ignore[return-value]
    if existing["status"] != OPEN:
        # The obstruction came back: the same episode, with every count it already had.
        conn.execute("UPDATE recovery_episodes SET status='open', observed_json='[]', success_json=?, signature=?, "
                     "kind=?, owner=?, closed_at=NULL, updated_at=?, version=version+1 WHERE episode_id=?",
                     (json.dumps(sorted(success)), failure.signature, failure.kind, failure.owner, now,
                      existing["episode_id"]))
        add_event(conn, task["task_id"], "recovery_episode_reopened",
                  {"episode_id": existing["episode_id"], "incident_key": failure.incident_key,
                   "failed_cycles": existing["failed_cycles"], "previous_status": existing["status"]})
    else:
        conn.execute("UPDATE recovery_episodes SET signature=?, updated_at=?, version=version+1 WHERE episode_id=?",
                     (failure.signature, now, existing["episode_id"]))
    return episode(conn, existing["episode_id"])  # type: ignore[return-value]


def record_failure(conn: sqlite3.Connection, task_id: str, failure: Failure, episode_id: str | None,
                   detail_path: str | None, detail_hash: str | None) -> str:
    failure_id = new_id("fail")
    conn.execute(
        "INSERT INTO recovery_failures(failure_id, task_id, episode_id, kind, component, cause, signature, "
        "source_stage, suspected_owner, confidence, detail_path, detail_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (failure_id, task_id, episode_id, failure.kind, failure.component, failure.cause[:1000], failure.signature,
         failure.source_stage, failure.owner, failure.confidence, detail_path, detail_hash, utc_now()))
    return failure_id


def bump(conn: sqlite3.Connection, episode_id: str, column: str) -> None:
    if column not in {"deterministic_used", "micro_repairs_used"}:
        raise ValueError(column)
    conn.execute(f"UPDATE recovery_episodes SET {column}={column}+1, updated_at=?, version=version+1 "
                 "WHERE episode_id=?", (utc_now(), episode_id))


def start_cycle(conn: sqlite3.Connection, ep: dict[str, Any], calls_used: int) -> int:
    ordinal = ep["cycles_started"] + 1
    conn.execute("INSERT INTO recovery_cycles(episode_id, ordinal, escalation_round, status, calls_at_start, "
                 "started_at) VALUES (?,?,?,?,?,?)",
                 (ep["episode_id"], ordinal, ep["escalation_round"], DIRECTING, calls_used, utc_now()))
    conn.execute("UPDATE recovery_episodes SET cycles_started=?, updated_at=?, version=version+1 WHERE episode_id=?",
                 (ordinal, utc_now(), ep["episode_id"]))
    add_event(conn, ep["task_id"], "recovery_cycle_started", {"episode_id": ep["episode_id"], "cycle": ordinal})
    return ordinal


def close_cycle(conn: sqlite3.Connection, task_id: str, episode_id: str, ordinal: int, status: str,
                detail: str, *, product_failure: bool = True) -> bool:
    """Close a live cycle once. A failed close increments the episode's failed-cycle count in the same statement
    group, unless it was a protocol failure (`product_failure=False`: the plan never ran, so nothing about the product
    was learned); a second attempt (a replayed transition after a crash) changes nothing and returns False."""
    cursor = conn.execute("UPDATE recovery_cycles SET status=?, outcome_detail=?, closed_at=? WHERE episode_id=? "
                          "AND ordinal=? AND status IN (?,?)",
                          (status, detail[:4000], utc_now(), episode_id, ordinal, *LIVE_CYCLE))
    if cursor.rowcount != 1:
        return False
    cycle = _row(conn.execute("SELECT * FROM recovery_cycles WHERE episode_id=? AND ordinal=?",
                              (episode_id, ordinal)).fetchone())
    if status == FAILED and product_failure and changed_code(conn, task_id, cycle):
        conn.execute("UPDATE recovery_episodes SET failed_cycles=failed_cycles+1, updated_at=?, version=version+1 "
                     "WHERE episode_id=?", (utc_now(), episode_id))
    add_event(conn, task_id, "recovery_cycle_outcome", {"episode_id": episode_id, "cycle": ordinal, "status": status,
                                                         "detail": detail[:600]})
    return True


def set_episode_status(conn: sqlite3.Connection, task_id: str, episode_id: str, status: str, detail: str = "") -> None:
    conn.execute("UPDATE recovery_episodes SET status=?, closed_at=?, updated_at=?, version=version+1 "
                 "WHERE episode_id=?", (status, utc_now() if status != OPEN else None, utc_now(), episode_id))
    add_event(conn, task_id, f"recovery_episode_{status}", {"episode_id": episode_id, "detail": detail[:600]})


def observe(conn: sqlite3.Connection, task_id: str, markers: set[str]) -> list[str]:
    """Record progress markers against every open episode and live executing cycle. An executing cycle whose success
    predicate is fully observed succeeds; an open episode whose success predicate is observed resolves."""
    resolved = []
    for ep in open_episodes(conn, task_id):
        cycle = live_cycle(conn, ep["episode_id"])
        if cycle is not None and cycle["status"] == EXECUTING:
            seen = set(cycle["observed"]) | markers
            conn.execute("UPDATE recovery_cycles SET observed_json=? WHERE episode_id=? AND ordinal=?",
                         (json.dumps(sorted(seen)), ep["episode_id"], cycle["ordinal"]))
            if set(cycle["success"]) <= seen or "state:ACCEPTED" in seen:
                if close_cycle(conn, task_id, ep["episode_id"], cycle["ordinal"], SUCCEEDED,
                               "success predicate observed: " + ", ".join(sorted(cycle["success"]))):
                    from .lesson_drafts import capture_recovery

                    capture_recovery(conn, task_id, ep["episode_id"], cycle["ordinal"])
                set_episode_status(conn, task_id, ep["episode_id"], RESOLVED, "cycle succeeded")
                resolved.append(ep["episode_id"])
            continue
        if cycle is not None:
            continue  # still being directed; progress elsewhere does not resolve it
        seen = set(ep["observed"]) | markers
        conn.execute("UPDATE recovery_episodes SET observed_json=? WHERE episode_id=?",
                     (json.dumps(sorted(seen)), ep["episode_id"]))
        if (ep["success"] and set(ep["success"]) <= seen) or "state:ACCEPTED" in seen:
            set_episode_status(conn, task_id, ep["episode_id"], RESOLVED, "recovered without a cycle")
            resolved.append(ep["episode_id"])
    return resolved


def add_action(conn: sqlite3.Connection, *, episode_id: str, cycle: int | None, owner: str, kind: str,
               key: str, capabilities: list[str], payload: dict[str, Any]) -> str:
    """Insert an action once per idempotency key; returns the action id (existing or new)."""
    existing = conn.execute("SELECT action_id FROM recovery_actions WHERE idempotency_key=?", (key,)).fetchone()
    if existing is not None:
        return existing["action_id"]
    action_id = new_id("act")
    now = utc_now()
    conn.execute("INSERT INTO recovery_actions(action_id, episode_id, cycle, owner, kind, capabilities_json, "
                 "idempotency_key, status, checkpoint_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                 (action_id, episode_id, cycle, owner, kind, json.dumps(capabilities), key, "pending",
                  json.dumps(payload), now, now))
    return action_id


def update_action(conn: sqlite3.Connection, action_id: str, status: str, **fields: Any) -> None:
    allowed = {"call_id", "result_json", "validation_json", "authorization_json", "input_hash", "output_hash",
               "checkpoint_json"}
    unknown = set(fields) - allowed
    if unknown:
        raise ValueError(f"unknown action fields {sorted(unknown)}")
    sets = ", ".join(f"{k}=?" for k in fields)
    conn.execute(f"UPDATE recovery_actions SET status=?, attempts=attempts+1, updated_at=?{', ' + sets if sets else ''} "
                 "WHERE action_id=?", (status, utc_now(), *fields.values(), action_id))


def cancel_all(conn: sqlite3.Connection, task_id: str) -> int:
    """Cancellation: live cycles are abandoned, pending actions cancelled, open episodes closed. Executed actions and
    their recorded effects stay exactly as they were."""
    count = 0
    for ep in open_episodes(conn, task_id):
        cycle = live_cycle(conn, ep["episode_id"])
        if cycle is not None:
            close_cycle(conn, task_id, ep["episode_id"], cycle["ordinal"], ABANDONED, "task cancelled")
        conn.execute("UPDATE recovery_actions SET status='cancelled', updated_at=? WHERE episode_id=? "
                     "AND status IN ('pending','claimed')", (utc_now(), ep["episode_id"]))
        set_episode_status(conn, task_id, ep["episode_id"], CANCELLED, "task cancelled")
        count += 1
    return count


def summary(conn: sqlite3.Connection, task_id: str) -> list[dict[str, Any]]:
    """Every episode of a task with its cycles, for status and reports."""
    out = []
    for ep in conn.execute("SELECT * FROM recovery_episodes WHERE task_id=? ORDER BY opened_at", (task_id,)).fetchall():
        out.append({"episode_id": ep["episode_id"], "component": ep["component"], "kind": ep["kind"],
                    "owner": ep["owner"], "status": ep["status"], "failed_cycles": ep["failed_cycles"],
                    "cycles_started": ep["cycles_started"], "escalation_round": ep["escalation_round"],
                    "deterministic_used": ep["deterministic_used"], "micro_repairs_used": ep["micro_repairs_used"],
                    "migrated_from_legacy": ep["legacy_history_json"] is not None,
                    "cycles": [{"cycle": c["ordinal"], "status": c["status"], "approach": c["approach"],
                                "outcome": (c["outcome_detail"] or "")[:300]} for c in cycles(conn, ep["episode_id"])]})
    return out

