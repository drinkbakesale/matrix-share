"""Read-only diagnosis summaries for `buildctl diagnosis status` and the task report.

Confirmed, exploratory and unresolved work are reported separately and never merged into one "diagnosed" count.
Legacy recovery rows that only hold a text diagnosis are shown as text; nothing here converts them into records.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def summary(ctrl: Any, task_id: str) -> dict[str, Any]:
    ctrl.task(task_id)  # unknown task -> BuildctlError
    receipts = ctrl.store.query("SELECT receipt_id, subject_id, family_key, decision, status, revision, "
                                "delivered_commit, receipt_json FROM diagnosis_receipts WHERE task_id=? "
                                "ORDER BY created_at", (task_id,))
    families = ctrl.store.query("SELECT family_key, min_level, interventions, version, escalated_by FROM "
                                "diagnosis_families WHERE task_id=? ORDER BY family_key", (task_id,))
    ledger = ctrl.store.query("SELECT family_key, kind, status, COUNT(*) AS n FROM diagnosis_ledger WHERE task_id=? "
                              "GROUP BY family_key, kind, status", (task_id,))
    rejected = ctrl.store.query("SELECT payload_json FROM events WHERE task_id=? AND type='diagnosis_rejected' "
                                "ORDER BY seq", (task_id,))
    counts: dict[str, dict[str, int]] = {}
    for row in ledger:
        key = row["kind"] + (f":{row['status']}" if row["status"] else "")
        counts.setdefault(row["family_key"], {})[key] = row["n"]
    return {
        "task_id": task_id,
        "receipts": [{"receipt_id": r["receipt_id"], "subject_id": r["subject_id"], "family": r["family_key"],
                      "decision": r["decision"], "status": r["status"], "level": json.loads(r["receipt_json"])["level"],
                      "revision": r["revision"], "delivered_commit": r["delivered_commit"]} for r in receipts],
        "confirmed": sum(1 for r in receipts if r["decision"] == "diagnosed"),
        "exploratory": sum(1 for r in receipts if r["decision"] == "exploratory"),
        "rejected_proposals": len(rejected),
        "families": [{**f, "ledger": counts.get(f["family_key"], {})} for f in families],
    }


def report_lines(ctrl: Any, task_id: str) -> list[str]:
    data = summary(ctrl, task_id)
    if not data["receipts"] and not data["families"] and not data["rejected_proposals"]:
        return []
    lines = ["", "## Diagnosis", "",
             f"Confirmed diagnoses: {data['confirmed']} · exploratory interventions (experiments, not confirmed "
             f"causes): {data['exploratory']} · rejected proposals: {data['rejected_proposals']}", ""]
    for r in data["receipts"]:
        label = "EXPLORATORY" if r["decision"] == "exploratory" else "confirmed"
        lines.append(f"- {r['subject_id']} ({r['family']}): {label}, level {r['level']}, receipt {r['receipt_id']}, "
                     f"{r['status']}" + (f" in {r['delivered_commit'][:12]}" if r["delivered_commit"] else ""))
    for f in data["families"]:
        lines.append(f"- family {f['family_key']}: minimum level {f['min_level']}, {f['interventions']} delivered "
                     f"interventions, ledger {json.dumps(f['ledger'], sort_keys=True)}")
    return lines


# What a reviewer of a repaired candidate must judge; the controller has already checked provenance and predictions.
REVIEW_OBLIGATIONS = """The controller verified these records mechanically: evidence paths and hashes, scope and baseline, minimum
level, excluded causes, and (levels 1/2) its own run of the discriminating test with statuses recomputed from the actual
output. It cannot judge causation. Assess, citing the diagnosis:* references:
- level 0: does the cited evidence directly identify the cause, or merely show that something failed?
- levels 1/2: do the hypotheses name genuinely different mechanisms, and do their predictions test those mechanisms
  (not a generic exit code or a token any cause would print)? Does the probe output actually discriminate?
- falsified causes: is any new cause_key a rewording of a falsified one (paraphrase evasion)?
- exploratory receipts are experiments, not confirmed causes: the repair must not be credited as a confirmed fix.
- does the delivered change address the diagnosed cause, rather than something else?
Where the evidence does not settle one of these, say so as unverified; do not infer causation from a passing check."""


def review_section(ctrl: Any, task: dict[str, Any], commit: str) -> tuple[str | None, dict[str, str]]:
    """(text, evidence refs) for the diagnoses behind the candidate under review: every receipt delivered into it, its
    full record, verified evidence and the controller's probe output, and each family's falsified causes and tests.
    Built from controller records only, independent of the builder's report."""
    rows = ctrl.store.query("SELECT * FROM diagnosis_receipts WHERE task_id=? AND delivered_commit=? "
                            "ORDER BY created_at", (task["task_id"], commit))
    if not rows:
        return None, {}
    from .diagnosis_ledger import history

    refs: dict[str, str] = {}
    entries = []
    conn = ctrl.store.conn()
    for row in rows:
        receipt = json.loads(row["receipt_json"])
        rid = receipt["receipt_id"]
        refs[f"diagnosis:{rid}:record"] = row["record_path"]
        record = json.loads(Path(row["record_path"]).read_text(encoding="utf-8"))
        bundle = ctrl.store.query("SELECT root_path FROM diagnosis_evidence WHERE task_id=? AND bundle_key LIKE ?",
                                  (task["task_id"], receipt["revision"][:12] + "-%"))
        for n, ev in enumerate(receipt["evidence"]):
            for b in bundle:
                if (Path(b["root_path"]) / ev["path"]).is_file():
                    refs[f"diagnosis:{rid}:evidence:{n}"] = str(Path(b["root_path"]) / ev["path"])
                    break
        probe = ctrl.store.one("SELECT stdout_path, stderr_path, exit_code, failure FROM diagnosis_probes WHERE "
                               "attempt_key=? AND record_hash=? AND status='completed' ORDER BY attempt DESC LIMIT 1",
                               (receipt["attempt_key"], receipt["record_hash"]))
        if probe is not None:
            refs[f"diagnosis:{rid}:probe_stdout"] = probe["stdout_path"]
            refs[f"diagnosis:{rid}:probe_stderr"] = probe["stderr_path"]
        tried = [{"cause_key": e["cause_key"], "computed_status": e["status"],
                  "statement": e["body"]["hypothesis"]["statement"]}
                 for e in history(conn, task["task_id"], row["family_key"], limit=200) if e["kind"] == "hypothesis"]
        entries.append({"receipt": rid, "finding": row["subject_id"], "family": row["family_key"],
                        "decision": receipt["decision"].upper(), "level": receipt["level"], "record": record,
                        "evidence_verified": receipt["evidence"], "probe": receipt["probe"],
                        "probe_exit_code": probe["exit_code"] if probe else None,
                        "hypotheses_tested_in_family": tried,
                        "refs": sorted(r for r in refs if r.startswith(f"diagnosis:{rid}:"))})
    text = ("DIAGNOSES BEHIND THIS REPAIR (controller records, not the builder's claims):\n" + REVIEW_OBLIGATIONS
            + "\n" + json.dumps(entries, indent=1, default=str)[:40000])
    return text, refs
