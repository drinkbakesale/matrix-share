"""VERIFYING: independent checks on a fresh export of the exact candidate, then deterministic routing.

Evidence is a dependency graph. Executable checks run in dependency order; a check whose prerequisite did not pass is
recorded as not run rather than failed. A materialized oracle runs only after its own approval (oracles.py), and review
evidence is never "unavailable": it is produced by the named reviewer in the next stage.
"""

from __future__ import annotations

import json
import re
import threading
from pathlib import Path
from typing import Any

from .. import external_jobs, oracles
from ..contracts import dependency_order
from ..controller import DELETE
from ..gates import required_spec_ids
from ..routing import route_after_verification
from ..shadow.capture import capture as shadow_capture
from ..shadow.capture import observe as shadow_observe
from ..store import add_event
from ..util import atomic_write_json, new_id, read_json, sha256_json, utc_now
from ..verification import (VerifyContext, _base_result, environment_fingerprint, prepare_oracle_copy,
                            protected_paths_result, run_spec)
from ..workspace import (attach_history, changed_files, export_commit, hide_prepared_paths, snapshot_candidate,
                         untracked_paths, worktree_matches)
from .assess import compute_assessment
from .building import record_candidate, unclassified_finding
from .common import DEFERRED_FOR_DESIGN_QUESTION, UNAVAILABLE_CLASSES, verification_finding
from .repairs import after_failure

PENDING_APPROVAL = "oracle_pending_approval"
DEPENDENCY_NOT_PASSED = "dependency_not_passed"


def _resnapshot(ctrl: Any, task: dict[str, Any], policy: Any, detail: str) -> None:
    """The worktree no longer equals the verified candidate: capture a new candidate; old evidence is stale."""
    report_path = task["ctx"].get("builder_report_path")
    report = read_json(report_path) if report_path and Path(report_path).is_file() else None
    files = policy["candidate_files"]
    snapshot = snapshot_candidate(Path(task["worktree_path"]), task["branch"],
                                  report["changed_files"] if report else [], files["exclude_globs"],
                                  files["unlisted_untracked"], f"buildctl {task['task_id']} candidate (changed)")
    if snapshot.status == "unclassified":
        after_failure(ctrl, task, policy, source="verification", findings=[unclassified_finding(snapshot)],
                      fingerprint=sha256_json({"unclassified": sorted(snapshot.unclassified)}))
        return
    commit, _, before = record_candidate(ctrl, task, snapshot, None, "changed")
    ctrl.transition(task, "VERIFYING", "candidate_changed", {"previous": task["candidate_commit"], "new": commit,
                                                              "detail": detail},
                    before=before, candidate_commit=commit)


