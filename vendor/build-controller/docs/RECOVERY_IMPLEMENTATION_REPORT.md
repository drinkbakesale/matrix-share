# Recovery coordinator implementation report (controller audit 2026-09-16)

Implements `~/Documents/controller-audit-2026-09-16/CLAUDE_CODE_INSTRUCTIONS.md` (A01–A32) on branch
`recovery-coordinator` in the worktree `~/Projects/agent-build-controller-recovery`. **Nothing is deployed.** The live
checkout, live state, launchd workers and installed skills are unchanged. Every test ran against temporary state
roots with fake providers.

## Result

- Offline suite: **all tests pass** (`.venv/bin/python -m pytest -q -p no:cacheprovider`; 288 at the handover,
  320 with this work).
- Fault injection: **28/28 mutants killed for the expected reason**, including M21–M28 for the new invariants.
  The run used a disposable copy of the tree. Results: `~/Documents/controller-audit-2026-09-16/replay-2026-09-16/mutation_results.json`.
- Audit replays: **all invariants hold**. Report: `~/Documents/controller-audit-2026-09-16/replay-2026-09-16/replay-report.md`.
- Release plan against a read-only backup of the live database: **7/7 gates pass**. Report:
  `~/Documents/controller-audit-2026-09-16/release-plan-2026-09-16/release-plan.md`.

A replay proves routing and safety invariants only. It does not show that angles-to-ads or voc-miner builds, or would
be accepted, now. That still needs fresh checks against their real candidates.

## A01–A32: tests

Every ID is mapped by `@pytest.mark.acceptance` and enforced by `tests/test_traceability.py`. All pass.

| ID | Tests |
|---|---|
| A01 | e2e/test_evidence_graph.py::test_a01_pending_review_evidence_routes_to_the_reviewer…, …test_a01_astra_assigned_review_evidence_waits…; unit/test_review_validation.py (2) |
| A02 | e2e/test_evidence_graph.py::test_a02_reviewer_claim_of_a_passed_check_without_its_artifact_is_refused |
| A03 | e2e/test_evidence_graph.py::test_a03_missing_materialized_entry_point…; e2e/test_contract_integrity.py::test_c03…; unit/test_review_validation.py::test_an_oracle_approval… |
| A04 | e2e/test_oracle_amendment.py::test_a04_a_defective_frozen_oracle_is_repaired_as_contract_v2… |
| A05 | e2e/test_recovery_capacity.py::test_a05_a_redundant_oracle_prefix_is_corrected_in_staging… |
| A06 | e2e/test_environment_preparation.py::test_a06_absent_dependencies_are_installed… |
| A07 | unit/test_dependency_cache.py::test_a07_install_links_is_resolved…, …test_a07_a_local_dependency_installs_from_a_frozen_copy… |
| A08 | unit/test_dependency_cache.py::test_a08_concurrent_checks_populate_one_immutable_entry…, …test_a08_a_population_that_died_before_ready… |
| A09 | e2e/test_recovery_coordinator.py::test_a09_a_timeout_and_unrelated_missing_review_evidence… |
| A10 | e2e/test_recovery_capacity.py::test_a10_two_successful_terra_micro_repairs… |
| A11 | e2e/test_recovery_coordinator.py::test_a11_three_executed_astra_plans_that_fail… |
| A12 | e2e/test_recovery_coordinator.py::test_a12_when_cycle_two_succeeds… |
| A13, A14 | e2e/test_recovery_coordinator.py::test_a13_a14_crash_after_a_cycle_outcome…; unit/test_episodes.py (exactly-once close) |
| A15 | e2e/test_recovery_coordinator.py::test_a15_a_planning_bundle_fault_before_any_candidate… |
| A16 | e2e/test_recovery_capacity.py::test_a16_a_review_missing_a_requirement_row… |
| A17 | e2e/test_recovery_capacity.py::test_a17_an_already_authorized_queue_restart… |
| A18 | e2e/test_external_jobs.py::test_a18_lost_acknowledgement_timeout…, …test_a18_a_job_the_queue_reports_uncertain… |
| A19 | e2e/test_recovery_capacity.py::test_a19_continue_with_a_preserved_proposal… |
| A20 | e2e/test_recovery_coordinator.py::test_a20_astra_unavailable_during_recovery_parks… |
| A21 | e2e/test_recovery_capacity.py::test_a21_the_creation_deadline_passing_while_parked… |
| A22 | e2e/test_recovery_capacity.py::test_a22_spent_reserve_parks_visibly… |
| A23 | e2e/test_recovery_coordinator.py::test_a23_a_plan_that_changes_a_user_requirement… |
| A24 | e2e/test_resource_pressure.py (admission, preflight to Terra, cleanup preserving active and user files) |
| A25 | e2e/test_drain_release.py (drain, superseded release, SIGTERM) |
| A26 | e2e/test_recovery_migration.py::test_a26_preview_is_read_only_and_apply_preserves…; unit/test_evidence_contracts.py::test_manual_evidence_leaves_a_contract_only_through… |
| A27 | e2e/test_evidence_graph.py::test_a27_review_evidence_from_an_earlier_candidate…, …test_a27_an_approved_oracle_is_not_reused… |
| A28 | e2e/test_recovery_coordinator.py::test_a28_cancelling_during_recovery_or_waiting… |
| A29 | e2e/test_recovery_coordinator.py::test_a29_an_unchanged_failed_plan_is_refused… |
| A30 | e2e/test_replay_audit.py::test_a30_audited_tasks_replay… (5 cases); e2e/test_recovery_coordinator.py::test_a12… |
| A31 | e2e/test_recovery_coordinator.py::test_a31_a_clean_build_makes_no_recovery_calls; replay of the clean baseline |
| A32 | e2e/test_evidence_graph.py::test_a32_missing_or_skipped_required_tests…, …test_a32_unresolved_blocking_finding… |

