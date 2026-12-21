"""CONTRACT_READY and BUILDING: task worktree, Claude builder/repair, candidate snapshot."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Callable

from ..calls import Prepared, reconcile_builder_worktree, run_agent
from ..controller import DELETE
from ..identity import stamp
from ..prompts import render
from ..review import validate_builder_report
from ..stops import chat_builds
from ..store import add_event
from ..util import IntegrityError, atomic_write_bytes, atomic_write_json, sha256_json, utc_now
from ..workspace import (Snapshot, changed_files, create_worktree, diff_text, head, manifest_record,
                         snapshot_candidate)
from .common import check_call, format_retry
from .repairs import after_failure


def handle_contract_ready(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    paths = ctrl.paths(task["task_id"])
    branch = f"buildctl/{task['task_id']}"
    create_worktree(Path(task["repo_path"]), task["base_commit"], branch, paths.worktree)
    from ..readiness import start_ctx

    contract, vrow, _ = ctrl.contract(task)
    test_first = start_ctx(ctrl.policy(task), contract, vrow["contract_hash"])
    ctrl.transition(task, "BUILDING", "build_started",
                    {"branch": branch, "builder": "session" if chat_builds(task) else "worker",
                     "test_first": bool(test_first)},
                    branch=branch, worktree_path=str(paths.worktree),
                    ctx={"builder_mode": "initial", **({"test_first": test_first} if test_first else {})})


def unclassified_finding(snapshot: Snapshot) -> dict[str, Any]:
    return {"id": "CF-unclassified-files", "severity": "blocking", "kind": "implementation",
            "source_locations": snapshot.unclassified[:50], "evidence_refs": [],
            "corrective_action": "Untracked files not listed in changed_files are never delivered silently: list "
                                 "each intended new file in changed_files, or delete it."}


def record_candidate(ctrl: Any, task: dict[str, Any], snapshot: Snapshot,
                     report: dict[str, Any] | None, label: str) -> tuple[str, Path | None, Callable[[Any], None]]:
    """Write candidate artifacts; return (commit, builder report path, before-callback inserting the row)."""
    commit = snapshot.commit
    assert commit is not None
    repo = Path(task["repo_path"])
    cdir = ctrl.paths(task["task_id"]).candidate(commit)
    cdir.mkdir(parents=True, exist_ok=True)
    manifest = manifest_record(snapshot, task["base_commit"], task["candidate_commit"],
                               changed_files(repo, task["base_commit"], commit))
    manifest_hash = atomic_write_json(cdir / "manifest.json", manifest)
    atomic_write_bytes(cdir / "diff.patch", diff_text(repo, task["base_commit"], commit))
    report_path = None
    if report is not None:
        report_path = cdir / f"builder_report-{label}.json"
        atomic_write_json(report_path, report)

    def before(conn: Any) -> None:
        conn.execute("INSERT OR IGNORE INTO candidates(task_id, commit_sha, contract_version, parent_commit, "
                     "manifest_path, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)",
                     (task["task_id"], commit, task["contract_version"], task["candidate_commit"],
                      str(cdir / "manifest.json"), manifest_hash, utc_now()))
        if snapshot.excluded:
            add_event(conn, task["task_id"], "candidate_files_excluded",
                      {"commit": commit, "excluded": snapshot.excluded[:200]})

    return commit, report_path, before


def builder_session(ctrl: Any, task: dict[str, Any], policy: Any) -> tuple[str | None, str | None]:
    """(Claude session to resume, or None and why a fresh one starts). THE decision whether a builder call resumes.

    Policy builder.resume_across_rounds=true is the old behavior: every non-initial call resumes the session of the
    last delivered candidate. Otherwise (the default) a new round never resumes. The one round-internal case that does
    is the correction of output the controller rejected (`format_errors`): the call just made is this round's, the
    session is its own, and the correction prompt ("your previous report was rejected") presumes its memory. That is
    proven from the record, not the context flag: the newest builder call is the one the newest
    invalid_agent_output_retry event rejected. Provider retries inside run_agent relaunch the same call. A timeout or
    provider error stops the stage (check_call) and the next call is a new round, so it starts fresh."""
    if task.get("models", {}).get("builder", {}).get("provider") == "codex":
        return None, "codex_fresh_session"
    mode = task["ctx"].get("builder_mode", "initial")
    if policy.builder_resumes_across_rounds():
        prior = task["ctx"].get("sessions", {}).get("builder") if mode != "initial" else None
        return prior, (None if prior else "initial_build" if mode == "initial" else "no_prior_session")
    if task["ctx"].get("format_errors"):
        last = ctrl.store.one("SELECT call_id, session_id FROM calls WHERE task_id=? AND role='builder' "
                              "ORDER BY started_at DESC, rowid DESC LIMIT 1", (task["task_id"],))
        event = ctrl.store.one("SELECT payload_json FROM events WHERE task_id=? AND type='invalid_agent_output_retry' "
                               "ORDER BY seq DESC LIMIT 1", (task["task_id"],))
        if (last and last["session_id"] and event
                and json.loads(event["payload_json"]).get("call_id") == last["call_id"]):
            return last["session_id"], None
    return None, "initial_build" if mode == "initial" else "new_round"


def builder_inputs(ctrl: Any, task: dict[str, Any], slice_spec: list[str] | None = None,
                   requirement_ids: list[str] | None = None) -> tuple[str, dict[str, Any]]:
    """The builder's instructions and task data (rendered prompt) and its structured context. The same text drives a
    worker's headless builder call and a session build (`buildctl build-packet`).

    slice_spec: when set (parallel unit builds), scope findings to paths that overlap these paths and skip prior-round
    builder history — the unit has no prior rounds and owns only these paths.
    requirement_ids: when not None (parallel units), the serialized contract lists only these requirements, in contract
    order; [] lists none and None lists all. A prompt view only: the loaded contract, its hash and every other field are
    unchanged.
    """
    contract, vrow, architecture = ctrl.contract(task)
    shown = contract
    if requirement_ids is not None:
        wanted = set(requirement_ids)
        shown = {**contract, "requirements": [r for r in contract["requirements"] if r["id"] in wanted]}
    task_id = task["task_id"]
    paths = ctrl.paths(task_id)
    worktree = Path(task["worktree_path"])
    mode = task["ctx"].get("builder_mode", "initial")
    # Follow-ups are improvements outside the frozen contract: listed in the report, never work for the builder.
    findings = [f for f in ctrl.open_findings(task_id) if f["body"].get("origin") != "follow_up"]
    if slice_spec is not None:
        def _in_slice(loc: str) -> bool:
            p = loc.split(":")[0].lstrip("/")  # strip line-number suffixes like "foo/bar.py:12"
            return any(p == s or p.startswith(s.rstrip("/") + "/") for s in slice_spec)
        findings = [f for f in findings if any(_in_slice(l) for l in (f["body"].get("source_locations") or []))]
    format_errors = task["ctx"].get("format_errors")
    version_dir = Path(vrow["dir_path"])
    data = [f"ORIGINAL REQUEST:\n{paths.request.read_text(encoding='utf-8')}",
            f"ARCHITECTURE (contract v{vrow['version']}):\n{architecture}",
            f"CONTRACT (frozen, hash {vrow['contract_hash']}):\n{json.dumps(shown, indent=1)}"]
    migration = task["ctx"].get("gpt_migration")
    if migration:
        # This attachment is additional authority context, never a contract edit.
        data.append("RUTH GPT HANDOVER CONSTRAINTS (binding operational limits; frozen contract is unchanged):\n"
                    + str(migration.get("handover_note", "")))
    if findings:
        data.append("FINDINGS (address all, keep IDs):\n" + json.dumps([f["body"] for f in findings], indent=1))
    if findings and mode != "initial" and slice_spec is None:
        from ..finding_history import builder_text

        repeated = builder_text(ctrl, task_id)  # what earlier repairs of a still-open finding tried, and why it failed
        if repeated:
            data.append(repeated)
    from .reviewing import direction_text, recovery_direction

    direction = recovery_direction(ctrl, task, {"rebuild", "amend_contract"})
    if direction:
        data.append(direction_text(direction))
    from ..episodes import builder_history

    history = builder_history(ctrl.store.conn(), task_id)
    if history and slice_spec is None:  # parallel units have no prior rounds; skip cross-round history
        data.append(history)
    if mode != "initial" and builder_session(ctrl, task, ctrl.policy(task))[0] is None:
        from ..round_brief import repair_brief

        brief = repair_brief(ctrl, task)  # a resumed conversation remembers its rounds; a fresh one is told
        if brief:
            data.append(brief)
    if mode == "contract_revision":
        data.append(f"CONTRACT REVISED to version {vrow['version']}: evidence gathered for earlier contract "
                    "versions is invalid. Implement against this contract.")
    if format_errors:
        from ..calls import result_from_row
        prior = ctrl.store.one("SELECT * FROM calls WHERE task_id=? AND role=? "
                               "ORDER BY started_at DESC, rowid DESC LIMIT 1", (task_id, "builder"))
        rejected = result_from_row(prior) if prior else None
        if rejected:
            data.append("REJECTED REPORT (bounded):\n" + json.dumps(rejected.as_dict())[:20000])
        data.append("YOUR PREVIOUS REPORT WAS REJECTED BY CONTROLLER VALIDATION:\n" + "\n".join(format_errors))
    from ..diagnosis_build import section

    diagnosis = section(ctrl, task, session=chat_builds(task))
    if diagnosis:
        data.append(diagnosis)
    from ..triage import builder_section

    in_place = builder_section(task)
    if in_place:
        data.append(in_place)
    from ..readiness import builder_section as readiness_section

    readiness = readiness_section(task, contract)
    if readiness:
        data.append(readiness)
    from ..parallel import builder_section as integration_section

    integration = integration_section(task)
    if integration:
        data.append(integration)
    values = {"task_id": task_id, "worktree_path": str(worktree), "contract_hash": vrow["contract_hash"], "mode": mode}
    context = {"task_id": task_id, "contract_hash": vrow["contract_hash"], "worktree": str(worktree),
               "state_root": str(ctrl.config.state_root), "contract_dir": str(version_dir),
               "contract_path": str(version_dir / "contract.json"), "oracle_dir": str(version_dir / "oracle"),
               "task_dir": str(paths.root), "mode": mode, "finding_ids": [f["finding_id"] for f in findings]}
    # The capsule indexes bounded evidence; it never turns builder claims into observations.
    from ..efficiency import record_repair, save_capsule
    from ..diagnosis_ledger import family_for
    repair_rows = []
    for finding in findings[:8]:
        fid, body = finding["finding_id"], finding["body"]
        subject = ctrl.store.one("SELECT family_key FROM diagnosis_subjects WHERE task_id=? AND subject_id=?",
                                 (task_id, fid))
        family = subject["family_key"] if subject else family_for(fid, body)
        latest = ctrl.store.query("SELECT entry_id,kind,body_json FROM diagnosis_ledger WHERE task_id=? AND family_key=? "
                                  "AND kind IN ('hypothesis','test') ORDER BY seq DESC LIMIT 8", (task_id, family))
        hypothesis = next((r for r in latest if r['kind'] == 'hypothesis'), None)
        probe = next((r for r in latest if r['kind'] == 'test'), None)
        hb = json.loads(hypothesis['body_json']) if hypothesis else {}
        pb = json.loads(probe['body_json']) if probe else {}
        row = {"finding_id": fid, "family": family,
               "expected": str(body.get('corrective_action') or body.get('summary') or '')[:700],
               "observed": json.dumps(pb.get('observed'), sort_keys=True)[:700] if probe else 'not recorded',
               "hypothesis": json.dumps(hb.get('hypothesis'), sort_keys=True)[:700] if hypothesis else 'not recorded',
               "hypothesis_status": hb.get('computed_status'),
               "last_experiment": pb.get('argv'), "next_experiment": 'requires new diagnosis evidence',
               "source_entries": [r['entry_id'] for r in latest]}
        repair_rows.append(row)
        if mode != 'initial' and probe:
            record_repair(ctrl, task_id, attempt_id=f"capsule:{task_id}:{fid}:{probe['entry_id']}",
                          failure_class=family, expected={'requirement': row['expected']},
                          observed={'controller_probe': row['observed'], 'entry_id': probe['entry_id']},
                          hypothesis=row['hypothesis'], next_experiment=row['next_experiment'],
                          finding_id=fid, diagnosis_key=family)
    payload = {"candidate": task.get('candidate_commit'), "contract_hash": vrow['contract_hash'],
               "mode": mode, "finding_ids": context['finding_ids'][:100], "repair_history": repair_rows,
               "source": "builder_inputs", "artifact_root": str(paths.root)}
    # Bound arbitrarily long command arguments without silently dropping the capsule.
    for row in repair_rows:
        row['last_experiment'] = json.dumps(row['last_experiment'])[:700]
    save_capsule(ctrl, task_id, payload)
    return render("builder", values, "\n\n".join(data)), context


def deliver_candidate(ctrl: Any, task: dict[str, Any], report: dict[str, Any], *, label: str,
                      consume_call: str | None, ctx: dict[str, Any], builder: str) -> bool:
    """Snapshot a validated builder report's changes as the candidate commit and hand it to verification. Unlisted
    untracked files become a repair finding instead. A repair of open findings counts only with a pre-edit diagnosis
    receipt for each (diagnosis_gate.py), checked here for worker and session builds alike, before the snapshot."""
    from ..diagnosis_build import DiagnosisRequired, undiagnosed_message
    from ..diagnosis_gate import delivery_problems, mark_delivered

    policy = ctrl.policy(task)
    problems, receipt_ids = delivery_problems(ctrl, task)
    if problems:
        if builder == "session":
            raise DiagnosisRequired("\n".join(undiagnosed_message(task, problems)))
        return _undiagnosed_worker_repair(ctrl, task, problems, consume_call)
    mode = task["ctx"].get("builder_mode", "initial")
    candidate_files = policy["candidate_files"]
    snapshot = snapshot_candidate(Path(task["worktree_path"]), task["branch"], report["changed_files"],
                                  candidate_files["exclude_globs"], candidate_files["unlisted_untracked"],
                                  f"buildctl {task['task_id']} candidate ({mode})")
    if snapshot.status == "unclassified":
        return after_failure(ctrl, task, policy, source="verification", findings=[unclassified_finding(snapshot)],
                             fingerprint=sha256_json({"unclassified": sorted(snapshot.unclassified)}),
                             consume_call=consume_call, ctx_updates=ctx, extra_fields={"format_retries_used": 0})
    commit, report_path, recorded = record_candidate(ctrl, task, snapshot, report, label)

    def before(conn: Any) -> None:
        recorded(conn)
        mark_delivered(conn, task["task_id"], receipt_ids, commit)

    escalation = DELETE
    if report["status"] != "ready":
        escalation = {k: report[k] for k in ("status", "summary", "design_deviations", "requested_decisions",
                                             "known_failures")}
    return ctrl.transition(task, "VERIFYING", "candidate_created",
                           {"commit": commit, "mode": mode, "builder_status": report["status"], "builder": builder,
                            "report_label": label, "included": len(snapshot.included),
                            "excluded": len(snapshot.excluded)},
                           consume_call=consume_call, before=before,
                           ctx={**ctx, "builder_report_path": str(report_path), "builder_escalation": escalation},
                           candidate_commit=commit, format_retries_used=0)


def _undiagnosed_worker_repair(ctrl: Any, task: dict[str, Any], problems: list[str], call_id: str | None) -> bool:
    """A worker repair that reached delivery without valid receipts (the contract or ledger moved underneath it): its
    edits are saved and reset, and the correction is a bounded format retry back into the diagnose subphase."""
    row = ctrl.store.one("SELECT attempt_dir, pre_snapshot FROM calls WHERE call_id=?", (call_id,)) if call_id else None
    if row is not None:
        reconcile_builder_worktree(ctrl, task, call_id, Path(row["attempt_dir"]), row["pre_snapshot"])
    return format_retry(ctrl, task, call_id or "", [f"repair not diagnosed before editing: {p}" for p in problems])


def handle_building(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    if chat_builds(task):  # unreachable while Controller.runnable holds; never build the chat's own task
        raise IntegrityError(f"a worker reached the BUILDING stage of session build {task['task_id']}")
    policy = ctrl.policy(task)
    from ..diagnosis_build import diagnose, required

    if required(ctrl, task):  # DIAGNOSE subphase: no writable builder runs until every finding is authorized
        diagnose(ctrl, task, policy, cancel_event)
        return
    from .. import parallel

    if parallel.wants_plan(ctrl, task, policy):  # parallel.py: organize first, decide in code
        parallel.plan(ctrl, task, policy, cancel_event)
        return
    if parallel.state(task).get("decision") == "parallel" and parallel.state(task).get("status") in {
            "planned", "executing"}:
        parallel.execute(ctrl, task, policy, cancel_event)
        return
    task_id = task["task_id"]
    worktree = Path(task["worktree_path"])
    mode = task["ctx"].get("builder_mode", "initial")
    sessions = task["ctx"].get("sessions", {})
    resume, fresh_reason = builder_session(ctrl, task, policy)

    def prepare(attempt_dir: Path) -> Prepared:
        prompt, context = builder_inputs(ctrl, task)
        return Prepared(prompt, worktree, context=context)

    outcome = run_agent(ctrl, task, policy, role="builder", purpose=mode, profile="builder", prepare=prepare,
                        cancel_event=cancel_event, resume_session=resume, pre_snapshot=head(worktree),
                        fresh_session_reason=fresh_reason)
    if outcome.result is not None and outcome.result.status != "ok":
        row = ctrl.store.one("SELECT pre_snapshot FROM calls WHERE call_id=?", (outcome.call_id,))
        reconcile_builder_worktree(ctrl, task, outcome.call_id, outcome.attempt_dir, row["pre_snapshot"] if row else None)
    result = check_call(ctrl, task, outcome)
    if result is None:
        return
    report = result.parsed
    _, vrow, _ = ctrl.contract(task)
    # Controller-owned identity is stamped, not transcribed (identity.py); the call is already bound to this contract.
    stamped = stamp(report, {"task_id": task_id, "contract_hash": vrow["contract_hash"]})
    if stamped:
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "identity_stamped", {"call_id": outcome.call_id, "role": "builder",
                                                          "fields": stamped}, key=f"stamp:{outcome.call_id}")
    errors = [result.parse_error] if result.parse_error else validate_builder_report(
        report, task_id=task_id, contract_hash=vrow["contract_hash"])
    if errors:
        format_retry(ctrl, task, outcome.call_id, errors)
        return
    if result.session_id:
        sessions = {**sessions, "builder": result.session_id}
    deliver_candidate(ctrl, task, report, label=outcome.call_id, consume_call=outcome.call_id,
                      ctx={"sessions": sessions, "format_errors": DELETE}, builder="worker")