def handle_verifying(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    from ..environments import verification_policy
    from ..envprep import prepare_checkout

    policy = ctrl.policy(task)
    runtime_policy = verification_policy(policy, task)
    contract, vrow, _ = ctrl.contract(task)
    task_id, commit = task["task_id"], task["candidate_commit"]
    repo, worktree = Path(task["repo_path"]), Path(task["worktree_path"])
    matches, detail = worktree_matches(worktree, commit, policy["candidate_files"]["exclude_globs"])
    if not matches:
        _resnapshot(ctrl, task, policy, detail)
        return
    run_id = new_id("vrun")
    run_dir = ctrl.paths(task_id).candidate(commit) / "verification" / run_id
    checkout, oracle_dir = run_dir / "checkout", run_dir / "oracle"
    export_commit(repo, commit, checkout)
    # A check may need a known commit's version of a file — a red-green
    # regression restoring the base source, for instance. An export has no
    # history, so give it read-only access to the repository's objects.
    history = attach_history(repo, checkout, [task["base_commit"], commit], head=commit)
    prepare_oracle_copy(Path(vrow["dir_path"]), oracle_dir, json.loads(vrow["files_json"]))
    untracked_before = untracked_paths(checkout)
    prepared = prepare_checkout(ctrl, task, runtime_policy, contract, repo, checkout, run_dir)
    if prepared.failure is not None:
        ctrl.block(task, "infrastructure_failure", prepared.failure, failure=prepared.typed_failure)
        return
    # Linked or installed dependency trees are the controller's, not the candidate's: keep them out of the
    # untracked files a scope-checking oracle reads.
    hidden = hide_prepared_paths(checkout, untracked_before)
    env_fp, env_details = environment_fingerprint(runtime_policy, contract, checkout)
    env_details["dependencies"] = prepared.details
    if hidden:
        env_details["hidden_untracked"] = hidden
    env_details["history"] = history
    if task["ctx"].get("restored_environments"):
        env_details["operator_restorations"] = task["ctx"]["restored_environments"]
    env_fp = sha256_json(env_details)
    atomic_write_json(run_dir / "environment.json", env_details)
    binding = {"task_id": task_id, "candidate_commit": commit, "contract_hash": vrow["contract_hash"],
               "verification_suite_hash": vrow["suite_hash"], "environment_fingerprint": env_fp,
               "policy_hash": task["policy_hash"]}
    binding_hash = sha256_json(binding)
    changed = changed_files(repo, task["base_commit"], commit)

    def insert_row(verification_id: str, status: str) -> str:
        row_id = new_id("ver")
        with ctrl.store.tx() as conn:
            conn.execute("INSERT INTO verifications(id, task_id, verification_id, candidate_commit, binding_hash, "
                         "binding_json, status, started_at) VALUES (?,?,?,?,?,?,?,?)",
                         (row_id, task_id, verification_id, commit, binding_hash, json.dumps(binding), status,
                          utc_now()))
        return row_id

    def finish_row(row_id: str, result: dict[str, Any]) -> None:
        path = run_dir / result["verification_id"].replace(":", "_") / "result.json"
        result_hash = atomic_write_json(path, result)
        with ctrl.store.tx() as conn:
            conn.execute("UPDATE verifications SET status=?, failure_class=?, result_path=?, result_hash=?, "
                         "finished_at=? WHERE id=? AND status='running'",
                         (result["status"], result["failure_class"], str(path), result_hash, utc_now(), row_id))

    results: dict[str, dict[str, Any]] = {}
    protected = protected_paths_result(contract, changed, binding)
    finish_row(insert_row(protected["verification_id"], "running"), protected)
    results[protected["verification_id"]] = protected
    pending_oracles: list[dict[str, Any]] = []
    required = required_spec_ids(contract)
    from ..readiness import writing as test_first_writing

    test_first = test_first_writing(task)
    for spec in dependency_order(contract):
        if spec["kind"] == "review_evidence":
            continue  # produced by the named reviewer during review, never by this runner
        if test_first and spec["oracle_state"] != "needs_materialization":
            continue  # readiness.py: the product does not exist yet; only its tests are staged for approval
        if cancel_event.is_set():
            break
        staged = oracles.stage(ctrl, task, spec, checkout, vrow["contract_hash"]) if test_first else None
        if staged is not None and staged.state == oracles.APPROVED:
            continue  # approved for these exact files already; nothing runs before the product exists
        row_id = insert_row(spec["id"], "running")

        def on_start(_spec_id: str, pid: int, pgid: int, start: str, row_id: str = row_id) -> None:
            with ctrl.store.tx() as conn:
                conn.execute("UPDATE verifications SET pid=?, pgid=?, proc_start=? WHERE id=?",
                             (pid, pgid, start, row_id))

        verify_ctx = VerifyContext(checkout, oracle_dir, run_dir, binding, runtime_policy, on_start, cancel_event,
                                   task_root=ctrl.paths(task_id).root,
                                   provisioned=task["ctx"].get("provisioned", {}).get(spec["id"]))
        if staged is not None:  # test-first: the staged files go to approval; nothing runs, no prerequisite applies
            result = _base_result(spec, verify_ctx)
            if staged.state == oracles.PENDING:
                pending_oracles.append(staged.as_dict())
                result.update(failure_class=PENDING_APPROVAL, detail=staged.detail)
            else:
                result.update(status="failed", failure_class=f"materialized_oracle_{staged.state}",
                              detail=staged.detail)
            finish_row(row_id, result)
            results[spec["id"]] = result
            continue
        result = _prerequisite_result(task, contract, spec, results, required, verify_ctx)
        if result is None and spec["oracle_state"] == "needs_materialization":
            status = oracles.stage(ctrl, task, spec, checkout, vrow["contract_hash"])
            if status.state == oracles.APPROVED:
                oracles.install(status, spec, checkout)
            else:
                result = _base_result(spec, verify_ctx)
                if status.state == oracles.PENDING:
                    pending_oracles.append(status.as_dict())
                    result.update(failure_class=PENDING_APPROVAL, detail=status.detail)
                else:
                    result.update(status="failed", failure_class=f"materialized_oracle_{status.state}",
                                  detail=status.detail)
        if result is None:
            admission = external_jobs.admit(ctrl, task, spec, binding_hash, run_id)
            if admission.run:
                verify_ctx.idempotency_key = admission.key
                result = run_spec(spec, verify_ctx)
                if external_jobs.tracked(spec):
                    external_jobs.settle(ctrl, admission.key, result)
            else:
                result = _base_result(spec, verify_ctx)
                result.update(failure_class=admission.failure_class, detail=admission.detail)
        finish_row(row_id, result)
        results[spec["id"]] = result
    if cancel_event.is_set():
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "verification_cancelled", {"run_id": run_id, "completed": sorted(results)})
        return
    ctx = {"binding": binding, "binding_hash": binding_hash, "verification_run_id": run_id}
    if test_first:
        _route_test_first(ctrl, task, policy, results, pending_oracles, ctx)
        return
    _route(ctrl, task, policy, contract, vrow, checkout, results, pending_oracles, ctx)