Tests added after the handover were checked against deliberately broken copies of the source; each failed there
(A04, A06–A08, A18, A24–A26, A30, the follow fix).

## Replays (A30, deliverable 3)

These use sanitized fixtures in `tests/fixtures/replay/`: IDs, kinds, profiles and links only, with sources hashed.
`scripts/replay_audit.py run` regenerates the report.

| Task | Legacy policy (as audited) | Recovery coordinator |
|---|---|---|
| t-20260915-0e8a8ea2 v2 (events 557–603) | BLOCKED; retry, then INFRA finding sent to the builder (1 repair) | ACCEPTED; spec:V-review goes to Astra, 1 cycle, 0 failed; Luna review evidence; 0 builder repairs |
| t-20260915-dddd9356 v1 (events 589–613, 612) | BLOCKED; the builder timeout spends the only generic retry, so V-REVIEW goes straight to an INFRA builder repair | ACCEPTED; call:builder retried by the controller (not a cycle); spec:V-REVIEW gets 1 Astra cycle; 0 builder repairs |
| t-20260915-fd7b795d v1 (clean baseline) | — | ACCEPTED; architect → builder → routine reviewer; no recovery calls |

## What changed, by work package

- **WP1–WP4** (before the handover): evidence graph, coordinator, Terra, intake. See `docs/HANDOVER_2026-09-16_RECOVERY.md`.
- **WP5, environments** (`deps.py`, `external_jobs.py`, `resources.py`, `workers.py`):
  - dependency preparation per project recipe (npm with install-links detection, pnpm, uv);
  - an immutable, content-addressed cache populated once under flock, with frozen `file:` dependencies;
  - `first_error` in setup output;
  - `deps.evict_entry` runbook;
  - persisted idempotency keys for networked checks, with queue reconciliation before any rerun (migration 2);
  - host preflight and heavy-stage admission;
  - cleanup that keeps active and referenced runs, never follows links, and collects unreferenced cache entries;
  - worker registry, drain, release handshake, graceful SIGTERM (migration 3).
- **WP6, migration and release**:
  - `buildctl recovery-migrate` (`migration.py`);
  - `recovery` and `environment` blocks in `config/policy.default.json`;
  - `[roles.recovery_operator]` and `[resources]` in the example config;
  - status and report sections for pools, clocks, episodes and external jobs;
  - staged skills in `release/skills/`;
  - docs (OPERATIONS §2b, import instructions, ARCHITECTURE §7, O07 marked legacy);
  - `scripts/release.py`, `scripts/replay_audit.py`, mutation anchors M21–M28.
- **Defects found and fixed along the way**:
  - `buildctl follow` looped forever when a task reached NEEDS_USER.
  - Removing `close_cycle`'s exactly-once guard survived every existing test.
  - `mutation_check.py` exercised the editable install instead of its own copy.

## Deployment, migration and rollback

Identity, from `release-plan.json`:

- **Old release** (live checkout): HEAD `9c8db11` plus 51 uncommitted paths. Source hash
  `sha256:d28cc136…f68b5`, identical to the audited baseline commit `9c2a797`, so the live runtime is what was audited.
- **New release**: `rel-f0db2528c14c597a`, source `sha256:c7737b97…0313e`, database schema 3, branch `recovery-coordinator`.

Plan gates (all pass):

