"""Moving a legacy blocked task onto the recovery coordinator (`buildctl recovery-migrate`).

Preview is read-only and works against a read-only copy of a live database. Apply changes only operational policy:
the task keeps every acceptance-relevant key of the policy it was frozen with, and takes the installed policy's
operational keys (recovery, environment, repair and budget limits, standing authorizations). Requirements, contract
versions, candidates, findings and history stay as they are. The obstruction becomes a recovery episode opened at zero
cycles with the legacy history attached: old builder repairs, retries and single Astra diagnostics are not
Astra-directed cycles (no plan, success predicate and independently recorded outcome), so none of them counts.
Manual evidence is classified only as a proposal; whether it becomes review evidence is Astra's amendment in cycle 1,
checked verbatim against the original criteria (contracts.evidence_equivalence_errors).
"""

from __future__ import annotations

import copy
import json
import re
from typing import Any

from . import episodes as eps
from .controller import DELETE
from .coordinator import calls_used, enabled, success_markers
from .failures import classify_block
from .policy import Policy, load_policy
from .stages.common import UNAVAILABLE_CLASSES
from .util import BuildctlError, atomic_write_json, new_id

# Keys that change how a build recovers, never what it must prove. Review routing and reviewer independence
# (routine_*, fresh_reviewer_sessions, oracle_approver, audit) are acceptance-relevant and stay frozen.
# (fresh_reviewer_sessions is accepted but ignored since 2026-09-18: every Codex call is fresh, see calls.run_agent.)
OPERATIONAL_KEYS = ("recovery", "environment", "auto_recovery", "repair_limits", "budget", "standing_repair_grants",
                    "standing_authorizations", "verification_dependency_paths")
METADATA_KEYS = ("schema_version", "policy_version")
_REVIEWABLE = re.compile(r"\b(review|inspect|read|audit|verify|check)\b.{0,80}\b(diff|code|artifacts?|architecture|"
                         r"implementation|tests?|outputs?|call sites?|files?)\b", re.IGNORECASE)
_HUMAN = re.compile(r"\b(listen|watch|look at|visual(ly)?|by hand|on (a|the|your) (phone|device)|manually (test|try|"
                    r"observe|click)|in (a|the) browser|screen|hear|feel)\b", re.IGNORECASE)
NO_PROOF = ("legacy repairs, retries and single Astra diagnostics carry no Astra plan, success predicate and "
            "independently recorded outcome, so none is a qualifying recovery cycle")


def classify_manual(spec: dict[str, Any], requirements: dict[str, dict[str, Any]]) -> dict[str, Any]:
    prose = spec.get("prose_oracle") or ""
    kinds = sorted({requirements[r]["evidence_kind"] for r in spec["requirement_ids"] if r in requirements})
    if _HUMAN.search(prose):
        proposal, why = "human_observation", "the criteria describe something a person must observe"
    elif _REVIEWABLE.search(prose):
        proposal, why = "reviewer_assessable", "the criteria describe reviewing artifacts a reviewer can read"
    else:
        proposal, why = "unclassified", "the criteria name neither reviewable artifacts nor a human observation"
    return {"id": spec["id"], "requirement_ids": spec["requirement_ids"], "requirement_evidence_kinds": kinds,
            "proposed": proposal, "reason": why, "decided_by": "Astra, as a verbatim-criteria contract amendment in "
            "recovery cycle 1; a human observation with no equivalent machine evidence stays unsatisfied"}


def legacy_facts(ctrl: Any, task: dict[str, Any]) -> tuple[dict[str, Any] | None, tuple[str, dict[str, Any]] | None]:
    """The structured facts a legacy block never recorded, recovered from what it did record."""
    detail = task["blocked_detail"] or ""
    decision = None
    if task["pending_decision_id"]:
        row = ctrl.store.one("SELECT kind, question_json FROM decisions WHERE decision_id=?",
                             (task["pending_decision_id"],))
        if row:
            decision = (row["kind"], json.loads(row["question_json"]))
    if task["blocked_reason"] != "infrastructure_failure":
        return None, decision
    if detail.startswith("required_evidence_unavailable") and task["candidate_commit"]:
        rows = ctrl.store.query("SELECT verification_id, failure_class, result_path FROM verifications WHERE task_id=? "
                                "AND candidate_commit=? ORDER BY started_at DESC", (task["task_id"],
                                                                                  task["candidate_commit"]))
        latest: dict[str, dict[str, Any]] = {}
        for row in rows:
            latest.setdefault(row["verification_id"], row)
        results = [{"verification_id": vid, "failure_class": r["failure_class"], "requirement_ids": [], "detail": ""}
                   for vid, r in sorted(latest.items()) if r["failure_class"] in UNAVAILABLE_CLASSES]
        if results:
            return {"kind": "evidence_unavailable", "results": results}, decision
    call = re.match(r"call (call-[0-9a-f]+) \((\w+)\)", detail)
    if call:
        row = ctrl.store.one("SELECT role FROM calls WHERE call_id=?", (call.group(1),))
        kind = "timeout" if call.group(2) == "timeout" else "provider_error"
        return {"kind": kind, "role": row["role"] if row else None, "call_id": call.group(1),
                "error_kind": call.group(2)}, decision
    if detail.startswith(("installing the candidate's own dependencies", "the verification checkout has no dep")):
        return {"kind": "environment_setup", "profiles": []}, decision
    return None, decision


