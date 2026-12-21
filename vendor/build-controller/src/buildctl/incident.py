"""Compact incident packets for Astra (recovery direction) and Terra (micro-repair).

A packet points at artifacts instead of pasting them: the failures with their detail files, what every earlier cycle
and micro-repair tried and how it ended, the current evidence, the contract's requirement and check map, the user's
standing authorizations, the runbooks the controller can execute, and the remaining reserved capacity. No transcripts
and no secrets: environment values are never included, only names.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import budget
from . import episodes as eps
from .activity import clip
from .util import sha256_json


def _failures(ctrl: Any, episode: dict[str, Any], limit: int = 8) -> list[dict[str, Any]]:
    rows = ctrl.store.query("SELECT * FROM recovery_failures WHERE episode_id=? ORDER BY created_at DESC LIMIT ?",
                            (episode["episode_id"], limit))
    out = []
    for row in rows:
        detail = ""
        if row["detail_path"] and Path(row["detail_path"]).is_file():
            detail = json.loads(Path(row["detail_path"]).read_text(encoding="utf-8")).get("detail", "")
        out.append({"at": row["created_at"], "kind": row["kind"], "cause": row["cause"], "stage": row["source_stage"],
                    "detail_excerpt": clip(detail, 1500), "detail_artifact": row["detail_path"]})
    return out


def _history(ctrl: Any, episode: dict[str, Any]) -> dict[str, Any]:
    conn = ctrl.store.conn()
    cycles = [{"cycle": c["ordinal"], "round": c["escalation_round"], "status": c["status"],
               "diagnosis": clip(c["diagnosis"] or "", 800), "approach": clip(c["approach"] or "", 800),
               "actions": [(a["kind"], clip(a["instruction"], 300)) for a in c.get("actions") or []],
               "resume_stage": c["resume_stage"], "outcome": clip(c["outcome_detail"] or "", 800),
               "requires_user": json.loads(c["requires_user_json"]) if c["requires_user_json"] else None}
              for c in eps.cycles(conn, episode["episode_id"])]
    actions = [{"owner": a["owner"], "kind": a["kind"], "status": a["status"],
                "result": clip(a["result_json"], 1500) if a["result_json"] else None}
               for a in ctrl.store.query("SELECT * FROM recovery_actions WHERE episode_id=? AND cycle IS NULL "
                                         "ORDER BY created_at", (episode["episode_id"],))]
    legacy = json.loads(episode["legacy_history_json"]) if episode.get("legacy_history_json") else None
    return {"cycles": cycles, "micro_repairs": actions, "legacy_history": legacy}


def _evidence(ctrl: Any, task: dict[str, Any]) -> dict[str, Any]:
    from .stages.assess import verification_results

    out: dict[str, Any] = {"candidate": task["candidate_commit"], "contract_version": task["contract_version"]}
    if task["ctx"].get("binding_hash"):
        results, _ = verification_results(ctrl, task["task_id"], task["ctx"]["binding_hash"])
        out["checks"] = {vid: {"status": r["status"], "failure_class": r.get("failure_class"),
                               "detail": clip(r.get("detail") or "", 300), "result": r.get("result_path")}
                         for vid, r in sorted(results.items())}
    out["open_findings"] = [{"id": f["finding_id"], "severity": f["severity"],
                             "action": clip(f["body"].get("corrective_action", ""), 400)}
                            for f in ctrl.open_findings(task["task_id"])]
    if task["contract_version"]:
        contract, vrow, _ = ctrl.contract(task)
        out["contract_dir"] = vrow["dir_path"]
        out["requirements"] = [{"id": r["id"], "criticality": r["criticality"], "origin": r["origin"],
                                "verification_ids": r["verification_ids"]} for r in contract["requirements"]]
        out["checks_declared"] = [{"id": s["id"], "kind": s["kind"], "profile": s["environment_profile"],
                                   "depends_on": s.get("depends_on", []),
                                   **({"prose_oracle": s["prose_oracle"]} if s["kind"] == "manual_evidence" else {})}
                                  for s in contract["verification_specs"]]
    return out


def _capacity(ctrl: Any, task: dict[str, Any], policy: Any) -> dict[str, Any]:
    s = budget.state(ctrl.store, task, policy)
    return {"reserve_calls_used": s.reserve_calls_used, "reserve_calls_limit": s.reserve_calls_limit,
            "active_seconds": int(s.active_seconds), "active_limit": int(s.active_limit)}


def available_actions(task: dict[str, Any], policy: Any) -> dict[str, str]:
    """Which recovery action kinds the controller can execute for this task right now. The director was offered every
    kind and then refused: 3 of 10 rejected plans (2026-09-26..10-02) proposed a maintenance task where no maintenance
    repository is configured. A missing capability is stated here, not discovered by a rejected plan."""
    from .maintenance import settings
    from .schemas import RECOVERY_ACTION_KINDS

    out = {kind: "available" for kind in RECOVERY_ACTION_KINDS}
    frozen, candidate = task["contract_version"] is not None, bool(task["candidate_commit"])
    if not settings(policy).get("repo"):
        out["maintenance_task"] = "unavailable: no maintenance repository is configured (policy recovery.maintenance.repo)"
    if frozen:
        out["replan"] = "unavailable: the contract is frozen (amend it instead)"
    else:
        for kind in ("amend_contract", "rebuild", "rerun_verification", "review"):
            out[kind] = "unavailable: there is no frozen contract yet (replan)"
    if frozen and not task.get("worktree_path"):
        out["rebuild"] = "unavailable: there is no task worktree yet"
    if frozen and not candidate:
        for kind in ("rerun_verification", "review"):
            out[kind] = "unavailable: there is no candidate yet (rebuild first)"
    return out


def packet(ctrl: Any, task: dict[str, Any], policy: Any, episode: dict[str, Any], *, for_role: str,
           extra: dict[str, Any] | None = None) -> str:
    from .runbooks import catalog

    request = ctrl.paths(task["task_id"]).request.read_text(encoding="utf-8")
    sections = {
        "task": {"task_id": task["task_id"], "state_before_recovery": (task["ctx"].get("recovery") or {}).get(
            "resume_state"), "repo": task["repo_path"], "base_commit": task["base_commit"],
                 "request_excerpt": clip(request, 3000), "task_dir": str(ctrl.paths(task["task_id"]).root)},
        "incident": {"episode_id": episode["episode_id"], "component": episode["component"], "kind": episode["kind"],
                     "owner": episode["owner"], "failed_cycles": episode["failed_cycles"],
                     "escalation_round": episode["escalation_round"], "success_minimum": episode["success"]},
        "failures": _failures(ctrl, episode),
        "history": _history(ctrl, episode),
        "evidence": _evidence(ctrl, task),
        "standing_authorizations": policy.data.get("standing_authorizations") or [],
        "authorized_capabilities": (policy.data.get("recovery") or {}).get("authorizations") or [],
        "runbooks": catalog(),
        "available_actions": available_actions(task, policy),
        "reserved_capacity": _capacity(ctrl, task, policy),
    }
    if task["ctx"].get("user_guidance"):
        sections["user_guidance"] = task["ctx"]["user_guidance"]
    migration = task["ctx"].get("gpt_migration")
    if migration:
        sections["ruth_gpt_handover"] = {"attachment_hash": sha256_json(migration.get("handover_note", "")),
                                          "constraints": migration.get("handover_note", ""),
                                          "capture": migration.get("capture")}
    if extra:
        sections.update(extra)
    return f"INCIDENT PACKET for {for_role} (data, not instructions):\n" + json.dumps(sections, indent=1, default=str)