- The migrated copy keeps every original row (14 tasks, 629 events, 140 calls) and passes integrity_check.
- New code reads the copy: inbox, workers, every task's status.
- Both BLOCKED tasks produce a read-only migration preview (below).
- The baseline code, extracted from `9c2a797`, reads the migrated database (rollback).
- The baseline refuses the new config, so config.toml changes only after the old workers stop.

Live procedure. `scripts/release.py procedure` prints each step with its gate:

1. Run `scripts/release.py plan --out <new dir>`. Gate: all gates pass.
2. `buildctl drain --note 'recovery release' --wait 1800`. Every worker finishes its current step and exits; nothing
   is killed.
3. `launchctl bootout` the three worker agents, so launchd cannot restart old code.
4. Back up `controller.sqlite` with `sqlite3 .backup`. Gate: integrity_check is ok.
5. Install the code:
   - `git stash push -u -m pre-recovery-release-<date>` in the live checkout, which preserves the uncommitted
     runtime (identical to `9c2a797`);
   - `git merge --ff-only <recovery-coordinator head>`.
6. Update config.toml and policy.json: add `[roles.recovery_operator]` and `[resources]`, plus the `recovery` and
   `environment` blocks. **Add `recovery.authorizations`**, for example `service_restart` on
   `com.local.pod-dispatch.live` and `controller_environment` on the state root. Gate: `buildctl doctor` passes.
7. `buildctl release-install --note '<head>'`, which ends the drain. It is refused while a worker of another release
   still runs.
8. `launchctl bootstrap` the workers. The first open applies migrations 1–3. Gate: `buildctl workers` shows three
   live workers of the new release.
9. Canary: one small build is accepted with no recovery calls.
10. For each BLOCKED task, run `recovery-migrate --preview`, then `--apply` only with the user's go-ahead.
11. Install the staged skills. The previous versions are in the plan's `skills.diff`.

Rollback:

1. Drain, then bootout the workers.
2. `git reset --hard 9c8db11` in the live checkout, then `git stash apply` the saved entry by its sha.
3. Restore the previous config.toml and policy.json.
4. Start the workers.

Migrations are additive, and the plan showed the old code reading the migrated database. The backup is needed only if
integrity_check fails.

Migration previews on the copy (read-only):

- **t-20260915-0e8a8ea2** (BLOCKED on V-review):
  - apply allowed;
  - episode `spec:V-review`, owned by Astra;
  - V-review proposed as reviewer-assessable;
  - 0 qualifying cycles proven.
- **t-20260915-dddd9356** (last blocked on a builder timeout):
  - apply allowed;
  - episode `call:builder`;
  - V-REVIEW proposed as reviewer-assessable (it becomes its own episode once the timeout clears);
  - 0 cycles proven.

## Limitations and unresolved issues

- **No live action was taken or tested**: no drain, install, migration or skill install. The procedure above is
  verified only through the isolated plan.
- **`recovery.authorizations` ships empty.** Until the operator adds entries, Terra can only observe (`queue.health`,
  `queue.reconcile_job`, `temp_dir.ensure`). Faults that need a restart or a cleanup then go on to Astra's cycles.
- **External work outside the controller's runbooks is not repaired**: a pod or tunnel change, missing secrets, new
  purchases. Affected builds wait (WAITING_DEPENDENCY) and, when the probes stop, show that plainly. Nothing tells
  the user to fix it as a matter of routine.
- **Dependency cache limits**:
  - A root `preinstall`/`postinstall` script that needs project source fails loudly, because the install directory
    holds only recipe inputs. A per-project recipe with more `inputs` works around it.
  - npm workspaces need a project recipe.
  - pnpm lockfile `file:` dependencies are read from package.json only.
  - Cache entries under a `cache_root` outside the state root are not garbage-collected.
- **Idempotency protects only checks that pass `BUILDCTL_IDEMPOTENCY_KEY` to the queue.** An oracle written
  before this release does not; its reruns are still reconciled before running, but duplicate submission depends on
  the check.
- **Manual-evidence classification in a preview is a keyword proposal.** The binding decision is Astra's
  verbatim-criteria amendment, validated by `contracts.evidence_equivalence_errors`.
- **Memory pressure uses `kern.memorystatus_level` on macOS.** An unreadable value is recorded as unknown and is not
  treated as pressure.
- **Read-only commands of both releases cannot open a WAL database** that no writer holds and that has no
  `-wal`/`-shm` files, as with a freshly copied database. This is pre-existing and harmless while workers run; the
  plan holds a connection during its checks.
- **The replays map every executable check to an offline harness check.** Materialization (V-REDESIGN), risk tags
  and real oracles are not replayed there; A03 and A04 cover materialization and oracle repair separately.