def target_policy(frozen: Policy, installed: Policy) -> tuple[Policy, dict[str, Any]]:
    data = copy.deepcopy(frozen.data)
    changed = []
    for key in OPERATIONAL_KEYS:
        if frozen.data.get(key) != installed.data.get(key):
            changed.append(key)
            if key in installed.data:
                data[key] = copy.deepcopy(installed.data[key])
            else:
                data.pop(key, None)
    data["policy_version"] = f"{frozen['policy_version']}+ops:{installed['policy_version']}"
    kept = sorted(k for k in frozen.data if k not in OPERATIONAL_KEYS and k not in METADATA_KEYS)
    differing = sorted(k for k in set(frozen.data) | set(installed.data)
                       if k not in OPERATIONAL_KEYS and k not in METADATA_KEYS
                       and frozen.data.get(k) != installed.data.get(k))
    return Policy(data), {"frozen_version": frozen["policy_version"], "frozen_hash": frozen.hash,
                          "installed_version": installed["policy_version"], "installed_hash": installed.hash,
                          "operational_keys_taken": changed, "acceptance_keys_kept_frozen": kept,
                          "acceptance_keys_differing_in_installed_policy": differing}


def preview(ctrl: Any, task_id: str) -> dict[str, Any]:
    task = ctrl.task(task_id)
    refusals = []
    if task["state"] != "BLOCKED":
        refusals.append(f"{task_id} is {task['state']}; only a legacy BLOCKED task is migrated")
    frozen = ctrl.policy(task)
    if enabled(frozen):
        refusals.append(f"{task_id} already runs under the recovery coordinator")
    installed = load_policy(ctrl.config.policy_file)
    if not enabled(installed):
        refusals.append(f"the installed policy {installed['policy_version']} has no enabled recovery block")
    if not ctrl.config.recovery_operator_model:
        refusals.append("roles.recovery_operator.model is not configured; recovery needs Terra")
    target, policy_report = target_policy(frozen, installed)
    contract = ctrl.contract(task)[0] if task["contract_version"] else None
    requirements = {r["id"]: r for r in (contract or {}).get("requirements", [])}
    manual = [classify_manual(s, requirements) for s in (contract or {}).get("verification_specs", [])
              if s["kind"] == "manual_evidence"]
    facts, decision = legacy_facts(ctrl, dict(task, state=task["resume_state"] or "VERIFYING"))
    failure = classify_block(dict(task, state=task["resume_state"] or "VERIFYING"), task["blocked_reason"] or "",
                             task["blocked_detail"] or "", facts, decision)
    findings = [{k: r[k] for k in ("finding_id", "source", "severity", "kind", "status")}
                for r in ctrl.store.query("SELECT * FROM findings WHERE task_id=? ORDER BY updated_at", (task_id,))]
    versions = [{"version": r["version"], "contract_hash": r["contract_hash"],
                 "provenance_kind": json.loads(r["provenance_json"]).get("kind")}
                for r in ctrl.store.query("SELECT * FROM contract_versions WHERE task_id=? ORDER BY version",
                                          (task_id,))]
    from .stages.repairs import repair_grants

    legacy = {"blocked_reason": task["blocked_reason"], "blocked_detail": (task["blocked_detail"] or "")[:2000],
              "resume_state": task["resume_state"],
              "counters": {k: task[k] for k in ("repairs_since_review", "review_repair_rounds",
                                                "astra_diagnostics_used", "format_retries_used")},
              "repair_grants": repair_grants(task, frozen), "auto_recovery": task["ctx"].get("recovery"),
              "events": {e: n for e, n in ((r["type"], r["n"]) for r in ctrl.store.query(
                  "SELECT type, COUNT(*) AS n FROM events WHERE task_id=? AND type IN ('task_blocked', 'task_resumed', "
                  "'policy_rebound', 'repair_requested', 'auto_retry', 'auto_recovery', 'budget_extended', "
                  "'builder_escalation') GROUP BY type", (task_id,)))}}
    return {"task_id": task_id, "state": task["state"], "read_only": True, "apply_allowed": not refusals,
            "refusals": refusals, "policy": {**policy_report, "target_hash": target.hash},
            "contract_versions": versions, "current_candidate": task["candidate_commit"],
            "candidates": ctrl.store.one("SELECT COUNT(*) AS n FROM candidates WHERE task_id=?", (task_id,))["n"],
            "findings": findings, "manual_specs": manual, "legacy_history": legacy,
            "proposed_episode": {"incident_key": failure.incident_key, "kind": failure.kind,
                                 "component": failure.component, "owner": failure.owner, "cause": failure.cause,
                                 "success_markers": success_markers(failure), "failed_cycles": 0,
                                 "cycles_started": 0, "first_step": "direct", "resume_state":
                                     task["resume_state"] or "VERIFYING"},
            "qualifying_cycles_proven": 0, "qualifying_cycles_reason": NO_PROOF}


