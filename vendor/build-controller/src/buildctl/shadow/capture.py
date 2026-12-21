"""Pre-decision capture and production observation. Every entry point here fails open.

A stage declares a decision node and hands over its pre-decision input (calls.Prepared.shadow). The call lifecycle
captures it after the call row exists and BEFORE the authoritative adapter runs: the prompt, an explicit model view
and copies of the listed artifacts are frozen as read-only content-addressed objects, one pending job per enabled
provider is queued, and production starts. Providers later read only those frozen objects. The production label is
joined after the stage validates the result; a reused call attaches to the decision its first launch captured.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from pathlib import Path
from typing import Any

from ..util import sha256_json, sha256_text, utc_now
from .config import DISABLED, ShadowConfig
from .protocol import NODES, validate_production
from .store import ShadowStore, redact, shadow_root

log = logging.getLogger("buildctl.shadow")

_STORES: dict[str, ShadowStore] = {}
_LOCK = threading.Lock()
_USAGE: dict[str, tuple[float, int]] = {}
USAGE_RECHECK_SECONDS = 30.0
# Counted in memory when even the gap record cannot be written (sidecar unwritable); shown by `shadow status` in the
# same process and logged. Under total disk failure a durable loss count cannot be guaranteed.
UNRECORDED_GAPS: dict[str, int] = {}


def config_of(ctrl: Any) -> ShadowConfig:
    return getattr(ctrl.config, "shadow", None) or DISABLED


def store_for(ctrl: Any, cfg: ShadowConfig | None = None) -> ShadowStore:
    cfg = cfg or config_of(ctrl)
    root = shadow_root(ctrl.config.state_root)
    key = str(root)
    with _LOCK:
        store = _STORES.get(key)
        if store is None:
            store = ShadowStore(root, lock_wait_seconds=cfg.lock_wait_seconds)
            _STORES[key] = store
        return store


def reset_cache() -> None:
    with _LOCK:
        for store in _STORES.values():
            store.close()
        _STORES.clear()
        _USAGE.clear()


def _enabled(ctrl: Any, decision_class: str) -> ShadowConfig | None:
    cfg = config_of(ctrl)
    return cfg if cfg.enabled and decision_class in cfg.nodes else None


def _fail_open(what: str, exc: BaseException, source_key: str | None, decision_class: str | None,
               ctrl: Any) -> None:
    log.warning("shadow %s failed open for %s/%s: %s", what, source_key, decision_class, exc)
    try:
        store_for(ctrl).gap(f"{what}: {type(exc).__name__}: {str(exc)[:500]}", source_key, decision_class)
    except Exception:  # noqa: BLE001 - the sidecar itself is unusable; count in memory only
        UNRECORDED_GAPS[what] = UNRECORDED_GAPS.get(what, 0) + 1


def _over_storage(store: ShadowStore, cfg: ShadowConfig) -> bool:
    checked = _USAGE.get(str(store.root))
    if checked is None or time.time() - checked[0] > USAGE_RECHECK_SECONDS:
        checked = (time.time(), store.usage_bytes())
        _USAGE[str(store.root)] = checked
    return checked[1] >= cfg.storage_max_bytes


def _cutoff(ctrl: Any, task_id: str) -> int | None:
    row = ctrl.store.one("SELECT MAX(seq) AS seq FROM events WHERE task_id=?", (task_id,))
    return row["seq"] if row else None


def freeze_inputs(store: ShadowStore, cfg: ShadowConfig, view: dict[str, Any], files: dict[str, Path],
                  asymmetry: str) -> tuple[str, str, dict[str, Any]]:
    """Copy the view and listed artifacts into read-only objects. Returns (state_hash, manifest_hash, completeness).

    Symlinks, non-files and paths that do not exist are refused (recorded as missing); content over the per-artifact
    or total byte limit is left out and recorded as oversize, never silently truncated into a complete example."""
    budget = cfg.capture_max_bytes
    missing, oversize, redactions = [], [], 0
    artifacts: dict[str, dict[str, Any]] = {}
    texts: dict[str, str] = {}
    for name, raw in sorted(files.items()):
        path = Path(raw)
        if path.is_symlink() or not path.is_file():
            missing.append(name)
            continue
        size = path.stat().st_size
        if size > cfg.artifact_max_bytes or size > budget:
            oversize.append({"name": name, "bytes": size})
            continue
        data = path.read_bytes()[: cfg.artifact_max_bytes + 1]
        text, n = redact(data.decode("utf-8", errors="replace"))
        redactions += n
        budget -= len(data)
        artifacts[name] = {"object": store.put(text.encode()), "bytes": len(data), "source_sha256": sha256_text(
            data.decode("utf-8", errors="replace"))}
        texts[name] = text
    view_text, n = redact(json.dumps(view, sort_keys=True, indent=1, default=str))
    redactions += n
    if len(view_text.encode()) > budget:
        oversize.append({"name": "view", "bytes": len(view_text.encode())})
        view_text = json.dumps({"omitted": "view exceeded capture_max_bytes"})
    state = view_text + "".join(f"\n\n=== ARTIFACT {name} ===\n{text}" for name, text in sorted(texts.items()))
    state_hash = store.put(state.encode())
    completeness = {"missing": missing, "oversize": oversize, "truncated": bool(oversize), "redactions": redactions,
                    "context_asymmetry": asymmetry, "equal_context": not asymmetry}
    completeness["complete_inputs"] = not (missing or oversize or redactions)
    completeness["complete"] = completeness["complete_inputs"] and completeness["equal_context"]
    manifest_hash = store.put_json({"view_object": state_hash, "artifacts": artifacts, "completeness": completeness})
    return state_hash, manifest_hash, completeness


def capture(ctrl: Any, task: dict[str, Any], *, source_key: str, nodes: list[str], view: dict[str, Any],
            files: dict[str, Path] | None = None, call_id: str | None = None, role: str = "", purpose: str = "",
            prompt: str | None = None, template_fingerprint: str = "", asymmetry: str = "",
            binding_hash: str | None = None, contract_hash: str | None = None, synthetic: bool = False,
            extra: dict[str, Any] | None = None) -> list[str]:
    """Freeze pre-decision input for each enabled node and queue every provider. Returns decision ids ([] when
    disabled or on failure; production never sees an exception from here)."""
    wanted = [n for n in nodes if _enabled(ctrl, n)]
    if not wanted:
        return []
    cfg = config_of(ctrl)
    try:
        store = store_for(ctrl, cfg)
        if _over_storage(store, cfg):
            for n in wanted:
                store.gap("storage_cap: shadow storage at storage_max_bytes; capture skipped", source_key, n)
            return []
        existing = store.query("SELECT decision_id, decision_class FROM decisions WHERE source_key=?", (source_key,))
        if existing:  # a replayed launch or a repeated routing occurrence: the first capture stands (L-003)
            return [r["decision_id"] for r in existing if r["decision_class"] in wanted]
        state_hash, manifest_hash, completeness = freeze_inputs(store, cfg, view, files or {}, asymmetry)
        prompt_hash = store.put(redact(prompt)[0].encode()) if prompt is not None else None
        envelope = {"source_key": source_key, "task_id": task["task_id"], "task_version": task.get("version"),
                    "call_id": call_id, "role": role, "purpose": purpose, "binding_hash": binding_hash,
                    "candidate_commit": task.get("candidate_commit"), "base_commit": task.get("base_commit"),
                    "contract_hash": contract_hash, "policy_hash": task.get("policy_hash"),
                    "role_binding": (task.get("models") or {}).get(role), "prompt_object": prompt_hash,
                    "template_fingerprint": template_fingerprint,
                    "providers": [p.identity() for p in cfg.live_providers],
                    **(extra or {})}
        cutoff = _cutoff(ctrl, task["task_id"])
        now, ts = utc_now(), time.time()
        ids = []
        with store.tx() as conn:
            for name in wanted:
                node = NODES[name]
                decision_id = "dec-" + sha256_json([source_key, name])[7:27]
                cohort = "/".join(["synthetic" if synthetic else "real", node.cohort,
                                   "complete" if completeness["complete"] else "partial_context"])
                conn.execute(
                    "INSERT OR IGNORE INTO decisions(decision_id, source_key, decision_class, node_version, cohort, "
                    "synthetic, task_id, task_version, call_id, role, purpose, repo_family, binding_hash, "
                    "candidate_commit, base_commit, contract_hash, policy_hash, cutoff_event_seq, prompt_hash, "
                    "template_fingerprint, state_hash, manifest_hash, actions_json, complete, completeness_json, "
                    "envelope_json, captured_at, captured_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,"
                    "?,?,?,?,?,?)",
                    (decision_id, source_key, name, node.version, cohort, 1 if synthetic else 0, task["task_id"],
                     task.get("version"), call_id, role, purpose, sha256_text(str(task.get("repo_path", "")))[7:23],
                     binding_hash, task.get("candidate_commit"), task.get("base_commit"), contract_hash,
                     task.get("policy_hash"), cutoff, prompt_hash, template_fingerprint, state_hash, manifest_hash,
                     json.dumps(node.action_ids), 1 if completeness["complete"] else 0, json.dumps(completeness),
                     json.dumps(envelope, sort_keys=True, default=str), now, ts))
                for provider in cfg.live_providers:  # offline-only providers are never queued by a capture
                    pending = conn.execute("SELECT COUNT(*) AS n FROM invocations WHERE provider=? AND status IN "
                                           "('pending','leased')", (provider.name,)).fetchone()["n"]
                    full = pending >= cfg.queue_max_pending
                    conn.execute(
                        "INSERT OR IGNORE INTO invocations(decision_id, provider, model, model_revision, identity_json,"
                        " status, enqueued_at, enqueued_ts, error) VALUES (?,?,?,?,?,?,?,?,?)",
                        (decision_id, provider.name, provider.model, provider.revision,
                         json.dumps(provider.identity(), sort_keys=True), "dropped" if full else "pending", now, ts,
                         "queue_full" if full else None))
                ids.append(decision_id)
        if cfg.worker == "thread":
            from .worker import ensure_thread

            ensure_thread(ctrl, cfg)
        return ids
    except Exception as exc:  # noqa: BLE001 - fail open: production must not depend on telemetry
        _fail_open("capture", exc, source_key, ",".join(wanted), ctrl)
        return []


def capture_call(ctrl: Any, task: dict[str, Any], call_id: str, role: str, purpose: str, prepared: Any) -> list[str]:
    spec = prepared.shadow or {}
    from ..prompts import prompt_fingerprint

    try:
        fingerprint = prompt_fingerprint(role)
    except Exception:  # noqa: BLE001
        fingerprint = ""
    return capture(ctrl, task, source_key=f"call:{call_id}", nodes=list(spec.get("nodes", [])),
                   view=spec.get("view", {}), files=spec.get("files", {}), call_id=call_id, role=role,
                   purpose=purpose, prompt=prepared.prompt, template_fingerprint=fingerprint,
                   asymmetry=spec.get("asymmetry", ""), binding_hash=spec.get("binding_hash"),
                   contract_hash=spec.get("contract_hash"), extra=spec.get("extra"))


EXCLUDED_PREFIX = "excluded:"


def exclude(ctrl: Any, source_key: str, decision_class: str, reason: str) -> None:
    """Record that an occurrence was deliberately not captured (an eligibility rule), distinct from a capture gap."""
    if not _enabled(ctrl, decision_class):
        return
    try:
        store = store_for(ctrl)
        if store.one("SELECT 1 FROM capture_gaps WHERE source_key=? AND decision_class=? AND reason LIKE ?",
                     (source_key, decision_class, EXCLUDED_PREFIX + "%")) is None:
            store.gap(f"{EXCLUDED_PREFIX} {reason}", source_key, decision_class)
    except Exception as exc:  # noqa: BLE001
        _fail_open("exclude", exc, source_key, decision_class, ctrl)


def observe(ctrl: Any, *, source_key: str, decision_class: str, choice: Any, valid: bool,
            model: str | None = None, detail: str = "", binding_hash: str | None = None) -> bool:
    """Join the authoritative production label after stage validation. Invalid output is recorded as invalid, never
    as a choice. The first observation stands; a different later one is recorded as a gap, not an overwrite. A label
    whose binding differs from the captured binding is refused (stale)."""
    if not _enabled(ctrl, decision_class):
        return False
    try:
        store = store_for(ctrl)
        row = store.one("SELECT * FROM decisions WHERE source_key=? AND decision_class=?", (source_key, decision_class))
        if row is None:
            return False
        if binding_hash is not None and row["binding_hash"] is not None and binding_hash != row["binding_hash"]:
            store.gap(f"stale_binding: production label for binding {binding_hash} refused; captured "
                      f"{row['binding_hash']}", source_key, decision_class)
            return False
        status, label = validate_production(NODES[decision_class], choice) if valid else ("invalid", None)
        if row["production_status"] is not None:
            if (row["production_status"], row["production_choice"]) != (status, label):
                store.gap(f"conflicting_production_observation: kept {row['production_status']}/"
                          f"{row['production_choice']}, ignored {status}/{label}", source_key, decision_class)
            return False
        with store.tx() as conn:
            conn.execute("UPDATE decisions SET production_status=?, production_choice=?, production_model=?, "
                         "production_detail=?, production_observed_at=? WHERE decision_id=? AND "
                         "production_status IS NULL",
                         (status, label, model, detail[:2000], utc_now(), row["decision_id"]))
        return True
    except Exception as exc:  # noqa: BLE001
        _fail_open("observe", exc, source_key, decision_class, ctrl)
        return False
