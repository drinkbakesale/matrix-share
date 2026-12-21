"""Shadow job execution: leased, idempotent, bounded, and never awaited by production.

A job is one (decision, provider, revision) invocation row. A worker leases a pending job, runs the provider against
the frozen request under a deadline enforced from outside the provider, and completes the row only while it still
holds the lease, so a late or duplicate result can never replace a completed one or attach elsewhere. A lease that
expires (a crashed worker, a hung call) becomes an `uncertain` attempt; the job retries until max_attempts, and every
attempt is recorded without adding a decision. Pending jobs older than queue_ttl_seconds expire visibly.

One provider call may hang past its deadline: its thread is abandoned (daemon) and that provider is skipped until the
thread ends, so at most one stray thread exists per provider and the other provider keeps working.

What a provider is shown is the decision's brief (briefs.py), rendered from the frozen raw state when the job runs, then
admitted against the provider's declared input limit (providers.admit). The complete request (question, ordered
actions, node version, visible completeness, brief) is frozen as an object and bound to the invocation BEFORE the
provider is called; a retry after a crash reuses that first snapshot, so a later change to NODES or the renderer never
alters what an invocation is recorded (and exported) as having been asked. A brief gap or an over-limit request completes
the job with that status and records an attributable capture gap; no call is made. An ineligible Claude Code view
(empty, or without the user's request: eligibility.py) is checked before both paths, so a snapshot frozen before v3
is never sent either. Each completed job records the
projection it was shown (brief fingerprint and object), the node version of the question and the input bound.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import uuid
from typing import Any

from ..util import BuildctlError
from .briefs import OVER_BUDGET, BriefGap, render_brief
from .config import DEFAULT_BRIEF_MAX_TOKENS, ProviderConfig, ShadowConfig
from .eligibility import VIEW_GAPS, decision_gap
from .protocol import INPUT_GAP_STATUSES, NODES, DecisionRequest, build_request, visible_completeness
from .providers import ProviderResult, make_provider
from .store import ShadowStore

log = logging.getLogger("buildctl.shadow")
_HUNG: dict[tuple[str, str], threading.Thread] = {}
_THREADS: dict[str, "_Runtime"] = {}
_THREAD_LOCK = threading.Lock()


def prepare(store: ShadowStore, decision: dict[str, Any], budget: int = DEFAULT_BRIEF_MAX_TOKENS
            ) -> tuple[DecisionRequest | None, dict[str, Any]]:
    """(request, brief) for a decision: the request is built from the admitted brief, never from the raw state.
    (None, brief) when there is no brief: brief["status_code"] says which unit status that is."""
    node = NODES[decision["decision_class"]]
    try:
        raw = store.get(decision["state_hash"]).decode()
    except (OSError, BuildctlError, UnicodeDecodeError) as exc:
        return None, {"status": "gap", "status_code": "source_expired", "reason": "source_expired",
                      "detail": f"frozen state unavailable: {type(exc).__name__}", "fingerprint": None, "text": ""}
    try:
        brief = render_brief(decision["decision_class"], raw, budget_tokens=budget)
    except Exception as exc:  # noqa: BLE001 - a broken renderer is a recorded gap, never a crash or a raw fallback
        brief = {"status": "gap", "reason": "renderer_error", "detail": type(exc).__name__, "fingerprint": None,
                 "text": ""}
    if brief["status"] != "ok":
        brief["status_code"] = (brief["reason"] if brief["reason"] in (OVER_BUDGET, *VIEW_GAPS)
                                else "brief_unavailable")
        return None, brief
    request = build_request(node, brief["text"], visible_completeness(node, json.loads(decision["completeness_json"])))
    return request, brief


def request_for(store: ShadowStore, decision: dict[str, Any], budget: int = DEFAULT_BRIEF_MAX_TOKENS
                ) -> DecisionRequest:
    """What a provider is shown for this decision. Raises BriefGap when no brief can be admitted."""
    request, brief = prepare(store, decision, budget)
    if request is None:
        raise BriefGap(brief["reason"], brief.get("detail", ""))
    return request


REQUEST_SNAPSHOT_SCHEMA = 1


def snapshot(request: DecisionRequest, brief: dict[str, Any]) -> dict[str, Any]:
    return {"schema": REQUEST_SNAPSHOT_SCHEMA, "request": request.as_dict(), "brief_fingerprint": brief["fingerprint"]}


def from_snapshot(store: ShadowStore, digest: str) -> tuple[DecisionRequest, dict[str, Any]]:
    snap = store.get_json(digest)
    request = DecisionRequest(**snap["request"])
    return request, {"status": "ok", "text": request.state, "fingerprint": snap["brief_fingerprint"], "reason": ""}


def provenance(store: ShadowStore, decision: dict[str, Any], brief: dict[str, Any], provider: ProviderConfig,
               result: ProviderResult, request: DecisionRequest | None = None) -> dict[str, Any]:
    return {"brief_fingerprint": brief.get("fingerprint"),
            "request_node_version": request.node_version if request is not None else None,
            "brief_hash": store.put(brief["text"].encode()) if brief.get("status") == "ok" else None,
            "input_bound": result.input_bound,
            "admission_json": json.dumps(provider.admission(), sort_keys=True)}


def expire_and_reclaim(store: ShadowStore, cfg: ShadowConfig, now: float | None = None) -> dict[str, int]:
    now = now or time.time()
    counts = {"expired": 0, "reclaimed": 0, "uncertain": 0}
    with store.tx() as conn:
        counts["expired"] = conn.execute(
            "UPDATE invocations SET status='expired', error='queue_ttl: no worker consumed it in time', "
            "finished_ts=? WHERE status='pending' AND enqueued_ts < ?", (now, now - cfg.queue_ttl_seconds)).rowcount
        for row in conn.execute("SELECT id, attempts, lease_owner FROM invocations WHERE status='leased' AND "
                                "lease_expires < ?", (now,)).fetchall():
            conn.execute("UPDATE invocation_attempts SET status='uncertain', finished_ts=?, detail=? WHERE "
                         "invocation_id=? AND attempt=? AND status='running'",
                         (now, "lease expired before a result was recorded", row["id"], row["attempts"]))
            final = row["attempts"] >= cfg.max_attempts
            conn.execute("UPDATE invocations SET status=?, lease_owner=NULL, lease_expires=NULL, error=? WHERE id=?",
                         ("uncertain" if final else "pending",
                          "attempts exhausted with uncertain outcomes" if final else "retry after uncertain attempt",
                          row["id"]))
            counts["uncertain" if final else "reclaimed"] += 1
    return counts


def lease(store: ShadowStore, cfg: ShadowConfig, provider: ProviderConfig, owner: str) -> dict[str, Any] | None:
    now = time.time()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM invocations WHERE provider=? AND model_revision=? AND status='pending' "
                           "ORDER BY enqueued_ts, id LIMIT 1", (provider.name, provider.revision)).fetchone()
        if row is None:
            return None
        attempt = row["attempts"] + 1
        conn.execute("UPDATE invocations SET status='leased', attempts=?, lease_owner=?, lease_expires=?, "
                     "started_ts=COALESCE(started_ts, ?) WHERE id=? AND status='pending'",
                     (attempt, owner, now + cfg.lease_seconds, now, row["id"]))
        conn.execute("INSERT OR REPLACE INTO invocation_attempts(invocation_id, attempt, status, lease_owner, "
                     "started_ts) VALUES (?,?,?,?,?)", (row["id"], attempt, "running", owner, now))
        return {**row, "attempts": attempt, "lease_owner": owner, "started_ts": row["started_ts"] or now}


def complete(store: ShadowStore, job: dict[str, Any], result: ProviderResult, service_ms: float,
             prov: dict[str, Any] | None = None) -> bool:
    """Record a result only while still holding the lease. Returns False for a late/duplicate result."""
    now = time.time()
    response = result.response or {}
    raw_hash = store.put(result.raw) if result.raw else None
    cost = result.usage.get("cost_usd") if isinstance(result.usage, dict) and isinstance(
        result.usage.get("cost_usd"), (int, float)) else None
    with store.tx() as conn:
        updated = conn.execute(
            "UPDATE invocations SET status=?, finished_ts=?, queue_ms=?, service_ms=?, end_to_end_ms=?, choice=?, "
            "confidence=?, probabilities_json=?, abstain=?, raw_hash=?, reported_model=?, error=?, usage_json=?, "
            "cost=?, result_json=?, lease_owner=NULL, lease_expires=NULL WHERE id=? AND status='leased' AND "
            "lease_owner=? AND attempts=?",
            (result.status if not response.get("abstain") else "abstained", now,
             (job["started_ts"] - job["enqueued_ts"]) * 1000 if job.get("started_ts") else None, service_ms,
             (now - job["enqueued_ts"]) * 1000, response.get("choice"), response.get("confidence"),
             json.dumps(response["probabilities"]) if response.get("probabilities") else None,
             1 if response.get("abstain") else 0, raw_hash, result.reported_model, result.error[:2000] or None,
             json.dumps(result.usage) if result.usage is not None else None, cost,
             json.dumps({**response, "truncated": result.truncated, **result.extra}, default=str),
             job["id"], job["lease_owner"], job["attempts"])).rowcount
        conn.execute("UPDATE invocation_attempts SET status=?, finished_ts=?, detail=? WHERE invocation_id=? AND "
                     "attempt=?", (result.status if updated else "late_ignored", now, result.error[:500] or None,
                                   job["id"], job["attempts"]))
        if updated and prov:
            conn.execute("UPDATE invocations SET brief_fingerprint=?, request_node_version=?, brief_hash=?, "
                         "input_bound=?, admission_json=? WHERE id=?",
                         (prov["brief_fingerprint"], prov["request_node_version"], prov["brief_hash"],
                          prov["input_bound"], prov["admission_json"], job["id"]))
    return bool(updated)


def _guarded(provider: Any, request: Any, deadline: float, max_bytes: int,
             key: tuple[str, str]) -> tuple[ProviderResult, float]:
    box: dict[str, Any] = {}

    def run() -> None:
        started = time.perf_counter()
        try:
            box["result"] = provider.decide(request, deadline, max_bytes)
        except Exception as exc:  # noqa: BLE001 - a throwing provider is a recorded status
            box["result"] = ProviderResult("transport_error", error=f"provider raised {type(exc).__name__}: "
                                                                    f"{str(exc)[:500]}")
        box["ms"] = (time.perf_counter() - started) * 1000

    thread = threading.Thread(target=run, name=f"shadow-call-{key[0]}", daemon=True)
    started = time.perf_counter()
    thread.start()
    thread.join(deadline)
    if thread.is_alive():
        _HUNG[key] = thread  # abandoned, never joined; this provider is skipped until it ends
        return ProviderResult("timeout", error=f"no result within {deadline}s"), (time.perf_counter() - started) * 1000
    return box["result"], box["ms"]


def run_one(store: ShadowStore, cfg: ShadowConfig, provider_cfg: ProviderConfig, owner: str) -> bool:
    key = (provider_cfg.name, provider_cfg.revision)
    hung = _HUNG.get(key)
    if hung is not None:
        if hung.is_alive():
            return False
        _HUNG.pop(key, None)
    job = lease(store, cfg, provider_cfg, owner)
    if job is None:
        return False
    decision = store.one("SELECT * FROM decisions WHERE decision_id=?", (job["decision_id"],))
    if decision is None:
        complete(store, job, ProviderResult("invalid", error="decision row missing"), 0.0)
        return True
    gap = decision_gap(store, decision)
    if gap is not None:
        # An ineligible view (eligibility.py) is never shown, including through a request snapshot frozen before v3:
        # the job completes as an attributable input gap and no provider is called.
        result = ProviderResult(gap[0], error=f"{gap[0]}: {gap[1]}")
        empty = {"status": "gap", "fingerprint": None, "text": ""}
        if complete(store, job, result, 0.0, provenance(store, decision, empty, provider_cfg, result)):
            store.gap(f"{gap[0]}: provider {provider_cfg.name}@{provider_cfg.revision}: {gap[1][:300]}",
                      decision["source_key"], decision["decision_class"])
        return True
    if job.get("request_hash"):  # a retry: the first attempt's frozen request is what this invocation asks
        request, brief = from_snapshot(store, job["request_hash"])
    else:
        request, brief = prepare(store, decision, cfg.brief_max_tokens)
        if request is not None:
            digest = store.put_json(snapshot(request, brief))
            with store.tx() as conn:  # bound before the provider is called
                conn.execute("UPDATE invocations SET request_hash=? WHERE id=? AND status='leased' AND lease_owner=? "
                             "AND attempts=? AND request_hash IS NULL",
                             (digest, job["id"], job["lease_owner"], job["attempts"]))
    if request is None:
        result, ms = ProviderResult(brief["status_code"], error=f"{brief['reason']}: {brief.get('detail', '')}"), 0.0
    else:
        result, ms = _guarded(make_provider(provider_cfg), request, provider_cfg.deadline_seconds,
                              cfg.max_response_bytes, key)
    if complete(store, job, result, ms, provenance(store, decision, brief, provider_cfg, result, request)) and \
            result.status in INPUT_GAP_STATUSES:
        store.gap(f"{result.status}: provider {provider_cfg.name}@{provider_cfg.revision}: {result.error[:300]}",
                  decision["source_key"], decision["decision_class"])
    return True


def drain(store: ShadowStore, cfg: ShadowConfig, max_jobs: int | None = None,
          providers: list[str] | None = None, stop: threading.Event | None = None) -> dict[str, Any]:
    owner = f"{os.getpid()}:{uuid.uuid4().hex[:8]}"
    summary: dict[str, Any] = {**expire_and_reclaim(store, cfg), "completed": 0}
    # Only live providers serve the live queue; an offline-only (e.g. hosted) provider never drains it.
    selected = [p for p in cfg.live_providers if providers is None or p.name in providers]
    while max_jobs is None or summary["completed"] < max_jobs:
        if stop is not None and stop.is_set():
            break
        progressed = False
        for provider in selected:  # round-robin: one provider's failures never starve the other
            if max_jobs is not None and summary["completed"] >= max_jobs:
                break
            if run_one(store, cfg, provider, owner):
                summary["completed"] += 1
                progressed = True
        if not progressed:
            break
    return summary


class _Runtime:
    """One daemon thread per provider per sidecar in this process, so a slow or hung provider never delays another.
    Production only sets an event; it never joins these threads."""

    def __init__(self, store: ShadowStore, cfg: ShadowConfig):
        self.store, self.cfg = store, cfg
        self.wake, self.stop = threading.Event(), threading.Event()
        self.threads = [threading.Thread(target=self.loop, args=(p.name,), name="buildctl-shadow-worker",
                                         daemon=True) for p in cfg.live_providers]
        for thread in self.threads:
            thread.start()

    def alive(self) -> bool:
        return all(t.is_alive() for t in self.threads)

    def loop(self, provider: str) -> None:
        try:
            while not self.stop.is_set():
                self.wake.wait(0.5)
                try:
                    drain(self.store, self.cfg, providers=[provider], stop=self.stop)
                except Exception as exc:  # noqa: BLE001
                    log.warning("shadow worker iteration failed for %s: %s", provider, exc)
        finally:
            self.store.close()  # this thread's own connection (ShadowStore connections are per thread)


def ensure_thread(ctrl: Any, cfg: ShadowConfig) -> None:
    from .capture import store_for

    store = store_for(ctrl, cfg)
    with _THREAD_LOCK:
        runtime = _THREADS.get(str(store.root))
        if runtime is None or not runtime.alive():
            runtime = _THREADS[str(store.root)] = _Runtime(store, cfg)
    runtime.wake.set()
    runtime.wake.clear()


def stop_threads() -> None:
    """Signal background workers to stop. Does not wait for in-flight provider calls (no full join)."""
    with _THREAD_LOCK:
        for runtime in _THREADS.values():
            runtime.stop.set()
            runtime.wake.set()
        _THREADS.clear()