def _route_test_first(ctrl: Any, task: dict[str, Any], policy: Any, results: dict[str, dict[str, Any]],
                      pending_oracles: list[dict[str, Any]], ctx: dict[str, Any]) -> None:
    """The test-first pass (readiness.py): missing or unparsable tests go back to the builder; staged ones go to the
    focused approval; tests already approved for these exact files start the product build at once."""
    task_id = task["task_id"]
    escalation = task["ctx"].get("builder_escalation")
    if escalation:  # the builder asked Astra a design question instead of writing the tests: Astra answers first
        ctrl.transition(task, "ASTRA_REVIEWING", "builder_escalation",
                        {"builder_status": escalation["status"], "test_first": True},
                        ctx={**ctx, "review_purpose": "design_question", "fix_in_place": DELETE, "triage": DELETE,
                             "astra_reasons": [{"code": "builder_escalation", "source": "builder",
                                                "detail": f"test-first pass returned {escalation['status']}"}]})
        return
    broken = [r for r in results.values() if r["status"] != "passed" and r["failure_class"] != PENDING_APPROVAL]
    if broken:
        fingerprint = sha256_json(sorted([r["verification_id"], r["failure_class"]] for r in broken))
        after_failure(ctrl, task, policy, source="verification", findings=[verification_finding(r) for r in broken],
                      fingerprint=fingerprint, ctx_updates=ctx)
        return
    if pending_oracles:
        approver = policy.data.get("oracle_approver", "astra_reviewer")
        ctrl.transition(task, "ASTRA_REVIEWING" if approver == "astra_reviewer" else "REVIEWING",
                        "oracle_approval_requested", {"specs": [o["spec_id"] for o in pending_oracles],
                                                      "test_first": True},
                        ctx={**ctx, "review_purpose": "oracle_approval", "oracle_pending": pending_oracles,
                             "triage": DELETE, "fix_in_place": DELETE,
                             "astra_reasons": [{"code": "oracle_approval", "source": "controller",
                                                "detail": f"{o['spec_id']} materialized oracle {o['files_hash']} "
                                                          "(test-first: no product yet)"}
                                               for o in pending_oracles], "routine_review_id": DELETE})
        return
    start_product_build(ctrl, task, "test_first_approved", {"specs": sorted(results), "cached": True})


def start_product_build(ctrl: Any, task: dict[str, Any], event: str, payload: dict[str, Any],
                        extra_ctx: dict[str, Any] | None = None, **fields: Any) -> bool:
    """Tests approved: the product build starts against them, as an initial build (no repair round is counted)."""
    state = {**(task["ctx"].get("test_first") or {}), "status": "approved"}
    return ctrl.transition(task, "BUILDING", event, payload, repairs_since_review=0,
                           ctx={**(extra_ctx or {}), "test_first": state, "builder_mode": "initial",
                                "oracle_pending": DELETE, "fix_in_place": DELETE, "triage": DELETE,
                                "format_errors": DELETE, "correction_of": DELETE}, **fields)


