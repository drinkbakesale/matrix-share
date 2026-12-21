"""Milestone summaries for `buildctl wait`: what the controller decided, the evidence behind it, what runs next."""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any

from . import budget
from .activity import clip
from .decisions import RESUMABLE
from .stages.assess import verification_results
from .stops import chat_builds
from .util import BuildctlError

# Transitions that only start (or retry) a stage. The stage's outcome is the milestone.
START_TRANSITIONS = {"planning_started", "build_started", "task_resumed", "user_answered",
                     "invalid_agent_output_retry"}
# ...except a session build's first BUILDING: the build is the chat's own next step, so reaching it is the milestone.
STOP_STATUS = {"ACCEPTED": "accepted", "BLOCKED": "blocked", "CANCELLED": "cancelled", "NEEDS_USER": "needs_user"}
REVIEW_OUTCOMES = {"routine_approval_needs_astra", "routine_review_escalated", "task_accepted", "diagnostic_repair",
                   "contract_revised", "acceptance_gate_violation", "acceptance_stale"}
LABELS = {
    "contract_frozen": "Astra froze the contract",
    "candidate_created": "Claude builder finished",
    "candidate_changed": "candidate changed; checks rerun",
    "verification_passed": "controller checks passed",
    "routine_approval_needs_astra": "routine reviewer done; Astra review required",
    "routine_review_escalated": "routine reviewer escalated to Astra",
    "repair_limit_diagnostic": "repair allowance used; Astra diagnosing",
    "diagnostic_repair": "Astra diagnosis sent back to the builder",
    "builder_escalation": "builder raised a design question; Astra reviewing",
    "contract_revised": "Astra revised the contract",
    "policy_rebound": "operator moved the task onto the installed policy",
    "task_accepted": "ACCEPTED",
    "task_blocked": "BLOCKED",
    "task_cancelled": "CANCELLED",
}
_SHOWN_KEYS = {"from", "to", "reasons", "violations", "binding", "binding_hash", "fingerprint"}


# Operator actions on a stopped task are activity, not milestones: the stop they follow stays the one reported.
OPERATOR_EVENTS = {"policy_rebound", "environment_restored"}


def is_milestone(event: dict[str, Any]) -> bool:
    payload = event["payload"]
    start = event["type"] in START_TRANSITIONS and not (event["type"] == "build_started"
                                                        and payload.get("builder") == "session")
    return "from" in payload and "to" in payload and not start and event["type"] not in OPERATOR_EVENTS


def label(kind: str, payload: dict[str, Any]) -> str:
    if kind == "repair_requested":
        text = ("controller checks failed; builder repairing" if payload.get("source") == "verification"
                else "reviewer requested changes; builder repairing")
        if payload.get("granted_repair"):
            text += f" (extra repair {payload['granted_repair']} of {payload['granted_repairs']})"
        return text
    return LABELS.get(kind, kind.replace("_", " "))


def _stage(task: dict[str, Any], state: str) -> str:
    models = task["models"]
    return {
        "QUEUED": "queued for Astra planning",
        "PLANNING": f"Astra planning ({models['architect']['model']})",
        "CONTRACT_READY": "preparing the task worktree",
        "BUILDING": ("your chat builds it (session build)" if chat_builds(task)
                     else f"Claude builder ({models['builder']['model']})"),
        "VERIFYING": "controller checks on a fresh export of the candidate",
        "REVIEWING": f"routine review ({models['routine_reviewer']['model']})",
        "ASTRA_REVIEWING": f"Astra review ({models['astra_reviewer']['model']})",
        "RECOVERING": "recovery (Terra micro-repair or Astra-directed cycle)",
        "WAITING_DEPENDENCY": "parked until a dependency answers",
    }[state]


def _contract(ctrl: Any, task: dict[str, Any], payload: dict[str, Any]) -> list[str]:
    contract, _, _ = ctrl.contract(task, payload["version"])
    required = sum(1 for r in contract["requirements"] if r["criticality"] == "required")
    return [clip(f"  {contract['objective']}", 300),
            clip(f"  {len(contract['requirements'])} requirement(s), {required} required; checks: "
                 + ", ".join(s["id"] for s in contract["verification_specs"]), 300)]


