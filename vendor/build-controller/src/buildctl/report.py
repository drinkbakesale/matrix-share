"""Completion report: status first, then behavior, candidate, requirement outcomes, limits, reviewers, usage."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import budget
from .contracts import required_ids
from .stages.assess import verification_results


def _table(headers: list[str], rows: list[list[Any]]) -> list[str]:
    out = ["| " + " | ".join(headers) + " |", "|" + "---|" * len(headers)]
    for row in rows:
        out.append("| " + " | ".join(str(c).replace("|", "/").replace("\n", " ") for c in row) + " |")
    return out


def render_report(ctrl: Any, task_id: str) -> str:
    task = ctrl.task(task_id)
    store = ctrl.store
    state = task["state"]
    from .presentation import outcome
    result = outcome(ctrl, task_id)
    headline = {
        "ACCEPTED": f"ACCEPTED — accepted by {task['accepted_by']}. {result['summary']}.",
        "BLOCKED": f"BLOCKED — {task['blocked_reason']}: {task['blocked_detail']}",
        "NEEDS_USER": f"NEEDS USER — {task['blocked_detail']}",
        "CANCELLED": "CANCELLED — this task can never be accepted.",
    }.get(state, f"IN PROGRESS — {state}")
    lines = [f"# Task {task_id}", "", f"**Status:** {headline}", ""]
    lines += [f"**Quality:** {result['quality']} — {result['quality_reason']}",
              f"**Delivery:** {result['delivery']}", f"**Disposition:** {result['disposition']}", ""]
    fake = any(m["provider"] == "fake" for m in task["models"].values())
    if fake:
        lines += ["> FAKE PROVIDERS: scripted adapters produced every agent output. No real model reviewed this task.",
                  ""]
    contract = vrow = None
    try:
        if task["contract_version"]:
            contract, vrow, _ = ctrl.contract(task)
    except Exception as exc:
        lines += [f"**Contract integrity problem:** {exc}", ""]
    lines += ["## Intended behavior", contract["objective"] if contract else "(no frozen contract)", ""]
    binding = task["ctx"].get("binding")
    lines += ["## Candidate",
              f"- repository: `{task['repo_path']}` base `{task['base_commit']}` ({task['base_ref']})",
              f"- candidate commit: `{task['candidate_commit']}` on branch `{task['branch']}`",
              f"- worktree: `{task['worktree_path']}`",
              f"- contract: v{task['contract_version']} `{vrow['contract_hash'] if vrow else None}`",
              f"- provenance: {json.dumps(task['provenance'])}",
              f"- verification binding: `{json.dumps(binding, sort_keys=True) if binding else None}`", ""]
    results: dict[str, dict[str, Any]] = {}
    if binding:
        results, _ = verification_results(ctrl, task_id, task["ctx"]["binding_hash"])
    reviews = store.query("SELECT * FROM reviews WHERE task_id=? ORDER BY created_at", (task_id,))
    last_valid = next((r for r in reversed(reviews) if r["valid"] and r["candidate_commit"] == task["candidate_commit"]
                       and binding and r["binding_hash"] == task["ctx"]["binding_hash"]), None)
    review_rows: dict[str, str] = {}
    if last_valid and last_valid["result_path"] and Path(last_valid["result_path"]).is_file():
        parsed = json.loads(Path(last_valid["result_path"]).read_text())["parsed"]
        review_rows = {r["requirement_id"]: r["status"] for r in parsed["requirement_findings"]}
    limitations = []
    if contract:
        rows = []
        for req in contract["requirements"]:
            statuses = {v: results.get(v, {}).get("status", "not_run") for v in req["verification_ids"]}
            rows.append([req["id"], req["criticality"], req["evidence_kind"], json.dumps(statuses),
                         review_rows.get(req["id"], "not reviewed")])
            if req["criticality"] == "required" and (any(s != "passed" for s in statuses.values())
                                                    or review_rows.get(req["id"]) != "verified"):
                limitations.append(f"required requirement {req['id']} is not verified on the current binding")
            if req["evidence_kind"] in {"semantic", "visual"}:
                limitations.append(f"{req['id']} depends on {req['evidence_kind']} judgment: passing tests are not a "
                                   "semantic benchmark result")
        lines += ["## Requirement outcomes"] + _table(
            ["requirement", "criticality", "evidence", "controller verification", "latest valid review"], rows) + [""]
        for spec in contract["verification_specs"]:
            if spec["network_policy"] != "allowed":
                limitations.append(f"{spec['id']} network_policy={spec['network_policy']} is recorded, not enforced")
    calls = store.query("SELECT * FROM calls WHERE task_id=? ORDER BY started_at", (task_id,))
    if any(c["provider"] == "codex" for c in calls):
        limitations.append("Codex does not report serving model identity; Codex roles record the requested model only")
    unresolved = store.query("SELECT * FROM disagreements WHERE task_id=? AND status='unresolved'", (task_id,))
    if unresolved:
        limitations.append(f"{len(unresolved)} unresolved reviewer disagreement(s): {[d['id'] for d in unresolved]}")
    limitations.append("Acceptance records a decision. Quality and delivery above describe the available evidence; "
                       "an exception does not establish passing checks or a working deployment.")
    lines += ["## Material limitations"] + [f"- {item}" for item in dict.fromkeys(limitations)] + [""]
    follow_ups = [r for r in store.query("SELECT finding_id, body_json FROM findings WHERE task_id=? AND "
                                         "severity='nonblocking' ORDER BY finding_id", (task_id,))
                  if json.loads(r["body_json"]).get("origin") == "follow_up"]
    if follow_ups:
        lines += ["## Follow-ups (outside the contract; never sent to the builder)"] + [
            f"- `{r['finding_id']}` {json.loads(r['body_json'])['corrective_action'][:400]}" for r in follow_ups] + [""]
    drafts = store.query("SELECT draft_id, trigger, finding_id, episode_id, export_path, export_error FROM lesson_drafts "
                         "WHERE task_id=? ORDER BY created_at", (task_id,))
    if drafts:
        lines += ["## Lesson drafts (a repair fixed these; accept, record as a repeat, or reject: "
                  "`python3 ~/.claude/hooks/lessons.py drafts`)"] + [
            f"- `{d['draft_id']}` {d['trigger']}: {d['finding_id'] or d['episode_id']} -> "
            + (f"EXPORT FAILED: {d['export_error'][:200]}" if d["export_error"] and not d["export_path"]
               else (d["export_path"] or "not yet exported")) for d in drafts] + [""]
    lines += ["## Reviews"] + _table(
        ["review", "role", "purpose", "recommendation", "valid", "audit", "candidate"],
        [[r["id"], r["role"], r["purpose"], r["recommendation"], bool(r["valid"]), bool(r["audit_selected"]),
          (r["candidate_commit"] or "")[:12]] for r in reviews]) + [""]
    models = {c["role"]: (c["provider"], c["model"], c["reported_model"]) for c in calls}
    lines += ["Models (provider, requested, reported): " + json.dumps(models), ""]
    usage = budget.summary(store, task_id)
    try:
        policy = ctrl.policy(task)
    except Exception as exc:
        policy = None
        lines += [f"**Policy integrity problem:** {exc}. Budget limits cannot be shown from a tampered snapshot.", ""]
    lines += ["## Resource usage"] + _table(
        ["role/stage", "calls", "known usage", "unknown usage", "input", "cached/cache-read", "output", "reasoning",
         "seconds", "reported cost estimate USD"],
        [[k, g["calls"], g["calls_with_known_usage"], g["calls_with_unknown_usage"], g["input_tokens"],
          g["cached_input_tokens"] + g["cache_read_input_tokens"], g["output_tokens"], g["reasoning_tokens"],
          round(g["seconds"], 1), round(g["reported_cost_usd_estimate"], 4)] for k, g in sorted(usage.items())]) + [""]
    if policy is not None:
        state_now = budget.state(store, task, policy)
        lines += [f"Budget: {state_now.calls_used}/{state_now.calls_limit} calls; {state_now.tokens_known} known tokens; "
                  f"{state_now.unknown_usage_calls} call(s) with unknown usage (reserved "
                  f"{state_now.tokens_reserved_unknown} tokens).", ""]
        if state_now.coordinated:
            lines += [f"Pools: normal {state_now.normal_calls_used}/{state_now.normal_calls_limit} calls; recovery reserve "
                      f"{state_now.reserve_calls_used}/{state_now.reserve_calls_limit}; {state_now.probe_calls} dependency "
                      f"probe(s) (not counted). Active work {int(state_now.active_seconds)}s of "
                      f"{int(state_now.active_limit)}s; unattended lifetime {int(state_now.lifetime_seconds)}s of "
                      f"{int(state_now.lifetime_limit)}s; waiting for the user {int(state_now.user_wait_seconds)}s.", ""]
    from .episodes import summary as episode_summary

    episodes = episode_summary(store.conn(), task_id)
    if episodes:
        lines += ["## Recovery"] + _table(
            ["component", "kind", "owner", "status", "cycles", "failed cycles", "retries", "Terra repairs", "migrated"],
            [[e["component"], e["kind"], e["owner"], e["status"], e["cycles_started"], e["failed_cycles"],
              e["deterministic_used"], e["micro_repairs_used"], e["migrated_from_legacy"]] for e in episodes]) + [""]
        for e in episodes:
            lines += [f"- {e['component']} cycle {c['cycle']} {c['status']}: {c['approach'] or ''} {c['outcome']}".rstrip()
                      for c in e["cycles"]]
        lines += ["Deterministic retries, Terra repairs and provider waits are not cycles. The user is asked only after "
                  "three Astra-directed cycles fail on the same obstruction.", ""]
    lines += ["Token counts from subscription CLIs are provider reports, not bills; unknown usage is not zero.", ""]
    lines += ["## Reproduce"]
    for vid, result in sorted(results.items()):
        lines.append(f"- `{vid}` {result['status']} ({result.get('failure_class')}): argv "
                     f"`{json.dumps(result.get('command_argv', []))}` stdout `{result.get('stdout_artifact')}` "
                     f"report `{result.get('report_artifact')}`")
    lines += [f"- `git -C {task['repo_path']} show --stat {task['candidate_commit']}`",
              f"- `buildctl status {task_id}` / `buildctl report {task_id}`", ""]
    if task["pending_decision_id"]:
        decision = store.one("SELECT * FROM decisions WHERE decision_id=?", (task["pending_decision_id"],))
        lines += ["## Pending decision", f"`{decision['decision_id']}` ({decision['kind']})", "```json",
                  json.dumps(json.loads(decision["question_json"]), indent=1)[:6000], "```",
                  f"Answer with `buildctl answer {task_id} --file answer.json` containing "
                  f'{{"decision_id": "{decision["decision_id"]}", "choice": "...", "text": "..."}}', ""]
    events = store.events(task_id)[-30:]
    lines += ["## Recent controller events"] + [f"- {e['created_at']} {e['type']} {e['payload_json'][:200]}"
                                                 for e in events]
    from .diagnosis_report import report_lines

    lines += report_lines(ctrl, task_id)
    return "\n".join(lines) + "\n"
