"""Outcome reconciliation: attach downstream facts to captured decisions without touching controller state.

Reads the controller database (read-only queries) and appends one row per (decision, fact kind, source event) to the
sidecar; running it twice adds nothing. Facts are kept separate: the source call's result, the validated review,
runbook action validation, later replans, user decisions, verification results per candidate and the terminal task
state. A terminal success is associative evidence about the whole task, never proof that one decision caused it, and
it never creates a safe-choice or counterfactual label. Turns remaining is null while the task is unfinished.
"""

from __future__ import annotations

import json
from typing import Any

from ..store import TERMINAL_STATES
from ..util import utc_now
from .store import ShadowStore


def _fact(conn: Any, decision_id: str, kind: str, source_key: str, scope: str, value: dict[str, Any]) -> int:
    return conn.execute("INSERT OR IGNORE INTO outcomes(decision_id, fact_kind, source_key, scope, value_json, "
                        "observed_at) VALUES (?,?,?,?,?,?)",
                        (decision_id, kind, source_key, scope, json.dumps(value, sort_keys=True, default=str),
                         utc_now())).rowcount


def _call_started(prod: Any, decision: dict[str, Any]) -> str:
    if decision["call_id"]:
        row = prod.one("SELECT started_at FROM calls WHERE call_id=?", (decision["call_id"],))
        if row:
            return row["started_at"]
    return decision["captured_at"]


def turns_remaining(prod: Any, decision: dict[str, Any]) -> int | None:
    """Completed production calls after this decision's call, until the terminal event. Each call row counts once;
    reusing a completed call creates no new row, so reuse is never double counted. None while censored."""
    task = prod.one("SELECT state FROM tasks WHERE task_id=?", (decision["task_id"],))
    if task is None or task["state"] not in TERMINAL_STATES:
        return None
    started = _call_started(prod, decision)
    row = prod.one("SELECT COUNT(*) AS n FROM calls WHERE task_id=? AND started_at > ? AND call_id IS NOT ? AND "
                   "status IN ('completed','consumed')", (decision["task_id"], started, decision["call_id"]))
    return int(row["n"])


def reconcile(store: ShadowStore, prod: Any, task_ids: list[str] | None = None) -> dict[str, int]:
    """Append facts for every captured real decision. Idempotent. Returns {fact_kind: rows added}."""
    added: dict[str, int] = {}
    # Claude Code hook decisions have no controller task: their facts come from the hook itself, never from here.
    decisions = store.query("SELECT * FROM decisions WHERE synthetic=0 AND cohort NOT LIKE '%/claude_code/%'" + (
        f" AND task_id IN ({','.join('?' * len(task_ids))})" if task_ids else ""), task_ids or [])
    for d in decisions:
        did, task_id, cutoff = d["decision_id"], d["task_id"], d["cutoff_event_seq"] or 0
        facts: list[tuple[str, str, str, dict[str, Any]]] = []
        if d["call_id"]:
            call = prod.one("SELECT status, exit_status, error_kind, usage_json, usage_known, reported_model "
                            "FROM calls WHERE call_id=?", (d["call_id"],))
            if call and call["status"] in {"completed", "consumed"}:
                facts.append(("source_call", d["call_id"], f"call:{d['call_id']}", {
                    "status": call["exit_status"], "error_kind": call["error_kind"],
                    "usage": json.loads(call["usage_json"]) if call["usage_known"] else None,
                    "usage_note": "whole-call usage: shared by every node projected from this call; never summed per node",
                    "reported_model": call["reported_model"]}))
            for review in prod.query("SELECT id, valid, recommendation, candidate_commit, binding_hash FROM reviews "
                                     "WHERE call_id=?", (d["call_id"],)):
                facts.append(("review_result", review["id"], f"binding:{review['binding_hash']}", {
                    "valid": bool(review["valid"]), "recommendation": review["recommendation"],
                    "candidate_commit": review["candidate_commit"]}))
            for action in prod.query("SELECT action_id, kind, status, validation_json, episode_id FROM "
                                     "recovery_actions WHERE call_id=?", (d["call_id"],)):
                facts.append(("action_result", action["action_id"], f"episode:{action['episode_id']}", {
                    "kind": action["kind"], "status": action["status"],
                    "validation": json.loads(action["validation_json"]) if action["validation_json"] else None}))
        for event in prod.query("SELECT seq, type, payload_json FROM events WHERE task_id=? AND seq > ? ORDER BY seq",
                                (task_id, cutoff)):
            payload = json.loads(event["payload_json"])
            if payload.get("to") == "PLANNING" and payload.get("from") != "PLANNING":
                facts.append(("later_replan", f"event:{event['seq']}", f"task:{task_id}",
                              {"event": event["type"], "from": payload.get("from")}))
        for row in prod.query("SELECT decision_id, kind, status, answer_json, created_at FROM decisions WHERE "
                              "task_id=? AND created_at >= ?", (task_id, d["captured_at"])):
            if row["status"] == "answered":
                answer = json.loads(row["answer_json"]) if row["answer_json"] else {}
                facts.append(("human_decision", row["decision_id"], f"task:{task_id}",
                              {"kind": row["kind"], "choice": answer.get("choice")}))
        for v in prod.query("SELECT id, verification_id, status, failure_class, candidate_commit, binding_hash, "
                            "started_at FROM verifications WHERE task_id=? AND started_at >= ? AND status != "
                            "'running'", (task_id, _call_started(prod, d))):
            facts.append(("verification", v["id"], f"candidate:{v['candidate_commit']}", {
                "verification_id": v["verification_id"], "status": v["status"],
                "failure_class": v["failure_class"], "binding_hash": v["binding_hash"]}))
        task = prod.one("SELECT state, accepted_by FROM tasks WHERE task_id=?", (task_id,))
        if task and task["state"] in TERMINAL_STATES:
            facts.append(("terminal", f"terminal:{task_id}", f"task:{task_id}", {
                "state": task["state"], "accepted_by": task["accepted_by"],
                "turns_remaining": turns_remaining(prod, d),
                "note": "associative task outcome; not a counterfactual label for this decision"}))
        with store.tx() as conn:
            for kind, key, scope, value in facts:
                if _fact(conn, did, kind, key, scope, value):
                    added[kind] = added.get(kind, 0) + 1
    return added


def outcome_summary(store: ShadowStore, decision_id: str) -> dict[str, Any]:
    rows = store.query("SELECT fact_kind, source_key, scope, value_json FROM outcomes WHERE decision_id=? "
                       "ORDER BY id", (decision_id,))
    terminal = next((json.loads(r["value_json"]) for r in rows if r["fact_kind"] == "terminal"), None)
    return {"facts": [{**r, "value": json.loads(r.pop("value_json"))} for r in rows],
            "task_success": None if terminal is None else terminal["state"] == "ACCEPTED",
            "turns_remaining": None if terminal is None else terminal["turns_remaining"]}