def _prerequisite_result(task: dict[str, Any], contract: dict[str, Any], spec: dict[str, Any],
                         results: dict[str, dict[str, Any]], required: set[str],
                         verify_ctx: VerifyContext) -> dict[str, Any] | None:
    """A result recorded without running the check, when a prerequisite has not passed; None to run it."""
    waiting = [d for d in spec.get("depends_on", []) if results.get(d, {}).get("status") != "passed"]
    if waiting:
        result = _base_result(spec, verify_ctx)
        result.update(failure_class=DEPENDENCY_NOT_PASSED, detail=f"prerequisite evidence did not pass: {waiting}")
        return result
    # A builder that returned needs_design or blocked is asking Astra to change the plan, and says the candidate is not
    # ready: a check that reaches the network (paid model calls, GPU jobs) is not started for it. The deferred evidence
    # is unavailable, so the escalation reaches Astra and the acceptance gate still refuses until it passes.
    if task["ctx"].get("builder_escalation") and external_jobs.tracked(spec):
        result = _base_result(spec, verify_ctx)
        result.update(failure_class=DEFERRED_FOR_DESIGN_QUESTION,
                      detail="not started: the builder raised a design question; network checks run on a ready "
                             "candidate")
        return result
    # An operator-restored live environment may run only after required offline checks pass.
    offline = [s["id"] for s in contract["verification_specs"] if s["network_policy"] == "none" and s["id"] in required
               and s["kind"] not in {"manual_evidence", "review_evidence"}]
    if (spec["environment_profile"] in task["ctx"].get("restored_environments", {})
            and spec["network_policy"] == "required"
            and any(results.get(vid, {}).get("status") != "passed" for vid in offline)):
        result = _base_result(spec, verify_ctx)
        result.update(failure_class="environment_prerequisite_failed",
                      detail="restored live environment requires successful offline verification first")
        return result
    return None


#: Signs that a check failed because of the machine, not the candidate (2026-11-05). The Matrix Tasks build's browser
#: check failed on a missing Playwright install, and two unrelated tests timed out at load 20 on 10 cores; both were
#: sent to the builder as code defects and spent repair rounds.
_MISSING = re.compile(r"Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|No module named|"
                      r"Executable doesn't exist|playwright install|browserType\.launch|command not found|"
                      r"not found in PATH|ENOENT[^\n]{0,80}(?:spawn|node|npx|python)", re.I)
_TIMEOUT = re.compile(r"\btimed?[ -]?out\b|\bTimeout of \d+|ETIMEDOUT|exceeded (?:the )?timeout|"
                      r"test timeout|deadline exceeded", re.I)
ENVIRONMENT_RETRIES = 2


def environment_failure(result: dict[str, Any]) -> str | None:
    """'missing' (a tool, module, browser or operator setting is absent), 'timeout' (the run or a test inside it timed
    out), or None for an ordinary failure."""
    cls = result.get("failure_class") or ""
    failed = [a for a in result.get("assertion_results") or [] if isinstance(a, dict) and a.get("status") == "failed"]
    text = "\n".join([str(result.get("detail") or ""), str(result.get("stderr_preview") or ""),
                      str(result.get("stdout_preview") or ""), *(str(a.get("message") or "") for a in failed)])
    if cls in {"provisioning_failed", "missing_dependency", "tool_unavailable"} or _MISSING.search(text):
        return "missing"
    if cls == "timeout" or _TIMEOUT.search(text):
        return "timeout"
    return None


def _environment_retry(ctrl: Any, task: dict[str, Any], results: list[dict[str, Any]], before: Any,
                       ctx: dict[str, Any]) -> bool:
    """Rerun the checks after a pause (the machine may be loaded), at most ENVIRONMENT_RETRIES times per candidate.
    Not a repair round, not a builder repair, no diagnosis: nothing in the candidate is blamed."""
    from ..util import now_ts, utc_now

    commit = task["candidate_commit"]
    tried = dict(task["ctx"].get("environment_retries") or {})
    used = int(tried.get(commit, 0))
    if used >= ENVIRONMENT_RETRIES:
        return False
    tried[commit] = used + 1
    delay = 60.0 * (used + 1)
    ids = [r["verification_id"] for r in results]
    waiting = {"reason": "environment_retry", "resume_state": "VERIFYING", "probes": used + 1, "since": utc_now(),
               "cause": f"environment failure in {', '.join(ids)}: rerunning", "component": "environment"}
    return ctrl.transition(task, "WAITING_DEPENDENCY", "environment_retry",
                           {"checks": ids, "retry": used + 1, "of": ENVIRONMENT_RETRIES, "wake_in_seconds": delay,
                            "kinds": sorted({environment_failure(r) or "" for r in results})},
                           before=before, ctx={**ctx, "environment_retries": tried, "waiting": waiting},
                           wake_ts=now_ts() + delay)


