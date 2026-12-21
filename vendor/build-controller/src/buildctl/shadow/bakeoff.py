"""Offline bake-off: replay stored real decisions, as briefs, through chosen providers in an isolated, resumable run.

A run is frozen when it is created: its manifest lists the ordered source decisions (with their state hashes), the
selection rule and cutoff, every provider's immutable identity and admission rule, the node versions and the brief
budget/fingerprints. Units (source x provider) live in `offline_units`, never in the live `invocations` queue, so a
live worker cannot consume them and a bake-off cannot overwrite or skip a live result. Re-running the same run id with
the same manifest resumes it (terminal units are never repeated); the same run id with anything different is refused
before any call. Labels are joined from the source decisions at report time; they never enter a request.

Execution leases one unit at a time, commits a result only while holding the lease (so two runners cannot both commit
a unit), and retries a unit whose lease expired (a crash after dispatch) up to max_attempts, then marks it uncertain.
The same stable idempotency key is sent on every attempt of a unit (servers that deduplicate can recognise a retry);
results are persisted exactly once, but a remote call made before a crash may have been billed: exactly-once billing
is not claimed. A stop request (SIGTERM in the CLI) stops scheduling, releases an in-flight unit as an uncertain
attempt without waiting for it, and returns `interrupted`; the CLI then exits 75.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from typing import Any

from ..util import BuildctlError, utc_now
from . import labels as labels_mod
from .briefs import OVER_BUDGET, TEMPLATES, fingerprint, render_brief
from .config import ProviderConfig, ShadowConfig
from .eligibility import VIEW_GAPS, decision_gap
from .protocol import INPUT_GAP_STATUSES, NODES, PROBABILITY_ROUNDING, build_request, visible_completeness
from .providers import ProviderResult, make_provider
from .request_recovery import METHOD as RECOVERY_METHOD
from .store import ShadowStore

_RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
POLL_SECONDS = 0.05


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


def select_sources(store: ShadowStore, classes: list[str] | None, include_backfill: bool,
                   until_ts: float) -> list[dict[str, Any]]:
    """Eligible stored decisions, in source order. Never synthetic, never another offline run's derivatives;
    backfilled rows only when asked for."""
    # a legacy Claude Code capture whose request was proven later (request_recovery) is rendered from its recovered
    # state; the unit records that hash, so the run says exactly what was shown. The decision row is never edited.
    rows = store.query("SELECT d.decision_id, COALESCE(r.state_hash, d.state_hash) AS state_hash, d.decision_class, "
                       "d.cohort FROM decisions d LEFT JOIN cc_request_recoveries r ON r.decision_id = d.decision_id "
                       "AND r.status = 'recovered' WHERE d.synthetic=0 AND d.captured_ts <= ? "
                       "ORDER BY d.captured_ts, d.decision_id", (until_ts,))
    out = []
    for r in rows:
        offline = r["cohort"].startswith("offline/")
        backfill = r["cohort"].startswith("offline/backfill/")
        if offline and not (include_backfill and backfill):
            continue
        if classes and r["decision_class"] not in classes:
            continue
        out.append(r)
    return out


def _requested(cfg: ShadowConfig, run_id: str, providers: list[ProviderConfig], classes: list[str] | None,
               include_backfill: bool, until: str | None) -> dict[str, Any]:
    wanted = sorted(set(classes)) if classes else sorted(NODES)
    return {"run_id": run_id, "origin": "bakeoff", "classes": sorted(set(classes)) if classes else "all",
            "include_backfill": include_backfill, "until": until,
            "providers": [{**p.identity(), "admission": p.admission()} for p in providers],
            "node_versions": {c: NODES[c].version for c in wanted},
            "brief": {"budget": cfg.brief_max_tokens, "count_method": "utf8_bytes",
                      "fingerprints": {c: fingerprint(c, cfg.brief_max_tokens) for c in wanted}},
            # v3: the semantics a run is evaluated under; any difference refuses a resume (a new run id is needed)
            "semantics": {"templates": {c: TEMPLATES.get(c) for c in wanted},
                          "cc_projection": cc_projection(),
                          "label_versions": {c: labels_mod.LABEL_VERSIONS.get(c, labels_mod.CONTROLLER_LABEL)
                                             for c in wanted},
                          "review_facts_version": 2, "eligibility": "shadow-v3",
                          "cc_request_recovery": RECOVERY_METHOD,
                          "probability_rounding": PROBABILITY_ROUNDING}}


def cc_projection() -> str:
    from .claude_code import PROJECTION

    return PROJECTION


def _manifest_hash(manifest: dict[str, Any]) -> str:
    return "sha256:" + hashlib.sha256(_canonical(manifest).encode()).hexdigest()


def _until_ts(until: str | None) -> float:
    if until is None:
        return time.time()
    try:
        from datetime import datetime

        return datetime.fromisoformat(until.replace("Z", "+00:00")).timestamp()
    except ValueError as exc:
        raise BuildctlError(f"--until must be an ISO timestamp, got {until!r}") from exc


def create_or_resume(store: ShadowStore, cfg: ShadowConfig, run_id: str, provider_names: list[str],
                     classes: list[str] | None = None, include_backfill: bool = False,
                     until: str | None = None) -> dict[str, Any]:
    """Freeze a new run, or verify that an existing run id has exactly this manifest. Returns the manifest."""
    if not _RUN_ID.match(run_id or ""):
        raise BuildctlError(f"invalid run id {run_id!r} (letters, digits, '.', '_', '-'; at most 64)")
    if not provider_names:
        raise BuildctlError("name at least one --provider")
    if len(set(provider_names)) != len(provider_names):
        raise BuildctlError("a provider is named twice")
    for c in classes or []:
        if c not in NODES:
            raise BuildctlError(f"unknown decision class {c!r}")
    providers = [cfg.provider(n) for n in provider_names]
    requested = _requested(cfg, run_id, providers, classes, include_backfill, until)
    existing = store.one("SELECT * FROM offline_runs WHERE run_id=?", (run_id,))
    if existing is not None:
        manifest = json.loads(existing["manifest_json"])
        frozen = {k: v for k, v in manifest.items() if k not in ("sources", "cutoff_ts", "created_at")}
        if _canonical(frozen) != _canonical(requested):
            changed = sorted(k for k in set(frozen) | set(requested) if frozen.get(k) != requested.get(k))
            raise BuildctlError(f"run {run_id} already exists with a different manifest (differs in: "
                                f"{', '.join(changed)}); a changed provider, revision, budget, selection or "
                                f"version needs a new run id")
        return manifest
    cutoff = _until_ts(until)
    sources = select_sources(store, classes, include_backfill, cutoff)
    # each source's effective label, frozen now: a later relabel never changes this run's score
    revs = labels_mod.revisions(store)
    frozen: dict[str, tuple[Any, Any, str]] = {}
    projections: dict[str, str] = {}
    for s in sources:
        decision = store.one("SELECT * FROM decisions WHERE decision_id=?", (s["decision_id"],))
        effective = labels_mod.effective_label(decision, revs)
        frozen[s["decision_id"]] = (effective["label_version"], effective["choice"],
                                    f"excluded: {effective['excluded']}" if effective["excluded"]
                                    else (effective["status"] or "unobserved"))
        projections[s["decision_id"]] = decision.get("template_fingerprint") or "unknown"
    # per source: [decision, state hash, label version, label choice, label status, the source's capture projection]
    manifest = {**requested, "cutoff_ts": cutoff, "created_at": utc_now(),
                "sources": [[s["decision_id"], s["state_hash"], *frozen[s["decision_id"]],
                             projections[s["decision_id"]]] for s in sources]}
    digest = _manifest_hash(manifest)
    with store.tx() as conn:
        if conn.execute("SELECT 1 FROM offline_runs WHERE run_id=?", (run_id,)).fetchone():
            raise BuildctlError(f"run {run_id} was created concurrently; rerun to resume it")
        conn.execute("INSERT INTO offline_runs(run_id, manifest_hash, manifest_json, origin, created_at) "
                     "VALUES (?,?,?,?,?)", (run_id, digest, _canonical(manifest), "bakeoff", utc_now()))
        for ordinal, s in enumerate(sources):
            for p in providers:
                fp = requested["brief"]["fingerprints"][s["decision_class"]]
                key = hashlib.sha256(_canonical([run_id, s["decision_id"], p.name, p.revision, fp]).encode())
                version, choice, status = frozen[s["decision_id"]]
                conn.execute(
                    "INSERT INTO offline_units(run_id, ordinal, source_decision_id, source_state_hash, "
                    "decision_class, source_cohort, provider, model, model_revision, brief_fingerprint, "
                    "request_node_version, idempotency_key, status, label_version, label_choice, label_status) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (run_id, ordinal, s["decision_id"], s["state_hash"], s["decision_class"], s["cohort"], p.name,
                     p.model, p.revision, fp, NODES[s["decision_class"]].version, "bko-" + key.hexdigest()[:32],
                     "pending", version, choice, status))
    store.put(_canonical(manifest).encode())
    return manifest


def reclaim(store: ShadowStore, cfg: ShadowConfig, run_id: str, now: float | None = None) -> dict[str, int]:
    """Leased units whose lease expired (a runner died after dispatch): retry, or uncertain after max_attempts."""
    now = now or time.time()
    counts = {"reclaimed": 0, "uncertain": 0}
    with store.tx() as conn:
        for row in conn.execute("SELECT id, attempts FROM offline_units WHERE run_id=? AND status='leased' AND "
                                "lease_expires < ?", (run_id, now)).fetchall():
            conn.execute("UPDATE offline_attempts SET status='uncertain', finished_ts=?, detail=? WHERE unit_id=? "
                         "AND attempt=? AND status='running'",
                         (now, "lease expired before a result was recorded", row["id"], row["attempts"]))
            final = row["attempts"] >= cfg.max_attempts
            conn.execute("UPDATE offline_units SET status=?, lease_owner=NULL, lease_expires=NULL, error=? WHERE id=?",
                         ("uncertain" if final else "pending",
                          "attempts exhausted with uncertain outcomes" if final else "retry after uncertain attempt",
                          row["id"]))
            counts["uncertain" if final else "reclaimed"] += 1
    return counts


def lease_unit(store: ShadowStore, cfg: ShadowConfig, run_id: str, owner: str, providers: list[str],
               lease_seconds: float) -> dict[str, Any] | None:
    now = time.time()
    marks = ",".join("?" * len(providers))
    with store.tx() as conn:
        # a unit whose attempts are spent (interrupted or uncertain every time) is terminal, never dispatched again
        conn.execute("UPDATE offline_units SET status='uncertain', error='attempts exhausted with uncertain outcomes' "
                     "WHERE run_id=? AND status='pending' AND attempts >= ?", (run_id, cfg.max_attempts))
        row = conn.execute(f"SELECT * FROM offline_units WHERE run_id=? AND status='pending' AND attempts < ? AND "
                           f"provider IN ({marks}) ORDER BY ordinal, id LIMIT 1",
                           (run_id, cfg.max_attempts, *providers)).fetchone()
        if row is None:
            return None
        attempt = row["attempts"] + 1
        updated = conn.execute("UPDATE offline_units SET status='leased', attempts=?, lease_owner=?, lease_expires=?, "
                               "started_ts=COALESCE(started_ts, ?) WHERE id=? AND status='pending'",
                               (attempt, owner, now + lease_seconds, now, row["id"])).rowcount
        if not updated:
            return None
        conn.execute("INSERT OR REPLACE INTO offline_attempts(unit_id, attempt, status, lease_owner, started_ts) "
                     "VALUES (?,?,?,?,?)", (row["id"], attempt, "running", owner, now))
        return {**row, "attempts": attempt, "lease_owner": owner}


def complete_unit(store: ShadowStore, unit: dict[str, Any], result: ProviderResult, service_ms: float,
                  brief_hash: str | None) -> bool:
    """Commit only while holding the lease (one terminal result per unit); False for a late or duplicate result."""
    now = time.time()
    response = result.response or {}
    raw_hash = store.put(result.raw) if result.raw else None
    status = "abstained" if response.get("abstain") else result.status
    with store.tx() as conn:
        updated = conn.execute(
            "UPDATE offline_units SET status=?, finished_ts=?, service_ms=?, choice=?, confidence=?, "
            "probabilities_json=?, abstain=?, raw_hash=?, brief_hash=?, input_bound=?, reported_model=?, error=?, "
            "usage_json=?, result_json=?, lease_owner=NULL, lease_expires=NULL WHERE id=? AND status='leased' AND "
            "lease_owner=? AND attempts=?",
            (status, now, service_ms, response.get("choice"), response.get("confidence"),
             json.dumps(response["probabilities"]) if response.get("probabilities") else None,
             1 if response.get("abstain") else 0, raw_hash, brief_hash, result.input_bound, result.reported_model,
             result.error[:2000] or None, json.dumps(result.usage) if result.usage is not None else None,
             json.dumps({**response, "truncated": result.truncated, **result.extra}, default=str),
             unit["id"], unit["lease_owner"], unit["attempts"])).rowcount
        # only the attempt this caller actually held is updated; a stranger's late result touches nothing
        conn.execute("UPDATE offline_attempts SET status=?, finished_ts=?, detail=? WHERE unit_id=? AND attempt=? "
                     "AND lease_owner=?", (status if updated else "late_ignored", now, result.error[:500] or None,
                                           unit["id"], unit["attempts"], unit["lease_owner"]))
    return bool(updated)


def release_uncertain(store: ShadowStore, cfg: ShadowConfig, unit: dict[str, Any], detail: str) -> None:
    """An interrupted in-flight unit: its attempt is uncertain; the unit returns to pending while attempts remain,
    otherwise it is terminal `uncertain` (the same cap as a crashed runner's expired lease)."""
    now = time.time()
    final = unit["attempts"] >= cfg.max_attempts
    with store.tx() as conn:
        conn.execute("UPDATE offline_attempts SET status='uncertain', finished_ts=?, detail=? WHERE unit_id=? AND "
                     "attempt=? AND status='running'", (now, detail, unit["id"], unit["attempts"]))
        conn.execute("UPDATE offline_units SET status=?, lease_owner=NULL, lease_expires=NULL, error=? "
                     "WHERE id=? AND status='leased' AND lease_owner=? AND attempts=?",
                     ("uncertain" if final else "pending",
                      f"{detail}; attempts exhausted" if final else detail, unit["id"], unit["lease_owner"],
                      unit["attempts"]))


def _input(store: ShadowStore, cfg: ShadowConfig, unit: dict[str, Any]) -> tuple[Any, dict[str, Any] | None, str]:
    """(request, brief, gap status). The frozen source state hash from the manifest is what is rendered."""
    decision = store.one("SELECT * FROM decisions WHERE decision_id=?", (unit["source_decision_id"],))
    try:
        raw = store.get(unit["source_state_hash"]).decode()
    except (OSError, BuildctlError, UnicodeDecodeError):
        raw = None
    if decision is None or raw is None:
        return None, None, "source_expired"
    try:
        brief = render_brief(unit["decision_class"], raw, budget_tokens=cfg.brief_max_tokens)
    except Exception as exc:  # noqa: BLE001 - a broken renderer is a recorded gap, never a raw fallback
        brief = {"status": "gap", "reason": "renderer_error", "detail": type(exc).__name__, "text": ""}
    if brief["status"] != "ok":
        return None, brief, (brief["reason"] if brief["reason"] in (OVER_BUDGET, *VIEW_GAPS)
                             else "brief_unavailable")
    if brief["fingerprint"] != unit["brief_fingerprint"]:
        raise BuildctlError(f"unit {unit['id']}: projection {brief['fingerprint']} differs from the frozen "
                            f"{unit['brief_fingerprint']}; start a new run")
    node = NODES[unit["decision_class"]]
    request = build_request(node, brief["text"], visible_completeness(node, json.loads(decision["completeness_json"])))
    return request, brief, ""


def run(store: ShadowStore, cfg: ShadowConfig, run_id: str, *, providers: list[str] | None = None,
        stop: threading.Event | None = None, max_units: int | None = None, owner: str | None = None) -> dict[str, Any]:
    """Execute pending units of a frozen run. Returns a summary; `interrupted` when stopped with work left."""
    stop = stop or threading.Event()
    owner = owner or f"bakeoff:{threading.get_ident()}:{time.time_ns()}"
    manifest_row = store.one("SELECT manifest_json FROM offline_runs WHERE run_id=?", (run_id,))
    if manifest_row is None:
        raise BuildctlError(f"no offline run {run_id}")
    names = [p["provider"] for p in json.loads(manifest_row["manifest_json"])["providers"]]
    names = [n for n in names if providers is None or n in providers]
    configs = {n: cfg.provider(n) for n in names}
    summary: dict[str, Any] = {"run_id": run_id, **reclaim(store, cfg, run_id), "completed": 0, "interrupted": False}
    while names and (max_units is None or summary["completed"] < max_units):
        if stop.is_set():
            summary["interrupted"] = True
            break
        lease_for = max(configs[n].deadline_seconds for n in names) + cfg.lease_seconds
        unit = lease_unit(store, cfg, run_id, owner, names, lease_for)
        if unit is None:
            break
        pcfg = configs[unit["provider"]]
        source = store.one("SELECT * FROM decisions WHERE decision_id=?", (unit["source_decision_id"],))
        view_gap = decision_gap(store, {"decision_class": unit["decision_class"],
                                        "state_hash": unit["source_state_hash"]}) if source is not None else None
        if view_gap is not None:  # checked before a retry's snapshot too: an ineligible view is never sent
            request, brief, gap = None, {"reason": view_gap[0], "detail": view_gap[1], "text": ""}, view_gap[0]
        elif unit.get("request_hash"):  # a retry reuses the first attempt's frozen request
            from .worker import from_snapshot

            request, brief = from_snapshot(store, unit["request_hash"])
            gap = ""
        else:
            request, brief, gap = _input(store, cfg, unit)
            if request is not None:
                from .worker import snapshot

                digest = store.put_json(snapshot(request, brief))
                with store.tx() as conn:  # bound before the provider is called
                    conn.execute("UPDATE offline_units SET request_hash=? WHERE id=? AND status='leased' AND "
                                 "lease_owner=? AND attempts=? AND request_hash IS NULL",
                                 (digest, unit["id"], unit["lease_owner"], unit["attempts"]))
        if request is None:
            result, ms = ProviderResult(gap, error=gap if brief is None else f"{brief['reason']}: {brief['detail']}"), 0.0
        else:
            outcome = _call(make_provider(pcfg), request, pcfg, cfg.max_response_bytes, unit["idempotency_key"], stop)
            if outcome is None:  # stopped while in flight: never wait for it
                release_uncertain(store, cfg, unit, "interrupted by a stop request while in flight")
                summary["interrupted"] = True
                break
            result, ms = outcome
        brief_hash = store.put(brief["text"].encode()) if brief and brief.get("status") == "ok" else None
        if complete_unit(store, unit, result, ms, brief_hash):
            summary["completed"] += 1
            if result.status in INPUT_GAP_STATUSES:
                store.gap(f"{result.status}: offline run {run_id}, provider {pcfg.name}@{pcfg.revision}: "
                          f"{result.error[:300]}", f"offline:{run_id}:{unit['source_decision_id']}",
                          unit["decision_class"])
    counts = store.query("SELECT status, COUNT(*) AS n FROM offline_units WHERE run_id=? GROUP BY status", (run_id,))
    summary["status_counts"] = {r["status"]: r["n"] for r in counts}
    summary["remaining"] = sum(r["n"] for r in counts if r["status"] in ("pending", "leased"))
    if summary["remaining"] and stop.is_set():
        summary["interrupted"] = True
    return summary


def _call(provider: Any, request: Any, pcfg: ProviderConfig, max_bytes: int, key: str,
          stop: threading.Event) -> tuple[ProviderResult, float] | None:
    """The provider call on a daemon thread under the provider deadline; None when a stop arrives first."""
    box: dict[str, Any] = {}

    def target() -> None:
        started = time.perf_counter()
        try:
            box["result"] = provider.decide(request, pcfg.deadline_seconds, max_bytes, request_id=key)
        except Exception as exc:  # noqa: BLE001 - a throwing provider is a recorded status
            box["result"] = ProviderResult("transport_error", error=f"provider raised {type(exc).__name__}: "
                                                                    f"{str(exc)[:500]}")
        box["ms"] = (time.perf_counter() - started) * 1000

    thread = threading.Thread(target=target, name=f"shadow-bakeoff-{pcfg.name}", daemon=True)
    started = time.perf_counter()
    thread.start()
    deadline = time.monotonic() + pcfg.deadline_seconds
    while thread.is_alive() and time.monotonic() < deadline:
        if stop.is_set():
            return None
        thread.join(POLL_SECONDS)
    if thread.is_alive():  # abandoned (daemon), never joined
        return ProviderResult("timeout", error=f"no result within {pcfg.deadline_seconds}s"), \
            (time.perf_counter() - started) * 1000
    return box["result"], box["ms"]
