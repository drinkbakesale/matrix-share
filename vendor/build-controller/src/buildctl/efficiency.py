"""Bounded repair context and shared provider admission.

Admission is durable and atomic.  A cooldown causes the caller to return a
scheduled result; it never sleeps or polls, which keeps one provider outage
from creating a request storm across tasks.
"""

from __future__ import annotations

import json
import time
from typing import Any

from .efficiency_schema import install
from .util import sha256_json, utc_now

MAX_CAPSULE_CHARS = 24000
MAX_REPAIR_HISTORY = 8


def _store(value: Any):
    return getattr(value, "store", value)


def _ensure(store: Any) -> None:
    # Schema installation belongs to Store migrations. Runtime reads and
    # admission must remain safe for read-only stores and never execute DDL.
    return None


def save_capsule(ctrl_or_store: Any, task_id: str, payload: dict[str, Any], *, max_chars: int = MAX_CAPSULE_CHARS) -> int:
    """Replace a task's bounded repair capsule and return its monotonic revision."""
    store = _store(ctrl_or_store)
    _ensure(store)
    compact = json.dumps(payload, sort_keys=True, default=str)
    if len(compact) > max_chars:
        raise ValueError(f"task capsule exceeds {max_chars} characters")
    with store.tx() as conn:
        old = conn.execute("SELECT revision FROM task_capsules WHERE task_id=?", (task_id,)).fetchone()
        revision = int(old["revision"]) + 1 if old else 1
        conn.execute("INSERT INTO task_capsules(task_id,revision,payload_json,payload_hash,updated_at) VALUES(?,?,?,?,?) "
                     "ON CONFLICT(task_id) DO UPDATE SET revision=excluded.revision,payload_json=excluded.payload_json, "
                     "payload_hash=excluded.payload_hash,updated_at=excluded.updated_at",
                     (task_id, revision, compact, sha256_json(payload), utc_now()))
    return revision


def capsule(ctrl_or_store: Any, task_id: str) -> dict[str, Any] | None:
    store = _store(ctrl_or_store)
    _ensure(store)
    try:
        row = store.one("SELECT * FROM task_capsules WHERE task_id=?", (task_id,))
    except Exception:
        return None
    if not row:
        return None
    data = json.loads(row["payload_json"])
    return {"task_id": task_id, "revision": row["revision"], "payload": data, "payload_hash": row["payload_hash"]}


def record_repair(ctrl_or_store: Any, task_id: str, *, attempt_id: str, failure_class: str,
                  expected: dict[str, Any], observed: dict[str, Any], hypothesis: str,
                  next_experiment: str, finding_id: str | None = None, diagnosis_key: str | None = None) -> None:
    store = _store(ctrl_or_store)
    _ensure(store)
    with store.tx() as conn:
        conn.execute("INSERT OR IGNORE INTO repair_history(attempt_id,task_id,finding_id,failure_class,expected_json,"
                     "observed_json,hypothesis,next_experiment,diagnosis_key,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                     (attempt_id, task_id, finding_id, failure_class, json.dumps(expected, sort_keys=True),
                      json.dumps(observed, sort_keys=True), hypothesis[:1000], next_experiment[:1000], diagnosis_key, utc_now()))
        # Retain a bounded tail per task while preserving the durable diagnosis ledger as the authority.
        conn.execute("DELETE FROM repair_history WHERE task_id=? AND attempt_id NOT IN (SELECT attempt_id FROM "
                     "repair_history WHERE task_id=? ORDER BY created_at DESC LIMIT ?)", (task_id, task_id, MAX_REPAIR_HISTORY))


def repeat_requires_distinction(ctrl_or_store: Any, task_id: str, *, finding_id: str | None = None,
                                failure_class: str | None = None) -> bool:
    """Require a changed hypothesis/experiment after two same-family attempts."""
    store = _store(ctrl_or_store)
    try:
        rows = store.query("SELECT hypothesis,next_experiment FROM repair_history WHERE task_id=? AND "
                           "(? IS NULL OR finding_id=?) AND (? IS NULL OR failure_class=?) "
                           "ORDER BY created_at DESC LIMIT 2", (task_id, finding_id, finding_id, failure_class, failure_class))
    except Exception:
        return False
    return len(rows) >= 2 and rows[0]["hypothesis"] == rows[1]["hypothesis"] and rows[0]["next_experiment"] == rows[1]["next_experiment"]