def apply(ctrl: Any, task_id: str, note: str) -> dict[str, Any]:
    if not note.strip():
        raise BuildctlError("an operator authorization note is required")
    report = preview(ctrl, task_id)
    if not report["apply_allowed"]:
        raise BuildctlError("migration refused: " + "; ".join(report["refusals"]))
    task = ctrl.task(task_id)
    frozen = ctrl.policy(task)
    target, _ = target_policy(frozen, load_policy(ctrl.config.policy_file))
    stage = task["resume_state"] or "VERIFYING"
    facts, decision = legacy_facts(ctrl, dict(task, state=stage))
    failure = classify_block(dict(task, state=stage), task["blocked_reason"] or "", task["blocked_detail"] or "",
                             facts, decision)
    models = dict(task["models"])
    for role in ("recovery_director", "recovery_operator"):
        models[role] = ctrl.config.models()[role]
    history = {**report["legacy_history"], "manual_specs": report["manual_specs"], "findings": report["findings"],
               "contract_versions": report["contract_versions"], "note": note[:2000],
               "qualifying_cycles_proven": 0, "reason": NO_PROOF}
    path = ctrl.paths(task_id).policy
    existing = eps.episode_for(ctrl.store.conn(), task_id, failure.incident_key)
    episode_id = existing["episode_id"] if existing else new_id("ep")

    def record(conn: Any) -> None:
        atomic_write_json(path, target.data)
        ep = eps.open_or_reopen(conn, dict(task, state=stage), failure, success_markers(failure), episode_id=episode_id)
        if ep["cycles_started"] or ep["failed_cycles"]:
            raise BuildctlError(f"episode {episode_id} already has cycles; this task is not a legacy task")
        conn.execute("UPDATE recovery_episodes SET legacy_history_json=? WHERE episode_id=?",
                     (json.dumps(history, sort_keys=True), episode_id))
        eps.record_failure(conn, task_id, failure, episode_id, None, None)
        eps.start_cycle(conn, ep, calls_used(conn, task_id))

    ok = ctrl.transition(
        task, "RECOVERING", "recovery_migrated",
        {"note": note[:2000], "old_policy_hash": frozen.hash, "new_policy_hash": target.hash,
         "operational_keys_taken": report["policy"]["operational_keys_taken"], "component": failure.component,
         "kind": failure.kind, "episode_id": episode_id, "legacy_counters": report["legacy_history"]["counters"]},
        before=record, policy_hash=target.hash, models_json=json.dumps(models, sort_keys=True),
        blocked_reason=None, blocked_detail=None, pending_decision_id=None,
        ctx={"binding": DELETE, "binding_hash": DELETE,
             "recovery": {"episode_id": episode_id, "step": "direct", "resume_state": stage, "cycle": 1,
                          "corrections": 0}})
    if not ok:
        atomic_write_json(path, frozen.data)
        raise BuildctlError("task changed while migrating; its previous policy file was restored")
    return {**report, "read_only": False, "applied": True, "episode_id": episode_id, "policy_hash": target.hash}
