"""Budget ledger: reservations before calls, reconciliation after, unknown usage stays charged."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from typing import Any

from .policy import Policy
from .store import Store
from .util import utc_now

TOKEN_FIELDS = ("input_tokens", "cached_input_tokens", "cache_creation_input_tokens",
                "cache_read_input_tokens", "output_tokens", "reasoning_tokens")


def usage_total(usage: dict[str, Any]) -> int:
    return int(usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0)
               + usage.get("cache_read_input_tokens", 0) + usage.get("output_tokens", 0)
               + usage.get("reasoning_tokens", 0))


@dataclass
class BudgetState:
    calls_used: int
    calls_limit: int
    tokens_known: int
    tokens_reserved_unknown: int
    tokens_limit: int | None
    unknown_usage_calls: int
    deadline_ts: float
    # Recovery-coordinated tasks only: separate pools and clocks. Legacy tasks leave these at their defaults.
    coordinated: bool = False
    normal_calls_used: int = 0
    normal_calls_limit: int = 0
    reserve_calls_used: int = 0
    reserve_calls_limit: int = 0
    probe_calls: int = 0
    active_seconds: float = 0.0
    active_limit: float = 0.0
    lifetime_seconds: float = 0.0
    lifetime_limit: float = 0.0
    user_wait_seconds: float = 0.0


DEFAULT_LIFETIME_SECONDS = 7 * 24 * 3600.0


def state(store: Store, task: dict[str, Any], policy: Policy, now: float | None = None) -> BudgetState:
    import time

    from .coordinator import enabled, rules

    rows = store.query("SELECT * FROM budget_entries WHERE task_id=? ORDER BY id", (task["task_id"],))
    coordinated = enabled(policy)
    pools = ({r["call_id"]: r["budget_pool"] for r in store.query(
        "SELECT call_id, budget_pool FROM calls WHERE task_id=?", (task["task_id"],))} if coordinated else {})
    reservations = {r["call_id"]: r for r in rows if r["kind"] == "reservation"
                    and pools.get(r["call_id"]) != "probe"}
    usage = {r["call_id"]: r for r in rows if r["kind"] == "usage"}
    grants = [r for r in rows if r["kind"] == "grant"]
    known = unknown_tokens = unknown_calls = 0
    for call_id, reservation in reservations.items():
        entry = usage.get(call_id)
        if entry is not None and entry["usage_known"]:
            known += usage_total(json.loads(entry["usage_json"]))
        else:
            unknown_tokens += reservation["reserved_tokens"]
            unknown_calls += 1
    limits = policy["budget"]
    granted_calls = sum(g["calls"] for g in grants)
    granted_seconds = sum(g["seconds"] for g in grants)
    result = BudgetState(
        calls_used=len(reservations),
        calls_limit=limits["max_calls"] + granted_calls,
        tokens_known=known,
        tokens_reserved_unknown=unknown_tokens,
        tokens_limit=limits["max_tokens"],
        unknown_usage_calls=unknown_calls,
        deadline_ts=task["deadline_ts"] + granted_seconds,
    )
    if not coordinated:
        return result
    block = (policy.data.get("recovery") or {}).get("budget") or {}
    now = time.time() if now is None else now
    result.coordinated = True
    result.normal_calls_limit = int(block.get("normal_calls", limits["max_calls"]))
    result.reserve_calls_limit = rules(policy).reserved_calls + granted_calls
    result.normal_calls_used = sum(1 for c in reservations if pools.get(c, "normal") == "normal")
    result.reserve_calls_used = len(reservations) - result.normal_calls_used
    result.probe_calls = sum(1 for pool in pools.values() if pool == "probe")
    result.calls_limit = result.normal_calls_limit + result.reserve_calls_limit
    result.active_seconds = sum(r["seconds"] for r in rows if r["kind"] == "active")
    result.active_limit = float(block.get("max_active_seconds", limits["max_wall_seconds"])) + granted_seconds
    result.user_wait_seconds = sum(r["seconds"] for r in rows if r["kind"] == "user_wait")
    result.lifetime_seconds = max(0.0, now - task["created_ts"] - result.user_wait_seconds)
    result.lifetime_limit = float(block.get("max_lifetime_seconds", DEFAULT_LIFETIME_SECONDS)) + granted_seconds
    result.deadline_ts = now + max(0.0, result.active_limit - result.active_seconds)
    return result


def pool_for(store: Store, task: dict[str, Any], role: str) -> str:
    """Recovery work draws on capacity reserved at admission, never on the normal allowance or on silent grants."""
    if role in {"recovery_director", "recovery_operator"}:
        return "recovery"
    open_episode = store.one("SELECT 1 AS x FROM recovery_episodes WHERE task_id=? AND status='open' LIMIT 1",
                             (task["task_id"],))
    return "recovery" if open_episode else "normal"


def exhaustion_kind(store: Store, task: dict[str, Any], policy: Policy, now: float,
                    pool: str = "normal") -> tuple[str, str] | None:
    """(kind, precise reason) a new model call may not start, or None.

    Only calls and tokens can run out. Time (active, lifetime, wall clock) is tracked for reports but never stops a
    build: an active-time cap once sent a recovery loop spinning every 10s because the spin itself counted as work.
    """
    s = state(store, task, policy, now)
    if s.coordinated:
        # One allowance for the whole build (2026-11-05, user decision): normal and recovery work draw on the same
        # total, so recovery can no longer run dry while normal calls remain and park the build for a grant again and
        # again (t-20261021-d650f4a7 was granted 8, 6, 10 and 6 calls and still parked). The pools stay as reporting.
        if s.calls_used + 1 > s.calls_limit:
            return "total_calls", (f"call budget exhausted: {s.calls_used} of {s.calls_limit} calls used "
                                   f"({s.normal_calls_used} build/review, {s.reserve_calls_used} recovery)")
    elif s.calls_used + 1 > s.calls_limit:
        return "calls", f"call budget exhausted: {s.calls_used} of {s.calls_limit} calls used"
    reserve = policy["budget"]["reserve_tokens_per_call"]
    if s.tokens_limit is not None and s.tokens_known + s.tokens_reserved_unknown + reserve > s.tokens_limit:
        return "tokens", (f"token budget exhausted: {s.tokens_known} known + {s.tokens_reserved_unknown} reserved for "
                          f"{s.unknown_usage_calls} calls with unknown usage + {reserve} reservation > {s.tokens_limit}")
    return None


def exhaustion(store: Store, task: dict[str, Any], policy: Policy, now: float, pool: str = "normal") -> str | None:
    """Precise reason a new model call may not start, or None."""
    found = exhaustion_kind(store, task, policy, now, pool)
    return found[1] if found else None


def reserve(conn: sqlite3.Connection, task_id: str, call_id: str, role: str, stage: str, tokens: int) -> None:
    conn.execute(
        "INSERT INTO budget_entries(task_id, call_id, kind, role, stage, calls, reserved_tokens, created_at) "
        "VALUES (?,?,?,?,?,?,?,?)", (task_id, call_id, "reservation", role, stage, 1, tokens, utc_now()))


def record_usage(conn: sqlite3.Connection, task_id: str, call_id: str, role: str, stage: str,
                 usage: dict[str, Any] | None, seconds: float, note: str = "") -> None:
    exists = conn.execute("SELECT 1 FROM budget_entries WHERE call_id=? AND kind='usage'", (call_id,)).fetchone()
    if exists:
        return
    conn.execute(
        "INSERT INTO budget_entries(task_id, call_id, kind, role, stage, usage_json, usage_known, seconds, note, "
        "created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (task_id, call_id, "usage", role, stage, json.dumps(usage) if usage is not None else None,
         1 if usage is not None else 0, seconds, note, utc_now()))


def alert_threshold(policy: Policy) -> int | None:
    value = policy["budget"].get("alert_tokens")
    return int(value) if value else None


def check_token_alert(ctrl: Any, task_id: str, *, call_id: str | None, role: str, in_flight: int = 0,
                      threshold: int | None = None) -> bool:
    """Tell the user once per build when its total known tokens (cache reads included, as `state` counts them)
    plus the in-flight call's usage so far reach `budget.alert_tokens`. An alert only: nothing is stopped.
    Idempotent through the event's key, so a retry, a restart or a later call never alerts again. Never raises:
    the call that triggered the check has already happened. Returns True only for the check that alerted."""
    import sys

    try:
        task = ctrl.task(task_id)
        policy = ctrl.policy(task)
        limit = alert_threshold(policy)
        if limit is None:
            return False
        s = state(ctrl.store, task, policy)
        total = s.tokens_known + max(0, in_flight)
        if total < limit:
            return False
        payload = {"tokens": total, "threshold": limit, "calls_used": s.calls_used, "call_id": call_id,
                   "role": role, "model": task["models"].get(role, {}).get("model"), "in_flight": in_flight > 0}
        from .store import add_event

        with ctrl.store.tx() as conn:
            if not add_event(conn, task_id, "token_alert", payload, key=f"token_alert:{task_id}"):
                return False
        if ctrl.config.notify:
            from .notify import notify_token_alert
            notify_token_alert(ctrl, task_id, payload)
        return True
    except Exception as exc:
        print(f"buildctl: token alert check failed for {task_id}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return False


def grant(conn: sqlite3.Connection, task_id: str, calls: int, seconds: float, note: str) -> None:
    conn.execute("INSERT INTO budget_entries(task_id, kind, calls, seconds, note, created_at) VALUES (?,?,?,?,?,?)",
                 (task_id, "grant", calls, seconds, note, utc_now()))


def record_time(conn: sqlite3.Connection, task_id: str, kind: str, seconds: float, note: str = "") -> None:
    """`active`: a worker advanced the task; `user_wait`: the task waited for the user. Neither is a grant."""
    if kind not in {"active", "user_wait"}:
        raise ValueError(kind)
    conn.execute("INSERT INTO budget_entries(task_id, kind, seconds, note, created_at) VALUES (?,?,?,?,?)",
                 (task_id, kind, seconds, note, utc_now()))


def summary(store: Store, task_id: str) -> dict[str, Any]:
    """Per role/stage usage. Unknown usage is reported as unknown, never as zero."""
    calls = store.query("SELECT call_id, role, stage, status, usage_json, usage_known, started_at, finished_at "
                        "FROM calls WHERE task_id=? ORDER BY started_at", (task_id,))
    usage_rows = {r["call_id"]: r for r in store.query(
        "SELECT * FROM budget_entries WHERE task_id=? AND kind='usage'", (task_id,))}
    groups: dict[str, dict[str, Any]] = {}
    for call in calls:
        key = f"{call['role']}/{call['stage']}"
        group = groups.setdefault(key, {"calls": 0, "calls_with_known_usage": 0, "calls_with_unknown_usage": 0,
                                        "seconds": 0.0, "reported_cost_usd_estimate": 0.0,
                                        **{f: 0 for f in TOKEN_FIELDS}})
        group["calls"] += 1
        entry = usage_rows.get(call["call_id"])
        if entry is not None:
            group["seconds"] += entry["seconds"]
        if entry is not None and entry["usage_known"]:
            data = json.loads(entry["usage_json"])
            group["calls_with_known_usage"] += 1
            for f in TOKEN_FIELDS:
                group[f] += int(data.get(f, 0))
            group["reported_cost_usd_estimate"] += float(data.get("cost_usd_reported") or 0.0)
        else:
            group["calls_with_unknown_usage"] += 1
    return groups
