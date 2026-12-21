"""Durable diagnosis state: failure families, the append-only hypothesis ledger, probe runs and authorization receipts.

A failure family is the stable identity of "the same failure" across reviewer renumbering, new candidates, restarts
and recovery cycles. It is derived once from what the finding is bound to (a verification spec, the requirements a
review finding breaks, a recovery episode) and persisted with the subject on first sight, so a later renumbering or a
reworded finding never resets its history. Everything in a family is append-only: observations, the controller's own
test results, the statuses it computed, and every authorized intervention.

Two rules read the ledger:
- minimum level: 2 once the family has had SAME_FAILURE_REPAIRS interventions without converging (or the repair
  router saw the same failure that often); 1 once any cause in it has been falsified. Monotonic, never lowered.
- exclusion: a cause_key the controller's own test falsified can never again be open, supported or selected in that
  family, whatever hypothesis id, level or exploration flag the new record uses.

Every row id is derived deterministically from the call/attempt that produced it and inserted with INSERT OR IGNORE,
so replaying a completed call writes nothing twice and renumbers nothing.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .util import atomic_write_json, sha256_json, utc_now

SAME_FAILURE_REPAIRS = 2  # the repair router's threshold (stages/repairs.py); a unit test pins the two equal


def family_for(finding_id: str, body: dict[str, Any]) -> str:
    """The failure family a finding belongs to, from what it is bound to rather than its (renumberable) id."""
    if finding_id.startswith("VF-"):
        return f"spec:{finding_id[3:]}"
    if finding_id.startswith("RC-"):
        return f"recovery:{finding_id.split('-')[1]}"
    if finding_id.startswith("CF-"):
        return f"controller:{finding_id[3:]}"
    requirements = sorted(body.get("requirement_ids") or [])
    if requirements:
        return f"requirements:{','.join(requirements)}:{body.get('kind', 'implementation')}"
    return f"finding:{finding_id}"


def bind_subject(conn: Any, task_id: str, subject_id: str, body: dict[str, Any]) -> str:
    """Persist (first derivation wins) and return the subject's family."""
    conn.execute("INSERT OR IGNORE INTO diagnosis_subjects(task_id, subject_id, family_key, created_at) "
                 "VALUES (?,?,?,?)", (task_id, subject_id, family_for(subject_id, body), utc_now()))
    family = conn.execute("SELECT family_key FROM diagnosis_subjects WHERE task_id=? AND subject_id=?",
                          (task_id, subject_id)).fetchone()["family_key"]
    conn.execute("INSERT OR IGNORE INTO diagnosis_families(task_id, family_key, updated_at) VALUES (?,?,?)",
                 (task_id, family, utc_now()))
    return family


def family(conn: Any, task_id: str, family_key: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM diagnosis_families WHERE task_id=? AND family_key=?",
                       (task_id, family_key)).fetchone()
    return row or {"task_id": task_id, "family_key": family_key, "min_level": 0, "interventions": 0, "version": 0,
                   "escalated_by": None}


def excluded_causes(conn: Any, task_id: str, family_key: str) -> frozenset[str]:
    rows = conn.execute("SELECT DISTINCT cause_key FROM diagnosis_ledger WHERE task_id=? AND family_key=? AND "
                        "kind='hypothesis' AND status='falsified'", (task_id, family_key)).fetchall()
    return frozenset(r["cause_key"] for r in rows)


def min_level(conn: Any, task_id: str, family_key: str) -> int:
    fam = family(conn, task_id, family_key)
    level = int(fam["min_level"])
    if int(fam["interventions"]) >= SAME_FAILURE_REPAIRS:
        level = 2
    if level < 1 and excluded_causes(conn, task_id, family_key):
        level = 1  # a falsified cause can no longer be bypassed through the level-0 fast path
    return level


def escalate(conn: Any, task_id: str, family_key: str, level: int, why: str) -> None:
    conn.execute("INSERT OR IGNORE INTO diagnosis_families(task_id, family_key, updated_at) VALUES (?,?,?)",
                 (task_id, family_key, utc_now()))
    conn.execute("UPDATE diagnosis_families SET min_level=?, escalated_by=?, updated_at=? WHERE task_id=? AND "
                 "family_key=? AND min_level<?", (level, why[:300], utc_now(), task_id, family_key, level))


