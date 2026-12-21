"""Fault-injection check: critical tests must reject deliberately faulty implementations.

For each mutant: replace one exact, unique anchor in controller source, run the mapped tests, and
require (a) a test failure and (b) the mutant's expected failure signature in the output. A failure
for any other reason is WRONG_REASON, not a kill. Bytecode is purged and never written, so a restored
source file can never execute a previous mutant's cached bytecode (same-size edits within one second
otherwise reuse stale .pyc files). Mapped tests must pass on unmutated source first.

    .venv/bin/python scripts/mutation_check.py --output /path/outside/repo/mutation_results.json
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "buildctl"
# The package under test is this tree's source, even when the virtualenv's editable install points elsewhere: the
# script is meant to run in a disposable copy of the repository, never on the working checkout.
ENV = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(ROOT / "src")}
UNIT = "tests/unit"
E2E = "tests/e2e"

MUTANTS = [
    {"id": "M01-constant-success", "file": "verification.py",
     "anchor": '    """Return (status, failure_class, detail). Pure; the single definition of a pass."""\n',
     "replacement": '    """Return (status, failure_class, detail). Pure; the single definition of a pass."""\n'
                    '    return "passed", None, "mutant: constant success"\n',
     "tests": [f"{UNIT}/test_verification_runner.py::test_v01_exit_zero_without_expected_test_is_incomplete"],
     "expect": ["('passed', None) =="]},
    {"id": "M02-skips-always-allowed", "file": "verification.py",
     "anchor": 'unallowed = [t for t in expected if t in report.skipped and t not in spec["allowed_skips"]]',
     "replacement": "unallowed = []",
     "tests": [f"{UNIT}/test_verification_runner.py::test_v02_unallowed_skip_is_not_a_pass"],
     "expect": ["allowed_skip')"]},
    {"id": "M03-delete-zero-executed-branch", "file": "verification.py",
     "anchor": '    if not executed_expected:\n        return "incomplete", "no_expected_tests_executed", '
               '"zero expected tests executed"\n',
     "replacement": "",
     "tests": [f"{UNIT}/test_verification_runner.py::test_v02_allowed_skip_still_requires_an_executed_expected_test"],
     "expect": ["('passed', None) =="]},
    {"id": "M04-invert-budget-comparison", "file": "budget.py",
     "anchor": "if s.calls_used + 1 > s.calls_limit:", "replacement": "if s.calls_used + 1 < s.calls_limit:",
     "tests": [f"{E2E}/test_recovery.py::test_o06_budget_exhaustion_persists_across_resumes"],
     "expect": ["call budget exhausted: 0 of 2"]},
    {"id": "M05-ignore-review-binding", "file": "review.py",
     "anchor": 'if review["binding"] != binding:', "replacement": "if False:",
     "tests": [f"{UNIT}/test_review_validation.py::test_v06_any_binding_field_mismatch_is_stale"],
     "expect": ["AssertionError: []"]},
    {"id": "M06-accept-with-blocking-finding", "file": "review.py",
     "anchor": '        if blocking:\n            errors.append(f"inconsistent: accept with blocking findings {blocking}")\n',
     "replacement": "",
     "tests": [f"{UNIT}/test_review_validation.py::test_v08_inconsistent_accept"],
     "expect": ["AssertionError: []"]},
    {"id": "M07-trust-path-whitelist", "file": "routing.py",
     "anchor": 'reasons.append(Reason("unexpected_change_area", f"{path} outside expected_change_areas", "diff"))',
     "replacement": "pass",
     "tests": [f"{E2E}/test_routing.py::test_r01_semantic_change_outside_expected_paths_forces_astra"],
     "expect": ["'unexpected_change_area' in"]},
    {"id": "M08-ignore-certification", "file": "routing.py",
     "anchor": "    if not cert.active:\n", "replacement": "    if False:\n",
     "tests": [f"{E2E}/test_routing.py::test_r05_missing_expired_or_wrong_model_certification_means_shadow_review"],
     "expect": ["ine_reviewer'] == ['builder', '...tra_reviewer']"]},
    {"id": "M09-random-audit-selection", "file": "routing.py",
     "anchor": "return int(digest[:8], 16) % 10000",
     "replacement": 'return int(__import__("uuid").uuid4().hex[:8], 16) % 10000',
     "tests": [f"{E2E}/test_routing.py::test_r07_audit_selection_is_deterministic_in_task_id_and_salt"],
     "expect": ["audit selection changed between evaluations"]},
    {"id": "M10-lease-not-exclusive", "file": "store.py",
     "anchor": '    if row is not None and row["worker_id"] != worker_id and row["expires_ts"] > now:\n        return False\n',
     "replacement": "",
     "tests": [f"{E2E}/test_recovery.py::test_o01_lease_claim_is_exclusive_until_expiry"],
     "expect": ["assert not True"]},
    {"id": "M11-consume-call-twice", "file": "controller.py",
     "anchor": '                    if cursor.rowcount != 1:\n'
               '                        raise _Abort(f"call {consume_call} already consumed or not completed")\n',
     "replacement": "",
     "tests": [f"{E2E}/test_recovery.py::test_o02_duplicate_completion_yields_one_transition_and_one_downstream_call"],
     "expect": ["assert True is False"]},
    {"id": "M12-trust-astra-user-change-flag", "file": "stages/amendments.py",
     "anchor": 'if proposal["changes_user_requirement"] or diff["removed"] or diff["changed"]:',
     "replacement": 'if proposal["changes_user_requirement"]:',
     "tests": [f"{E2E}/test_contract_integrity.py::test_c06_amendment_weakening_explicit_user_requirement_needs_user_decision"],
     "expect": ["ture_failure') == ('BLOCKED', '...ser_decision')"]},
    {"id": "M13-skip-frozen-contract-check", "file": "contracts.py",
     "anchor": '    """Raise IntegrityError if any frozen contract file changed, disappeared or was added."""\n',
     "replacement": '    """Raise IntegrityError if any frozen contract file changed, disappeared or was added."""\n    return\n',
     "tests": [f"{E2E}/test_contract_integrity.py::test_c01_builder_edit_of_frozen_oracle_fixture_blocks"],
     "expect": ["'modified oracle/test_acceptance.py' in"]},
    {"id": "M14-sweep-unlisted-files", "file": "workspace.py",
     "anchor": 'elif unlisted_policy == "include":', "replacement": "elif True:",
     "tests": [f"{E2E}/test_evidence_gates.py::test_v11_unlisted_new_file_blocks_snapshot_until_classified"],
     "expect": ["== ['builder', 'builder']"]},
    {"id": "M15-unknown-usage-as-zero", "file": "budget.py",
     "anchor": 'unknown_tokens += reservation["reserved_tokens"]', "replacement": "unknown_tokens += 0",
     "tests": [f"{E2E}/test_recovery.py::test_o05_absent_usage_is_unknown_and_reserved_not_zero"],
     "expect": ["0 == 200000"]},
    {"id": "M16-repeat-failed-repair", "file": "stages/repairs.py",
     "anchor": 'if task["ctx"].get("diagnostic_fingerprint") == fingerprint:', "replacement": "if False:",
     "tests": [f"{E2E}/test_recovery.py::test_o07_repeated_failure_gets_one_astra_diagnostic_then_blocks"],
     "expect": ["same failure recurred after the Astra diagnostic' in"]},
    {"id": "M17-astra-waives-failed-check", "file": "gates.py",
     "anchor": '        elif status != "passed":\n            out.append(f"required verification {spec_id} is {status}")\n',
     "replacement": "",
     "tests": [f"{E2E}/test_routing.py::test_astra_accept_cannot_waive_a_failed_required_check"],
     "expect": ["'repair_requested' is not in list"]},
    {"id": "M18-routine-accepts-high-risk", "file": "routing.py",
     "anchor": "    reasons = list(assessment.mandatory_reasons)\n", "replacement": "    reasons = []\n",
     "tests": [f"{E2E}/test_end_to_end.py::test_e05_prompt_change_with_routine_pass_claim_still_requires_astra"],
     "expect": ["'policy_path_rule' in"]},
    {"id": "M19-file-ref-ignores-line-range", "file": "evidence.py",
     "anchor": "            if 1 <= start <= end <= lines:\n", "replacement": "            if True:\n",
     "tests": [f"{UNIT}/test_review_validation.py::test_v07_file_references_must_point_at_existing_lines"],
     "expect": ["assert True is False"]},
    {"id": "M20-copy-stray-oracle-files", "file": "verification.py",
     "anchor": '    """Copy exactly the oracle files recorded in the frozen contract manifest; stray files never travel."""\n',
     "replacement": '    """Copy exactly the oracle files recorded in the frozen contract manifest; stray files never travel."""\n'
                    '    shutil.copytree(frozen_version_dir / "oracle", dest)\n    return\n',
     "tests": [f"{UNIT}/test_contract_freeze.py::test_verification_oracle_copy_contains_only_manifest_files"],
     "expect": ["stray.py"]},
    # Recovery coordinator invariants (controller audit 2026-09-16).
    {"id": "M21-cycle-closes-twice", "file": "episodes.py",
     "anchor": '    if cursor.rowcount != 1:\n        return False\n    if status == FAILED:\n',
     "replacement": '    if status == FAILED:\n',
     "tests": [f"{UNIT}/test_episodes.py::test_a_cycle_closes_once_and_a_second_close_changes_nothing"],
     "expect": ["test_episodes.py:28: AssertionError: assert not True"]},
    {"id": "M22-escalate-after-one-cycle", "file": "coordinator.py",
     "anchor": 'decision = "escalate" if round_failures(conn, existing) + 1 >= rule.max_failed_cycles else "cycle_failed"',
     "replacement": 'decision = "escalate" if round_failures(conn, existing) + 1 >= 1 else "cycle_failed"',
     "tests": [f"{E2E}/test_recovery_coordinator.py::test_a11_three_executed_astra_plans_that_fail_give_exactly_one_user_escalation"],
     "expect": ["assert [(1, 'failed')] == [(1, 'failed'"]},
    {"id": "M23-migration-takes-acceptance-policy", "file": "migration.py",
     "anchor": "    data = copy.deepcopy(frozen.data)\n", "replacement": "    data = copy.deepcopy(installed.data)\n",
     "tests": [f"{E2E}/test_recovery_migration.py::test_a26_preview_is_read_only_and_apply_preserves_findings_contracts_and_counts_no_legacy_cycle"],
     "expect": ["test_recovery_migration.py:95: AssertionError"]},
    {"id": "M24-external-job-key-per-run", "file": "external_jobs.py",
     "anchor": '    digest = sha256_json({"binding_hash": binding_hash, "spec": spec}).split(":", 1)[1][:16]\n',
     "replacement": '    digest = __import__("uuid").uuid4().hex[:16]\n',
     "tests": [f"{E2E}/test_external_jobs.py::test_a18_lost_acknowledgement_timeout_recovers_the_same_job_and_never_duplicates_it"],
     "expect": ["test_external_jobs.py:137: AssertionError: assert 2 == 1"]},
    {"id": "M25-dependency-cache-unlocked", "file": "deps.py",
     "anchor": "        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))\n",
     "replacement": "        pass\n",
     "tests": [f"{UNIT}/test_dependency_cache.py::test_a08_concurrent_checks_populate_one_immutable_entry_and_never_observe_a_partial_one"],
     "expect": ["test_dependency_cache.py:", "AssertionError"]},
    {"id": "M26-drain-ignored", "file": "workers.py",
     "anchor": '    if row["draining"]:\n        return DRAINED\n', "replacement": "",
     "tests": [f"{E2E}/test_drain_release.py::test_a25_drain_lets_the_leased_step_finish_then_nothing_runs_until_the_release_is_installed"],
     "expect": ["still running after 30s"]},
    {"id": "M27-manual-evidence-to-terra", "file": "failures.py",
     "anchor": 'stage, "director" if manual else "operator",', "replacement": 'stage, "operator",',
     "tests": [f"{E2E}/test_replay_audit.py::test_a30_audited_tasks_replay_with_faults_reaching_their_owner"],
     "expect": ["the review-evidence fault reaches Astra, its owner"]},
    {"id": "M28-admission-ignores-pressure", "file": "worker.py",
     "anchor": "        if len(busy) < limit:\n", "replacement": "        if True:\n",
     "tests": [f"{E2E}/test_resource_pressure.py::test_a24_under_pressure_heavy_stages_are_admitted_one_at_a_time_and_nothing_fails"],
     "expect": ["assert ('ACCEPTED' == 'BUILDING'"]},
]


def purge_bytecode() -> None:
    for directory in list(ROOT.rglob("__pycache__")):
        shutil.rmtree(directory, ignore_errors=True)


def run_pytest(tests: list[str], stop_first: bool) -> subprocess.CompletedProcess:
    purge_bytecode()
    args = [sys.executable, "-m", "pytest", "-q", "--tb=line", "-rf", *(["-x"] if stop_first else []), *tests]
    return subprocess.run(args, cwd=ROOT, env=ENV, capture_output=True, text=True, timeout=1800)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True, help="results JSON path (keep it outside the repository)")
    parser.add_argument("--only", nargs="*", default=None)
    args = parser.parse_args()
    selected = [m for m in MUTANTS if not args.only or m["id"] in args.only]
    baseline = run_pytest(sorted({t for m in selected for t in m["tests"]}), stop_first=False)
    if baseline.returncode != 0:
        print("BASELINE FAILED: mapped tests must pass on unmutated source before any kill counts", flush=True)
        print(baseline.stdout[-4000:], flush=True)
        return 2
    print(f"baseline: {baseline.stdout.strip().splitlines()[-1]}", flush=True)
    results = []
    for mutant in selected:
        path = SRC / mutant["file"]
        original = path.read_bytes()
        text = original.decode()
        count = text.count(mutant["anchor"])
        if count != 1:
            results.append({"id": mutant["id"], "status": "ANCHOR_ERROR", "anchor_count": count})
            print(f"{mutant['id']}: ANCHOR ERROR (found {count} times)", flush=True)
            continue
        started = time.time()
        try:
            path.write_text(text.replace(mutant["anchor"], mutant["replacement"]))
            proc = run_pytest(mutant["tests"], stop_first=True)
        finally:
            path.write_bytes(original)
            purge_bytecode()
        lines = proc.stdout.strip().splitlines()
        evidence = [line[:500] for line in lines if line.startswith(("FAILED", "E ")) or "Error" in line][:8]
        matched = all(signature in proc.stdout for signature in mutant["expect"])
        if proc.returncode == 0:
            status = "SURVIVED"
        elif proc.returncode == 1 and matched:
            status = "killed"
        elif proc.returncode == 1:
            status = "WRONG_REASON"
        else:
            status = "ERROR"
        results.append({"id": mutant["id"], "file": mutant["file"], "tests": mutant["tests"],
                        "expected_signature": mutant["expect"], "status": status, "pytest_exit": proc.returncode,
                        "summary": lines[-1] if lines else "", "failure_evidence": evidence,
                        "seconds": round(time.time() - started, 1)})
        print(f"{mutant['id']}: {status} ({lines[-1] if lines else ''})", flush=True)
    Path(args.output).write_text(json.dumps(results, indent=2) + "\n")
    bad = [r["id"] for r in results if r["status"] != "killed"]
    print(f"\n{len(results) - len(bad)}/{len(results)} mutants killed for the expected reason; other: {bad}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