def admit(store_or_ctrl: Any, provider: str, account_key: str, *, now: float | None = None,
          cooldown_seconds: float = 30.0, max_active: int = 1) -> tuple[bool, float]:
    """Atomically admit one provider call; return (allowed, retry_at)."""
    store = _store(store_or_ctrl)
    _ensure(store)
    now = time.time() if now is None else now
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM provider_capacity WHERE provider=? AND account_key=?", (provider, account_key)).fetchone()
        if row and row["lease_until"] and row["lease_until"] <= now and row["active_calls"]:
            conn.execute("UPDATE provider_capacity SET active_calls=0 WHERE provider=? AND account_key=?", (provider, account_key))
            row = conn.execute("SELECT * FROM provider_capacity WHERE provider=? AND account_key=?", (provider, account_key)).fetchone()
        if row and row["cooldown_until"] > now:
            return False, float(row["cooldown_until"])
        if row and row["active_calls"] >= max_active:
            return False, now + cooldown_seconds
        conn.execute("INSERT INTO provider_capacity(provider,account_key,active_calls,lease_until,updated_at) VALUES(?,?,1,?,?) "
                     "ON CONFLICT(provider,account_key) DO UPDATE SET active_calls=active_calls+1,lease_until=excluded.lease_until,updated_at=excluded.updated_at",
                     (provider, account_key, now + cooldown_seconds, utc_now()))
    return True, 0.0


def release(store_or_ctrl: Any, provider: str, account_key: str, *, failed_transient: bool = False,
            cooldown_seconds: float = 30.0, now: float | None = None) -> None:
    store = _store(store_or_ctrl)
    _ensure(store)
    now = time.time() if now is None else now
    with store.tx() as conn:
        conn.execute("UPDATE provider_capacity SET active_calls=MAX(0,active_calls-1), lease_until=0, cooldown_until=MAX(cooldown_until, ?), "
                     "generation=generation+1, updated_at=? WHERE provider=? AND account_key=?",
                     (now + cooldown_seconds if failed_transient else 0, utc_now(), provider, account_key))


def record_metrics(ctrl_or_store: Any, task_id: str, *, call_id: str | None = None, known_tokens: int | None = None,
                   external_ops: int = 0, delivered: bool = False, observed: bool = False,
                   user_interventions: int = 0) -> None:
    store = _store(ctrl_or_store)
    _ensure(store)
    with store.tx() as conn:
        conn.execute("INSERT INTO efficiency_metrics(task_id,call_id,known_tokens,unknown_tokens,external_ops,delivered,observed,user_interventions,created_at) "
                     "VALUES(?,?,?,?,?,?,?,?,?)", (task_id, call_id, known_tokens, 0 if known_tokens is not None else 1,
                     external_ops, int(delivered), int(observed), user_interventions, utc_now()))


def metrics(store_or_ctrl: Any, task_id: str) -> dict[str, int | float]:
    store = _store(store_or_ctrl)
    _ensure(store)
    from .budget import usage_total
    call_rows = store.query("SELECT usage_json, usage_known, status, finished_at FROM calls WHERE task_id=?", (task_id,))
    known = sum(usage_total(json.loads(r["usage_json"])) for r in call_rows if r["usage_known"] and r["usage_json"])
    unknown_calls = sum(1 for r in call_rows if not r["usage_known"] and (r["finished_at"] or r["status"] in {"completed", "consumed"}))
    row = store.one("SELECT COALESCE(SUM(attempts),0) attempts FROM external_effects WHERE task_id=?", (task_id,))
    interventions = int(store.one("SELECT COUNT(*) n FROM decisions WHERE task_id=? AND status='answered'", (task_id,))["n"])
    task = store.task(task_id)
    from .outcomes import status as outcome_status
    quality = outcome_status(store, task_id)
    candidate = task.get("candidate_commit")
    receipt = store.one("SELECT COUNT(*) n, COALESCE(SUM(observed),0) observed FROM delivery_receipts "
                        "WHERE task_id=? AND candidate_commit=?", (task_id, candidate or ""))
    delivered = bool(int(receipt["n"]))
    verified_delivered = bool(quality["quality"] == "verified" and delivered)
    observed = quality["delivery"] == "observed"
    return {"known_tokens": known, "unknown_tokens": None if unknown_calls else 0,
            "external_operations": int(row["attempts"]), "delivered": int(delivered),
            "verified_delivered": int(verified_delivered), "observed": int(observed),
            "user_interventions": interventions, "calls": len(call_rows),
            "known_usage_calls": sum(1 for r in call_rows if r["usage_known"]),
            "unknown_usage_calls": unknown_calls, "monetary_cost": None,
            "verified_delivery_yield": int(verified_delivered), "yield_denominator_tasks": 1}