def escalate_findings(conn: Any, task_id: str, findings: list[dict[str, Any]], why: str) -> None:
    """The repair router saw the same failure SAME_FAILURE_REPAIRS times: its families need level 2 from now on."""
    for f in findings:
        if f.get("origin") == "follow_up":
            continue
        escalate(conn, task_id, bind_subject(conn, task_id, f["id"], f), 2, why)


def append(conn: Any, task_id: str, family_key: str, entry_id: str, kind: str, body: dict[str, Any], *,
           diagnosis_id: str | None = None, cause_key: str | None = None, status: str | None = None) -> bool:
    """Append once. Returns False (and changes nothing) when the entry already exists."""
    fam = family(conn, task_id, family_key)
    cursor = conn.execute(
        "INSERT OR IGNORE INTO diagnosis_ledger(entry_id, task_id, family_key, seq, kind, diagnosis_id, cause_key, "
        "status, body_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (entry_id, task_id, family_key, int(fam["version"]) + 1, kind, diagnosis_id, cause_key, status,
         json.dumps(body, sort_keys=True, default=str), utc_now()))
    if cursor.rowcount != 1:
        return False
    conn.execute("UPDATE diagnosis_families SET version=version+1, updated_at=? WHERE task_id=? AND family_key=?",
                 (utc_now(), task_id, family_key))
    return True


def record_evaluation(conn: Any, task_id: str, family_key: str, attempt_key: str, record: dict[str, Any],
                      evaluation: Any) -> None:
    """What the controller observed about one record: its observations, the test it ran and the statuses it computed
    from the actual output. Reported statuses are stored as claims beside them, never as the status."""
    did = record.get("diagnosis_id") or "?"
    prefix = f"{attempt_key}|{did}"
    for obs in record.get("observations") or []:
        append(conn, task_id, family_key, "dl-" + sha256_json([prefix, "obs", obs["id"]])[7:27], "observation",
               {"observation": obs, "verified": [e for e in evaluation.evidence if e["observation"] == obs["id"]]},
               diagnosis_id=did)
    if evaluation.probe is not None:
        append(conn, task_id, family_key, "dl-" + sha256_json([prefix, "test"])[7:27], "test",
               {"argv": record["discriminating_test"]["argv"], "observed": evaluation.probe,
                "reported_result": record.get("result")}, diagnosis_id=did)
        for h in record["hypotheses"]:
            computed = evaluation.statuses.get(h["id"], "open")
            append(conn, task_id, family_key, "dl-" + sha256_json([prefix, "hyp", h["id"]])[7:27], "hypothesis",
                   {"hypothesis": h, "computed_status": computed, "reported_status": h["status"]},
                   diagnosis_id=did, cause_key=h["cause_key"], status=computed)


def history(conn: Any, task_id: str, family_key: str, limit: int = 60) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT seq, kind, diagnosis_id, cause_key, status, body_json, created_at FROM "
                        "diagnosis_ledger WHERE task_id=? AND family_key=? ORDER BY seq DESC LIMIT ?",
                        (task_id, family_key, limit)).fetchall()
    return [{**{k: r[k] for k in ("seq", "kind", "diagnosis_id", "cause_key", "status", "created_at")},
             "body": json.loads(r["body_json"])} for r in reversed(rows)]


# ----- receipts ---------------------------------------------------------------------------------------------------
def seal_receipt(body: dict[str, Any]) -> tuple[dict[str, Any], str]:
    receipt = {"schema_version": 1, "authority": "controller", **body}
    return receipt, sha256_json(receipt)