def _builder(ctrl: Any, task: dict[str, Any], event: dict[str, Any]) -> list[str]:
    payload, task_id = event["payload"], task["task_id"]
    commit = payload["commit"]
    lines = [f"  status {payload['builder_status']} · mode {payload['mode']} · candidate {commit[:12]} · "
             f"{payload['included']} file(s)"]
    if payload.get("builder") == "session":
        lines.append("  built in the chat that submitted the task (no controller builder call)")
        label = payload["report_label"]
    else:
        call = ctrl.store.one("SELECT call_id, model, reported_model FROM calls WHERE task_id=? AND role='builder' "
                              "AND finished_at IS NOT NULL AND finished_at<=? ORDER BY started_at DESC LIMIT 1",
                              (task_id, event["created_at"]))
        if call is None:
            raise BuildctlError(f"candidate_created at event {event['seq']} has no finished builder call")
        lines.append(f"  model: requested {call['model']}, reported {call['reported_model'] or 'not reported'}")
        if call["reported_model"] and call["reported_model"] != call["model"]:
            lines.append(f"  WARNING: the builder reported {call['reported_model']}, not the configured "
                         f"{call['model']}")
        label = call["call_id"]
    report_path = ctrl.paths(task_id).candidate(commit) / f"builder_report-{label}.json"
    if not report_path.is_file():
        raise BuildctlError(f"builder report missing: {report_path}")
    report = json.loads(report_path.read_text(encoding="utf-8"))
    lines += [clip(f"  {report['summary']}", 400), clip("  changed: " + ", ".join(report["changed_files"]), 300)]
    lines += [clip(f"  dev check {c['outcome']}: {c['command']}") for c in report["development_checks"][:5]]
    for key in ("known_failures", "design_deviations", "requested_decisions"):
        if report.get(key):
            lines.append(clip(f"  {key.replace('_', ' ')}: {json.dumps(report[key])}", 400))
    return lines


def _checks(ctrl: Any, task_id: str, binding_hash: str) -> list[str]:
    results, _ = verification_results(ctrl, task_id, binding_hash)
    lines = []
    for vid, result in sorted(results.items()):
        failed = result.get("failed_test_ids") or []
        why = "" if result["status"] == "passed" else f" ({result.get('failure_class')}" + (
            f": {', '.join(failed[:5])})" if failed else ")")
        lines.append(clip(f"  {'✓' if result['status'] == 'passed' else '✗'} {vid} {result['status']}{why}"))
    return lines


def _findings(ctrl: Any, task_id: str, ids: list[str]) -> list[str]:
    lines = []
    for finding_id in ids:
        row = ctrl.store.one("SELECT body_json FROM findings WHERE task_id=? AND finding_id=?", (task_id, finding_id))
        if row is None:
            lines.append(f"  - {finding_id} (finding record missing)")
            continue
        body = json.loads(row["body_json"])
        lines.append(clip(f"  - {finding_id} [{body['severity']}] {body['corrective_action']}", 300))
        if body.get("source_locations"):
            lines.append(clip("    at: " + ", ".join(body["source_locations"]), 300))
    return lines


def _review(ctrl: Any, task: dict[str, Any], event: dict[str, Any]) -> list[str]:
    row = ctrl.store.one("SELECT * FROM reviews WHERE task_id=? AND created_at<=? ORDER BY created_at DESC LIMIT 1",
                         (task["task_id"], event["created_at"]))
    if row is None:
        raise BuildctlError(f"{event['type']} at event {event['seq']} has no recorded review")
    model = task["models"][row["role"]]["model"]
    valid = "" if row["valid"] else f" (INVALID: {clip(row['invalid_reasons_json'], 300)})"
    lines = [f"  {row['role']} ({model}) recommended {row['recommendation']}{valid}"]
    path = Path(row["result_path"]) if row["result_path"] else None
    if path is None or not path.is_file():
        raise BuildctlError(f"review {row['id']} result missing: {path}")
    parsed = json.loads(path.read_text(encoding="utf-8")).get("parsed")
    if not isinstance(parsed, dict):
        raise BuildctlError(f"review {row['id']} result at {path} has no parsed review")
    statuses = Counter(str(r.get("status")) for r in parsed.get("requirement_findings") or [])
    if statuses:
        lines.append("  requirements: " + ", ".join(f"{n} {s}" for s, n in sorted(statuses.items())))
    lines += [clip(f"  - {f.get('id')} [{f.get('severity')}] {f.get('corrective_action', '')}", 300)
              for f in (parsed.get("findings") or [])[:8]]
    return lines


def _reasons(payload: dict[str, Any]) -> list[str]:
    lines = [clip(f"  - {r.get('code')}: {r.get('detail', '')}") for r in payload.get("reasons") or []
             if isinstance(r, dict)]
    return lines + [clip(f"  - {v}") for v in payload.get("violations") or []]


