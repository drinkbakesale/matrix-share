"""Backfill: reconstruct past review and recovery-director decisions from the controller's own records, only where
the pre-decision input can be proven, into the `offline/backfill/...` cohort. Read-only on the controller database.

A call qualifies only when all of these hold (anything else is skipped with its reason, and the inventory of every
scan is stored and shown by the report):
  * the controller database has the call (id, task, role, purpose, start time) and a valid observed label for it:
    a valid review's recommendation, or the resume stage of a recovery cycle the director call planned;
  * the archived pre-call inputs exist in the call's attempt directory: review packet.md + review_request.json, or
    the incident packet embedded in prompt.txt for a director call;
  * temporal provenance: every pre-call file was last written no later than the call's recorded start, and the
    archived packet appears verbatim inside the archived prompt the call was given (a packet mutated after the call
    no longer matches). The candidate's diff is used only under the same rule, otherwise the diff is unknown.
Final task state, final outputs alone, later candidate files and anything written after the call never fill a
fact. Oracle-approval reviews decide a different question and are excluded. Operator (Terra) calls are not
reconstructible from controller records and are reported as such. Imported rows are idempotent (keyed by call) and
never queue a live job.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from ..util import sha256_json, utc_now
from .protocol import NODES
from .store import ShadowStore, redact

PROVENANCE_SLACK_SECONDS = 2.0  # file mtime vs the call's recorded start (written just before it, same host clock)


def _ts(text: str | None) -> float | None:
    if not text:
        return None
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _pre_call(path: Path, started: float) -> str | None:
    """The file's text when it exists as a regular file written no later than the call start; else None."""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        if path.stat().st_mtime > started + PROVENANCE_SLACK_SECONDS:
            return None
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def _table(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def _review_input(call: dict[str, Any], review: dict[str, Any] | None, started: float,
                  diff_path: Path | None) -> tuple[str | None, str, dict[str, Any]]:
    """(raw state, skip reason, provenance) for a review call."""
    if call["purpose"] == "oracle_approval":
        return None, "oracle_approval review: approves an oracle, not a candidate recommendation", {}
    if review is None:
        return None, "no review record for the call (no observed label)", {}
    if not review["valid"] or review["recommendation"] not in NODES["review_recommendation"].action_ids:
        return None, "the observed review was invalid: no valid label", {}
    attempt = Path(call["attempt_dir"])
    packet = _pre_call(attempt / "packet.md", started)
    request = _pre_call(attempt / "review_request.json", started)
    prompt = _pre_call(attempt / "prompt.txt", started)
    if packet is None or request is None or prompt is None:
        return None, "pre-call inputs missing or written after the call started (packet.md, review_request.json, " \
                     "prompt.txt)", {}
    if packet not in prompt:
        return None, "the archived packet is not the one the call was given (not found in its prompt)", {}
    try:
        record = json.loads(request)
    except ValueError:
        return None, "review_request.json is corrupt", {}
    view = {"role": call["role"], "purpose": call["purpose"], "task_id": call["task_id"],
            "evidence_packet": packet, "review_request": record, "carry_over": []}
    state = json.dumps(view, sort_keys=True, indent=1)
    files = {"packet.md": packet, "review_request.json": request}
    diff = _pre_call(diff_path, started) if diff_path is not None else None
    if diff is not None:
        state += f"\n\n=== ARTIFACT diff.patch ===\n{diff}"
        files["diff.patch"] = diff
    return state, "", {"files": {k: "sha256:" + hashlib.sha256(v.encode()).hexdigest() for k, v in files.items()}}


def _director_input(call: dict[str, Any], cycle: dict[str, Any] | None, started: float
                    ) -> tuple[str | None, str, dict[str, Any]]:
    if cycle is None or cycle.get("resume_stage") not in NODES["recovery_resume_stage"].action_ids:
        return None, "no recovery cycle records a valid resume stage planned by this call (no observed label)", {}
    prompt = _pre_call(Path(call["attempt_dir"]) / "prompt.txt", started)
    if prompt is None:
        return None, "pre-call prompt.txt missing or written after the call started", {}
    at = prompt.find("INCIDENT PACKET for ")
    if at < 0:
        return None, "the archived prompt holds no incident packet", {}
    body = prompt[at:]
    try:
        head, rest = body.split("\n", 1)
        data, _ = json.JSONDecoder().raw_decode(rest)
    except ValueError:
        return None, "the archived incident packet is not readable JSON", {}
    packet = head + "\n" + json.dumps(data, indent=1, default=str)
    view = {"role": "recovery_director", "incident_packet": packet}
    return json.dumps(view, sort_keys=True, indent=1), "", {
        "files": {"prompt.txt": "sha256:" + hashlib.sha256(prompt.encode()).hexdigest()}}


def backfill(store: ShadowStore, controller_db: Path, state_root: Path | None = None) -> dict[str, Any]:
    """Scan the controller database read-only; import what qualifies; record and return the inventory."""
    scan_id = "scan-" + uuid.uuid4().hex[:12]
    inventory: list[dict[str, Any]] = []
    imported = skipped = already = 0
    conn = sqlite3.connect(f"file:{controller_db}?mode=ro", uri=True)
    conn.row_factory = lambda c, r: {d[0]: r[i] for i, d in enumerate(c.description)}
    try:
        calls = conn.execute("SELECT * FROM calls WHERE role IN ('routine_reviewer','astra_reviewer',"
                             "'recovery_director','recovery_operator') ORDER BY started_at, call_id").fetchall() \
            if _table(conn, "calls") else []
        reviews = {r["call_id"]: r for r in conn.execute("SELECT * FROM reviews").fetchall()} \
            if _table(conn, "reviews") else {}
        cycles = {r["director_call_id"]: r for r in conn.execute(
            "SELECT * FROM recovery_cycles WHERE director_call_id IS NOT NULL").fetchall()} \
            if _table(conn, "recovery_cycles") else {}
        tasks = {r["task_id"]: r for r in conn.execute("SELECT task_id, candidate_commit FROM tasks").fetchall()} \
            if _table(conn, "tasks") else {}
    finally:
        conn.close()
    for call in calls:
        started = _ts(call.get("started_at"))
        label: str | None = None
        if call["role"] == "recovery_operator":
            node, state, reason, prov = "failure_classification", None, \
                "operator calls are not reconstructible: controller records keep no validated label for them", {}
        elif started is None:
            node = "review_recommendation" if call["role"].endswith("reviewer") else "recovery_resume_stage"
            state, reason, prov = None, "the call has no readable start time (temporal provenance unknown)", {}
        elif call["role"].endswith("reviewer"):
            node = "review_recommendation"
            review = reviews.get(call["call_id"])
            commit = (review or {}).get("candidate_commit")
            diff_path = (Path(state_root) / "tasks" / call["task_id"] / "candidates" / commit / "diff.patch"
                         if state_root is not None and commit else None)
            state, reason, prov = _review_input(call, review, started, diff_path)
            label = review["recommendation"] if state is not None else None
        else:
            node = "recovery_resume_stage"
            cycle = cycles.get(call["call_id"])
            state, reason, prov = _director_input(call, cycle, started)
            label = cycle["resume_stage"] if state is not None else None
        if state is None:
            skipped += 1
            inventory.append({"call_id": call["call_id"], "task_id": call["task_id"], "decision_class": node,
                              "outcome": "skipped", "reason": reason})
            continue
        source_key = f"backfill:call:{call['call_id']}"
        if store.one("SELECT 1 FROM decisions WHERE source_key=? AND decision_class=?", (source_key, node)):
            already += 1
            inventory.append({"call_id": call["call_id"], "task_id": call["task_id"], "decision_class": node,
                              "outcome": "already_imported", "reason": "imported by an earlier scan"})
            continue
        text, redactions = redact(state)
        state_hash = store.put(text.encode())
        completeness = {"complete": False, "equal_context": False, "redactions": redactions, "truncated": False,
                        "context_asymmetry": "backfill: reconstructed from archived pre-call inputs; the production "
                                             "call could also read the task directory"}
        manifest_hash = store.put_json({"view_object": state_hash, "origin": "backfill", **prov})
        node_def = NODES[node]
        envelope = {"origin": "backfill", "scan_id": scan_id, "source_call_id": call["call_id"],
                    "started_at": call["started_at"], "provenance": prov,
                    "candidate_commit": (tasks.get(call["task_id"]) or {}).get("candidate_commit")}
        with store.tx() as tx:
            tx.execute(
                "INSERT OR IGNORE INTO decisions(decision_id, source_key, decision_class, node_version, cohort, "
                "synthetic, task_id, task_version, call_id, role, purpose, template_fingerprint, state_hash, "
                "manifest_hash, actions_json, complete, completeness_json, envelope_json, captured_at, captured_ts, "
                "production_status, production_choice, production_model, production_detail, production_observed_at) "
                "VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?)",
                ("dec-" + sha256_json(["backfill", call["call_id"], node])[7:27], source_key, node, node_def.version,
                 f"offline/backfill/{node_def.cohort}/partial_context", call["task_id"], call.get("task_version"),
                 call["call_id"], call["role"], call["purpose"], "", state_hash, manifest_hash,
                 json.dumps(node_def.action_ids), json.dumps(completeness), json.dumps(envelope, sort_keys=True),
                 call["started_at"], started, "ok", label, call.get("model"), "backfill", utc_now()))
        imported += 1
        inventory.append({"call_id": call["call_id"], "task_id": call["task_id"], "decision_class": node,
                          "outcome": "imported", "reason": "pre-call inputs proven"})
    if not calls:
        inventory.append({"call_id": None, "task_id": None, "decision_class": None, "outcome": "none",
                          "reason": "no review or recovery calls in the controller database"})
    now = utc_now()
    with store.tx() as tx:
        for item in inventory:
            tx.execute("INSERT INTO backfill_inventory(scan_id, call_id, task_id, decision_class, outcome, reason, at) "
                       "VALUES (?,?,?,?,?,?,?)", (scan_id, item["call_id"], item["task_id"], item["decision_class"],
                                                  item["outcome"], item["reason"][:500], now))
    return {"scan_id": scan_id, "scanned": len(calls), "eligible": imported + already, "imported": imported,
            "already_imported": already, "skipped": skipped, "skip_reasons": _reasons(inventory),
            "scanned_at": now, "elapsed_note": "read-only scan; controller database unchanged",
            "at_ts": time.time()}


def _reasons(inventory: list[dict[str, Any]]) -> dict[str, int]:
    out: dict[str, int] = {}
    for item in inventory:
        if item["outcome"] in ("skipped", "none"):
            out[item["reason"]] = out.get(item["reason"], 0) + 1
    return out


def latest_inventory(store: ShadowStore) -> dict[str, Any] | None:
    """The newest scan's counts, for the report (None when backfill was never run)."""
    if not store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backfill_inventory'"):
        return None
    row = store.one("SELECT scan_id, MAX(at) AS at FROM backfill_inventory GROUP BY scan_id ORDER BY at DESC, "
                    "scan_id DESC LIMIT 1")
    if row is None:
        return None
    items = store.query("SELECT outcome, reason, COUNT(*) AS n FROM backfill_inventory WHERE scan_id=? GROUP BY "
                        "outcome, reason", (row["scan_id"],))
    counts: dict[str, int] = {}
    for i in items:
        counts[i["outcome"]] = counts.get(i["outcome"], 0) + i["n"]
    return {"scan_id": row["scan_id"], "at": row["at"], "counts": counts,
            "eligible": counts.get("imported", 0) + counts.get("already_imported", 0),
            "reasons": [{"outcome": i["outcome"], "reason": i["reason"], "n": i["n"]} for i in items]}