def store_receipt(conn: Any, records_dir: Path, *, task_id: str, subject_id: str, family_key: str,
                  record: dict[str, Any], record_hash: str, decision: str, revision: str, manifest: str,
                  contract_hash: str | None, attempt_key: str, source: str, evidence: list[dict[str, Any]],
                  probe: dict[str, Any] | None) -> dict[str, Any]:
    """One durable authorization for one subject. Supersedes the subject's earlier active receipts."""
    receipt_id = "rcpt-" + sha256_json([attempt_key, subject_id, record_hash])[7:27]
    existing = conn.execute("SELECT receipt_json FROM diagnosis_receipts WHERE receipt_id=?", (receipt_id,)).fetchone()
    if existing is not None:
        return json.loads(existing["receipt_json"])
    record_path = records_dir / f"{receipt_id}.json"
    atomic_write_json(record_path, record)
    conn.execute("UPDATE diagnosis_receipts SET status='superseded' WHERE task_id=? AND subject_id=? AND "
                 "status='active'", (task_id, subject_id))
    append(conn, task_id, family_key, "dl-" + sha256_json([attempt_key, subject_id, "intervention"])[7:27],
           "intervention", {"receipt_id": receipt_id, "decision": decision, "subject_id": subject_id,
                            "summary": (record.get("diagnosis") or {}).get("summary")
                            or record.get("intervention_reason")},
           diagnosis_id=record["diagnosis_id"], status=decision)
    version = int(family(conn, task_id, family_key)["version"])
    receipt, digest = seal_receipt({
        "receipt_id": receipt_id, "task_id": task_id, "subject_id": subject_id, "family_key": family_key,
        "decision": decision, "level": record["level"], "record_hash": record_hash, "revision": revision,
        "manifest": manifest, "contract_hash": contract_hash, "ledger_version": version, "attempt_key": attempt_key,
        "source": source, "evidence": evidence, "probe": probe, "created_at": utc_now()})
    conn.execute("INSERT INTO diagnosis_receipts(receipt_id, task_id, subject_id, family_key, decision, revision, "
                 "contract_hash, ledger_version, record_hash, record_path, receipt_json, receipt_hash, source, status, "
                 "created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                 (receipt_id, task_id, subject_id, family_key, decision, revision, contract_hash, version,
                  record_hash, str(record_path), json.dumps(receipt, sort_keys=True), digest, source, "active",
                  utc_now()))
    return receipt


def refresh_versions(conn: Any, task_id: str, receipt_ids: list[str]) -> None:
    """Receipts issued together bind the family version after all of them were appended."""
    for rid in receipt_ids:
        row = conn.execute("SELECT family_key, receipt_json FROM diagnosis_receipts WHERE receipt_id=?",
                           (rid,)).fetchone()
        version = int(family(conn, task_id, row["family_key"])["version"])
        receipt = json.loads(row["receipt_json"])
        if receipt["ledger_version"] == version:
            continue
        receipt, digest = seal_receipt({k: v for k, v in receipt.items() if k not in {"schema_version", "authority"}}
                                       | {"ledger_version": version})
        conn.execute("UPDATE diagnosis_receipts SET ledger_version=?, receipt_json=?, receipt_hash=? WHERE "
                     "receipt_id=?", (version, json.dumps(receipt, sort_keys=True), digest, rid))


def active_receipt(conn: Any, task_id: str, subject_id: str) -> dict[str, Any] | None:
    return conn.execute("SELECT * FROM diagnosis_receipts WHERE task_id=? AND subject_id=? AND status='active' "
                        "ORDER BY created_at DESC LIMIT 1", (task_id, subject_id)).fetchone()


def receipt_problem(conn: Any, row: dict[str, Any] | None, *, task_id: str, revision: str,
                    contract_hash: str | None, level_needed: int) -> str:
    """Why a stored receipt does not authorize a repair of this baseline now; "" when it does."""
    if row is None:
        return "no pre-edit diagnosis receipt"
    receipt = json.loads(row["receipt_json"])
    if sha256_json(receipt) != row["receipt_hash"] or receipt.get("authority") != "controller":
        return "receipt was altered after it was sealed"
    if receipt["task_id"] != task_id or row["task_id"] != task_id:
        return "receipt belongs to another task"
    if receipt["revision"] != revision:
        return f"receipt is for baseline {receipt['revision'][:12]}, the repair baseline is {revision[:12]}"
    if receipt["contract_hash"] != contract_hash:
        return "receipt was issued under a different contract version"
    from .diagnosis import load_json_file, record_hash

    stored, error = load_json_file(row["record_path"])
    if error or record_hash(stored) != receipt["record_hash"]:
        return "the diagnosis record was modified after its receipt"
    if int(receipt["level"]) < level_needed:
        return f"receipt is level {receipt['level']}; this failure family now requires level {level_needed}"
    if int(family(conn, task_id, row["family_key"])["version"]) != int(receipt["ledger_version"]):
        return "the family's ledger changed after this receipt (a newer diagnosis or intervention)"
    return ""