def _route(ctrl: Any, task: dict[str, Any], policy: Any, contract: dict[str, Any], vrow: dict[str, Any],
           checkout: Path, results: dict[str, dict[str, Any]], pending_oracles: list[dict[str, Any]],
           ctx: dict[str, Any]) -> None:
    task_id, commit = task["task_id"], task["candidate_commit"]
    required_specs = required_spec_ids(contract)
    required_reqs = {r["id"] for r in contract["requirements"] if r["criticality"] == "required"}
    from ..episodes import observe

    with ctrl.store.tx() as conn:  # progress facts for recovery episodes: which checks pass, which setups worked
        observe(conn, task_id, {f"spec_pass:{vid}" for vid, r in results.items() if r["status"] == "passed"}
                | {f"setup_ok:{s['environment_profile']}" for s in contract["verification_specs"]})
    repairable, infra, unavailable, uncertain, environment = [], [], [], [], []
    from ..coordinator import enabled as coordinated_policy

    coordinated = coordinated_policy(policy)
    specs = {s["id"]: s for s in contract["verification_specs"]}
    for vid, result in results.items():
        if result["status"] == "passed" or not (vid.startswith("controller:") or vid in required_specs):
            continue
        if result["failure_class"] in {PENDING_APPROVAL, DEPENDENCY_NOT_PASSED}:
            continue  # routed through the approval, or through the prerequisite that failed
        if result["failure_class"] in external_jobs.RECONCILE_CLASSES or (
                coordinated and result["failure_class"] == "timeout" and vid in specs
                and external_jobs.tracked(specs[vid])):
            uncertain.append(result)  # external work of unknown outcome: reconciled, never a code repair
        elif result["status"] == "infrastructure_error":
            infra.append(result)
        elif result["failure_class"] in UNAVAILABLE_CLASSES:
            unavailable.append(result)
        elif environment_failure(result):
            environment.append(result)
        else:
            repairable.append(result)
    passing = [f"VF-{vid}" for vid, r in results.items() if r["status"] == "passed"]

    def resolve_passing(conn: Any) -> None:
        ctrl.resolve_findings(conn, task_id, passing, commit)

    assessment = compute_assessment(ctrl, dict(task, candidate_commit=commit), policy, contract,
                                    vrow["contract_hash"], checkout)
    ctx = {**ctx, "assessment": assessment.as_dict()}
    if uncertain:
        ctrl.block(task, "infrastructure_failure", "external job outcome uncertain: " + "; ".join(
            f"{r['verification_id']} ({r['failure_class']}): {r['detail']}" for r in uncertain),
            before=resolve_passing, ctx=ctx, failure={"kind": "external_job", "results": uncertain})
        return
    if infra:
        ctrl.block(task, "infrastructure_failure", "verification infrastructure error: " + "; ".join(
            f"{r['verification_id']}: {r['detail']}" for r in infra), before=resolve_passing, ctx=ctx,
            failure={"kind": "infrastructure", "results": infra})
        return
    if environment and not repairable:
        if _environment_retry(ctrl, task, environment, resolve_passing, ctx):
            return
        # Retries spent. A missing tool or setting is still not the builder's to fix: it goes to the operator path.
        # A check that keeps timing out on a quiet machine may be a real hang, so it becomes an ordinary failure.
        missing = [r for r in environment if environment_failure(r) != "timeout"]
        if missing:
            ctrl.block(task, "infrastructure_failure", "the check environment is missing something the build does "
                       "not control: " + "; ".join(f"{r['verification_id']} ({r['failure_class']}): "
                                                   f"{r['detail'][:300]}" for r in missing)
                       + ". Provision it (`buildctl provision`, an install in the project), then resume.",
                       before=resolve_passing, ctx=ctx, failure={"kind": "infrastructure", "results": missing})
            return
        repairable = environment
    # With a real failure beside them, environment failures are not sent to the builder: they rerun after its repair.
    escalation = task["ctx"].get("builder_escalation")
    if escalation and (repairable or unavailable):
        def record(conn: Any) -> None:
            resolve_passing(conn)
            ctrl.upsert_findings(conn, task_id, [verification_finding(r) for r in repairable],
                                 "controller_verification", commit)
        ctrl.transition(task, "ASTRA_REVIEWING", "builder_escalation", {"builder_status": escalation["status"]},
                        before=record, ctx={**ctx, "review_purpose": "design_question", "fix_in_place": DELETE,
                                            "triage": DELETE,
                                            "astra_reasons": [r.as_dict() for r in assessment.mandatory_reasons]})
        return
    if repairable:
        fingerprint = sha256_json(sorted([r["verification_id"], r["failure_class"], sorted(r["failed_test_ids"])]
                                         for r in repairable))
        after_failure(ctrl, task, policy, source="verification",
                      findings=[verification_finding(r) for r in repairable], fingerprint=fingerprint,
                      before=resolve_passing, ctx_updates=ctx)
        return
    if unavailable:
        missing = sorted({rid for r in unavailable for rid in r["requirement_ids"] if rid in required_reqs})
        ctrl.block(task, "infrastructure_failure", "required_evidence_unavailable: " + "; ".join(
            f"{r['verification_id']} ({r['failure_class']}): {r['detail']}" for r in unavailable)
            + f". Required requirements unverified: {missing}. Other passing checks do not substitute for it.",
            before=resolve_passing, ctx=ctx, failure={"kind": "evidence_unavailable", "results": unavailable})
        return
    if pending_oracles:
        approver = policy.data.get("oracle_approver", "astra_reviewer")
        ctrl.transition(task, "ASTRA_REVIEWING" if approver == "astra_reviewer" else "REVIEWING",
                        "oracle_approval_requested", {"specs": [o["spec_id"] for o in pending_oracles]},
                        before=resolve_passing,
                        ctx={**ctx, "review_purpose": "oracle_approval", "oracle_pending": pending_oracles,
                             "triage": DELETE,
                             "astra_reasons": [{"code": "oracle_approval", "source": "controller",
                                                "detail": f"{o['spec_id']} materialized oracle {o['files_hash']}"}
                                               for o in pending_oracles], "routine_review_id": DELETE})
        return
    fix = task["ctx"].get("fix_in_place")
    if fix and fix.get("accept", True):
        # A fix-in-place candidate whose checks pass goes to the auditor's confirmation, not a review (triage.py).
        # One raised by an oracle approval (accept False) is reviewed below as usual instead.
        ctrl.transition(task, "REVIEWING", "verification_passed",
                        {"binding_hash": ctx["binding_hash"], "task_class": assessment.task_class,
                         "passed_specs": sorted(vid for vid, r in results.items() if r["status"] == "passed"),
                         "mandatory_reasons": [r.code for r in assessment.mandatory_reasons], "fix_in_place": True},
                        before=resolve_passing,
                        ctx={**ctx, "review_purpose": "fix_confirmation", "triage": DELETE,
                             "routine_review_id": DELETE, "oracle_pending": DELETE})
        return
    route_key = f"route:{task_id}:{ctx['binding_hash']}"
    shadow_capture(ctrl, dict(task, candidate_commit=commit), source_key=route_key, nodes=["model_routing"],
                   view={"assessment": assessment.as_dict(), "routine_review_before_mandatory_astra":
                         bool(policy["routine_review_before_mandatory_astra"])},
                   binding_hash=ctx["binding_hash"], contract_hash=vrow["contract_hash"])
    next_state = route_after_verification(policy, assessment)
    shadow_observe(ctrl, source_key=route_key, decision_class="model_routing", choice=next_state, valid=True,
                   model="routing.route_after_verification", binding_hash=ctx["binding_hash"])
    ctrl.transition(task, next_state, "verification_passed",
                    {"binding_hash": ctx["binding_hash"], "task_class": assessment.task_class,
                     "passed_specs": sorted(vid for vid, r in results.items() if r["status"] == "passed"),
                     "mandatory_reasons": [r.code for r in assessment.mandatory_reasons]},
                    before=resolve_passing,
                    ctx={**ctx, "review_purpose": "mandatory_review" if next_state == "ASTRA_REVIEWING"
                         else "routine_review",
                         "astra_reasons": [r.as_dict() for r in assessment.mandatory_reasons],
                         "routine_review_id": DELETE, "oracle_pending": DELETE, "triage": DELETE,
                         "fix_in_place": DELETE})