def _blocked(ctrl: Any, task: dict[str, Any], payload: dict[str, Any], prog: str) -> list[str]:
    task_id, reason = task["task_id"], payload["reason"]
    lines = [f"  reason: {reason}", clip(f"  detail: {payload.get('detail', '')}", 800)]
    decision_id = payload.get("decision_id")
    if decision_id:
        row = ctrl.store.one("SELECT kind, question_json, status FROM decisions WHERE decision_id=?", (decision_id,))
        if row is None:
            raise BuildctlError(f"blocked event names decision {decision_id}, which is not recorded")
        lines += [f"  decision {decision_id} ({row['kind']}, {row['status']}):",
                  clip("  " + json.dumps(json.loads(row["question_json"]), sort_keys=True), 1500),
                  f"  answer: {prog} answer {task_id} --file answer.json  with "
                  f'{{"decision_id": "{decision_id}", "choice": "...", "text": "..."}}']
    elif reason == "repair_limit":
        lines.append(f"  to authorize more repair attempts (N stated by the user): {prog} resume {task_id} "
                     "--grant-repairs N")
    elif reason in RESUMABLE:
        grant = " --grant-calls N" if reason == "budget_exhausted" else ""
        lines.append(f"  after fixing the cause: {prog} resume {task_id}{grant}")
    else:
        lines.append(f"  not resumable: read the report, then `{prog} cancel {task_id}` and resubmit a revised request")
    return [*lines, f"  report: {ctrl.paths(task_id).report}"]


def _accepted(ctrl: Any, task: dict[str, Any]) -> list[str]:
    from .presentation import outcome
    result = outcome(ctrl, task["task_id"])
    return [f"  candidate {task['candidate_commit']} on branch {task['branch']}",
            f"  worktree {task['worktree_path']}",
            f"  report {ctrl.paths(task['task_id']).report}",
            f"  {result['summary']}: {result['quality_reason']}"]


def _usage(ctrl: Any, task: dict[str, Any]) -> str:
    state = budget.state(ctrl.store, task, ctrl.policy(task))
    return (f"  usage: {state.calls_used}/{state.calls_limit} model calls · {state.tokens_known:,} provider-reported "
            f"tokens · {state.unknown_usage_calls} call(s) with unknown usage")


def summarize(ctrl: Any, task_id: str, event: dict[str, Any], prog: str = "buildctl") -> list[str]:
    task = ctrl.task(task_id)
    kind, payload = event["type"], event["payload"]
    lines = [f"■ {label(kind, payload)}  [{payload['from']} → {payload['to']}]"]
    if kind == "contract_frozen":
        lines += _contract(ctrl, task, payload)
    elif kind == "candidate_created":
        lines += _builder(ctrl, task, event)
    elif kind == "verification_passed":
        lines += _checks(ctrl, task_id, payload["binding_hash"])
        if payload.get("mandatory_reasons"):
            lines.append("  Astra required: " + ", ".join(payload["mandatory_reasons"]))
    elif kind == "repair_requested":
        if payload.get("source") == "review":
            lines += _review(ctrl, task, event)
        lines += _findings(ctrl, task_id, payload["findings"])
    elif kind == "task_blocked":
        lines += _blocked(ctrl, task, payload, prog)
    elif kind == "task_cancelled":
        lines.append(f"  cancelled while {payload.get('previous')}")
    elif kind == "dependency_wait" and payload.get("circuit_open"):
        from .stops import park_next, park_summary, parked

        lines.append(clip(f"  {payload.get('component')}: {payload.get('cause', '')}", 400))
        if parked(task):
            lines += [clip(f"  {park_summary(task)}", 400), "  nothing is scheduled to end this wait; it needs you:",
                      f"  {park_next(task, prog)}", f"  or: {prog} cancel {task_id}"]
    else:
        if kind in REVIEW_OUTCOMES:
            lines += _review(ctrl, task, event)
        lines += _reasons(payload)
        if kind == "task_accepted":
            lines.append(f"  accepted by {payload['accepted_by']}")
            lines += _accepted(ctrl, task)
        else:
            extra = {k: v for k, v in payload.items() if k not in _SHOWN_KEYS}
            if extra:
                lines.append(clip("  " + json.dumps(extra, sort_keys=True), 300))
    to = payload["to"]
    lines.append(_usage(ctrl, task) if to in STOP_STATUS else f"  now: {_stage(task, to)}")
    return lines
