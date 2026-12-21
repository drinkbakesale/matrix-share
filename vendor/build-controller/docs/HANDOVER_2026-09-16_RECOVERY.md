# Handover, 2026-09-16: recovery coordinator implementation

> **Update (second session, same day): implementation complete, not deployed.** Sections 2–3 below are history.
> Read `docs/RECOVERY_IMPLEMENTATION_REPORT.md` first. It has A01–A32 mapped to passing tests, 28/28 mutants
> killed, audit replays, and the release plan (7/7 gates against a read-only backup of the live database) with the
> live deploy, migration and rollback procedure.
> What remains is operator work that needs the user's go-ahead:
> - add `recovery.authorizations` to the live policy;
> - run `scripts/release.py plan`, then the procedure it prints;
> - migrate the two blocked tasks with `recovery-migrate`;
> - install `release/skills/`.
> Nothing live was touched.

Read this first; it stands on its own. The work implements the controller audit in
`~/Documents/controller-audit-2026-09-16/`:
- `ARCHITECTURE_PLAN.md`: findings and target design.
- `CLAUDE_CODE_INSTRUCTIONS.md`: six work packages and acceptance cases A01–A32.

Read both before continuing. The audit's evidence is also there: `evidence.json`, `task-sources/` and
`source-snapshot/`.

---

## 0. Where the work is (do not mix these up)

| Thing | Location |
|---|---|
| **Working copy (all new work)** | `~/Projects/agent-build-controller-recovery`: a git worktree on branch **`recovery-coordinator`**, with its own `.venv` |
| **Live install (never edit)** | `~/Projects/agent-build-controller`, branch `main`, HEAD `9c8db11`, plus a large uncommitted diff. Three launchd workers (`com.local.agent-build-controller.worker.{1,2,3}`) run this checkout through an editable install. Any edit there changes running workers. |
| Live state (never touch) | `~/.local/state/agent-build-controller/` (`controller.sqlite`, tasks) |
| Installed skills (not yet replaced) | `~/.codex/skills/build-router/SKILL.md`, `~/.codex/skills/build-operator/SKILL.md` |

The brief authorizes implementation and isolated testing only. It does not authorize deployment, resuming live tasks,
GPU runs, or rewriting installed skills. Stage everything and deploy only when the user asks.

### Commits on `recovery-coordinator` (oldest first)

| Commit | What |
|---|---|
| `9c2a797` | Baseline: the uncommitted runtime source copied verbatim (57/57 files match the audit `source-manifest.json` sha256) |
| `af3d9eb` | WP1: evidence graph (review evidence, oracle approval before execution, dependency order, path checks) |
| `c40ed2e` | WP2+3 core: durable recovery coordinator, Astra cycles, Terra micro-repairs, runbooks, budget pools |
| `4e62f86` | answer/resume/rebind for NEEDS_USER and parked tasks; A09, A13, A14, A23 |
| `2ddc61d` | A17, A21, A22 |
| `270371d` | A10; inbox, health, report, notify and wait handle the new states |
| `7e443bb` | A05 bundle path correction; A16 same-reviewer correction |
| `8dbf823` | A19 intake context (`submit --parent/--context-file`) |

**Suite:** `cd ~/Projects/agent-build-controller-recovery && .venv/bin/python -m pytest -q -p no:cacheprovider`.
It took about 5 minutes and reported **288 passed** at `8dbf823`.

---

## 1. Design decisions already made (do not relitigate)

- **Opt-in per task policy, legacy kept.** New recovery behavior applies only when a task's frozen `policy.json` has a
  `recovery` block (coordinator, Terra, pools, new states). Dependency preparation will likewise depend on an
  `environment` block (WP5).
  - Tasks frozen under older policies keep the old behavior: `stop_gate.py` auto_recovery, repair grants, one Astra
    diagnostic, BLOCKED.
  - The 245 original tests stay as regression coverage for that legacy path.
  - The WP1 evidence graph and WP4 intake apply to every task.
- **Test harness:** `tests/helpers.py` `Harness` uses `config/policy.default.json`, which has no `recovery` block yet.
  New tests call `use_recovery(h, **overrides)`, which applies the luna-led routing plus a `recovery` block.
  - When WP6 adds `recovery` and `environment` to `policy.default.json` (the install template), `Harness.__init__` must
    **strip them** so legacy tests keep their meaning.
- **New task states:**
  - `RECOVERING` (active).
  - `WAITING_DEPENDENCY` (scheduled by `tasks.wake_ts`; the worker picks it up when due; a `wake_ts` of NULL means
    parked until an operator runs `resume` or `cancel`).
  - `NEEDS_USER` (decision kind `recovery_escalation`, options `guidance` / `cancel` / `approve_amendment`).
  - BLOCKED remains for legacy tasks, and for "hard" faults inside recovery itself: `Controller._fault` sets
    `hard=True` when the state is RECOVERING or WAITING_DEPENDENCY, to avoid silent loops.
- **Schema migrations:** `store.MIGRATIONS` plus `PRAGMA user_version`, one immediate transaction per migration.
  - Migration 1 adds the recovery tables, `tasks.wake_ts`, `calls.budget_pool`, `calls.release_id` and
    `notifications`.
  - It is additive, so the old release can still read the database.
  - A read-only Store refuses an unmigrated database.
- **Typed failures** (`failures.py`): `classify_block(task, reason, detail, facts, decision)`.
  - The incident key is the obstructed component: `product` | `spec:<ids>` | `setup:<profiles>` | `call:<role>` |
    `output:<role>` | `dependency:<role>` | `bundle` | `context` | `requirement` | `decision` | `capacity` |
    `integrity` | `controller:<stage>` | `unknown:<stage>`.
  - Call sites pass structured `failure=` facts to `Controller.block()`.
- **Episodes** (`episodes.py`): one row per (task, component), reopened and never reset.
  - Cycles move `directing → executing → succeeded | failed | abandoned`; `close_cycle` is guarded so a cycle closes
    exactly once.
  - Progress markers (`state:X`, `left:X`, `call_ok:role`, `spec_pass:id`, `setup_ok:profile`) are observed in
    `Controller.transition._observe` (before the `before` hook), in `verifying._route` and in `review_outcomes._record`.
  - `state:ACCEPTED` clears everything.
  - Event names: `recovery_cycle_outcome` (a cycle close), `recovery_cycle_executing` (plan hook),
    `recovery_plan_executing` / `recovery_cycle_failed` (transitions).
- **Coordinator** (`coordinator.py`): `handle()` computes the decision before the transaction, then applies it with
  guarded writes in the transition's transaction.
  - If a cycle is executing, that cycle fails; after `max_failed_cycles` (3) in the current escalation round, escalate
    to NEEDS_USER.
  - Director-owned kinds (`missing_context`, `requirement_conflict`, `capacity`) start a cycle directly.
  - Otherwise: a deterministic retry if the owner is the controller, then Terra micro-repairs (2), then Astra.
  - `provider_unavailable` goes to `park()` (backoff and a probe limit; refused calls go to the `probe` pool and are
    not counted).
  - Capacity with `budget_kind` reserve_calls or lifetime parks with `capacity_exhausted` and no scheduled probe.
  - `fail_directed_cycle()` handles plans that are not executable or only carry `requires_user`.
- **Astra plans** (`recovery_plan.py`, role `recovery_director`, schema `recovery_plan`, prompt `RECOVERY_DIRECTOR`).
  - The plan is checked for: ordered action DAG, registered and authorized runbooks, a reachable resume stage, and an
    amendment staged through `stages/amendments.stage_amendment`. The amendment may not change user requirements and
    may replace manual evidence only verbatim (`contracts.evidence_equivalence_errors`).
  - An unchanged failed plan with no `new_evidence` is refused (A29).
  - Success markers are the plan's markers plus the episode minimum.
  - `execute()` runs the runbooks, spawns maintenance tasks if any, then makes one transition to the resume stage.
    When the plan amends the contract, that transition is `apply_amendment(to_state=...)`.
- **Terra** (role `recovery_operator`, config `roles.recovery_operator.model` is now required, schema
  `operator_action`, prompt `RECOVERY_OPERATOR`).
  - Terra proposes runbooks only, via `runbooks.py`: `temp_dir.ensure`, `queue.health`, `queue.reconcile_job`,
    `service.restart`, `artifacts.cleanup`.
  - Each runbook has capability, targets, precondition and postcondition. Side effects go through injectable
    `runbooks._run`, `_fetch` and `_sleep`.
  - Authorization comes from `authority.decide` against `policy.recovery.authorizations`; `observe` is always allowed.
  - `maintenance.py`: linked child tasks, never recursive.
- **Handlers:** `stages/recovering.py`.
  - Director and operator call failures are handled locally (one retry, then the cycle fails or the micro-repair is
    spent).
  - Unavailable providers park with the recovery pointer `ctx.recovery = {episode_id, step, resume_state, cycle,
    corrections, attempts}`.
- **Repairs:** `repairs.coordinated_repair`. The routine repair allowance applies first; inside an executing product
  cycle the limit is `builder_attempts_per_cycle` (2); after that the failure goes to the coordinator. No grants, no
  single diagnostic.
- **Budget** (`budget.py`, coordinated tasks only):
  - Separate normal and reserve call pools.
  - Active seconds (recorded by `Worker.step`).
  - `user_wait` time (recorded when a task leaves BLOCKED or NEEDS_USER).
  - An unattended lifetime limit.
  - `exhaustion_kind()` feeds `CallOutcome.budget_kind`.
- **Also added:**
  - `release.py`: `identity()`, recorded on `calls.release_id`.
  - `incident.py`: packets for Astra and Terra.
  - `context.py`: WP4 intake.
  - `oracles.py`: staging and approval of materialized oracles.
  - `envprep.py`: the legacy dependency preparation, moved; the `environment` branch calls a not-yet-written `deps.py`.

---

## 2. Acceptance status (ACCEPTANCE.md section 5b, traceability-tested)

**Implemented and mapped (25):**

| Cases | Test file |
|---|---|
| A01, A02, A03, A27, A32 | `tests/e2e/test_evidence_graph.py` |
| A09, A11, A12, A13, A14, A15, A20, A23, A28, A29, A31 | `tests/e2e/test_recovery_coordinator.py` |
| A05, A10, A16, A17, A19, A21, A22 | `tests/e2e/test_recovery_capacity.py` |
| A26 (partial: evidence equivalence only) | `tests/unit/test_evidence_contracts.py` |
| A30 (partial: via the A12 manual→review-evidence migration) | `tests/e2e/test_recovery_coordinator.py` |

**Missing: A04, A06, A07, A08, A18, A24, A25**, plus the full A26 migration command and a dedicated A30 replay test.

**Adding an A row:** when you add tests for a new ID, append its row (copied from the brief's table) to `ACCEPTANCE.md`
section 5b in ID order. Then set the count in `tests/test_traceability.py` to `9 + 6 + 13 + 11 + 14 + <number of A
rows>`.

---

## 3. Remaining work, in order

1. **WP5: environments** (A06–A08). Write `src/buildctl/deps.py` and call it from
   `envprep.prepare_checkout` when `policy.environment` is set.
   - **Install recipe:** resolve it from the committed manifest and lockfile:
     - npm: `npm ci`, adding `--install-links` when `.npmrc` has install-links or the lockfile is in install-links form
       (a `node_modules/<pkg>` entry with `resolved: file:` and no `link: true`);
     - pnpm: `pnpm install --frozen-lockfile`;
     - uv: `uv sync --frozen`.
     - A per-project override comes from `environment.project_recipes`. Never mutate the global profile.
   - **Run when absent:** prepare dependencies when none are installed, not only when they mismatch (A06).
   - **Cache:**
     - The key covers toolchain versions, platform, argv, lockfile and manifest hashes, and the content of external
       `file:` dependencies.
     - Populate under `fcntl.flock`: install in a temp directory inside the cache root, `os.rename` into place, then
       make it read-only.
     - Put external `file:` dependencies as frozen copies inside the entry, at the right `../` depth.
     - Link the checkout to the cache entry.
     - Readers must never see a partial entry (A08, concurrent test).
   - **Errors:** `run_setup` output should carry `first_error` (the first npm error / `ERR!` / Traceback line), the tail
     and the log path. `envprep._legacy` already prints `first_error` when present.
   - Test with a fake installer script; real npm only in a test marked `allowed_skip`.
   - Update `ENVIRONMENT_SCHEMA` in `policy.py`; its current shape is a placeholder.
2. **A18: external jobs.**
   - Give each executable spec a stable `BUILDCTL_IDEMPOTENCY_KEY`, e.g. `bc-<task>-<spec>-<sha(binding_hash+spec)[:16]>`,
     and persist it in a new migration-2 `external_jobs` table before the spec runs.
   - pod-dispatch already deduplicates `POST /api/jobs` by `idempotency_key` per project (`scheduler.py:55`).
   - Test with a local fake HTTP queue: acknowledgement lost, retry, exactly one job.
   - `runbooks.queue.reconcile_job` already observes jobs without resubmitting.
3. **A24: resource pressure.**
   - Preflight (free disk, temp write, basic memory) before heavy stages.
   - Worker admission throttles heavy work (BUILDING, VERIFYING) under pressure.
   - `artifacts.cleanup` must keep checkouts that are active or referenced (keeps the `verification_run_id` in each
     live task's ctx) and must never touch anything outside the state root. Test that.
4. **A25: drain and release handshake.**
   - Migration 2: a `workers` table (worker_id, release_id, pid, heartbeat, draining) and a `controller_releases` table
     (the installed release).
   - `buildctl drain`.
   - A worker whose `release.identity()` differs from the installed release stops claiming work after its current
     step and exits.
   - Add a SIGTERM graceful stop.
5. **A04:** a frozen oracle with an AST-location defect (event 227 in the audit).
   - Builder returns `needs_design` → Astra reviewer amendment v2 fixing the oracle, requirement rows unchanged.
   - Assert the v1 files and hashes are untouched, the v2 evidence is new, and no user decision was created.
   - This is mostly existing flow; it needs the test.
6. **WP6: migration and release.**
   - **A26:** `buildctl recovery-migrate TASK --preview | --apply --note`.
     - Preview is read-only JSON: state, legacy counters and grants, findings, contract versions, manual specs
       classified, and the proposed episode at zero cycles with `legacy_history_json` attached.
     - Apply rebinds operational policy only; refuse if any acceptance-relevant key differs.
     - Apply adds `recovery_director` and `recovery_operator` to `models_json`, opens the episode, and moves BLOCKED to
       RECOVERING/direct.
     - Old repairs never count as cycles.
     - Preview against a read-only copy of the live database is acceptable evidence; never write live state.
   - **A30 replay:** sanitized fixtures from `task-sources/t-20260915-0e8a8ea2/v2` (V-review manual) and
     `t-20260915-dddd9356/v1` (V-REVIEW manual, after a builder timeout).
     - Strip request text; keep IDs, kinds and profiles.
     - Legacy policy must reproduce the old routing (INFRA finding sent to the builder, then block).
     - The new policy must route to Astra evidence migration and review evidence, with zero builder repairs.
     - Write a `scripts/replay_audit.py` report outside the repo.
   - Add `recovery` and `environment` blocks to `config/policy.default.json` (and strip them in the Harness).
   - Update `config/buildctl.example.toml` (`[roles.recovery_operator] model = "gpt-5.6-terra"`).
   - Status and report: show budget pools, active seconds, lifetime and episodes (`cli._status`, `report.py`).
   - Staged skills (do not install): `release/skills/build-router/SKILL.md` and
     `release/skills/build-operator/SKILL.md`. Remove "stop on every error", manual infrastructure handoff, grant
     workflows and duplicate confirmation; describe NEEDS_USER after three cycles.
   - Update `docs/OPERATIONS.md`, `docs/ASTRA_IMPORT_INSTRUCTIONS.md`, `ARCHITECTURE.md` §7 and ACCEPTANCE O07 wording
     (legacy only).
   - **`scripts/release.py`:**
     - identity (old and new release hashes);
     - database backup plus migrate on a copy;
     - rollback check: run the baseline code (`git worktree add` of `9c8db11`/`9c2a797`) read-only against the migrated
       copy;
     - drain order: stop workers, install code, update `config.toml` (old workers reject the new `[roles]` key), start
       workers;
     - skill staging diff.
   - Update the mutation check: new anchors for coordinator invariants (for example removing the `close_cycle` guard).
     Run it on a copy only.
   - **Final deliverable:** `docs/RECOVERY_IMPLEMENTATION_REPORT.md`, containing:
     - A01–A32 mapped to tests and results;
     - replay results;
     - the deploy, migration and rollback procedure;
     - limitations.

---

## 4. Traps (learned the hard way)

- **Do not rediscover these:**
  - `~/.claude/hooks/redgreen.py` is unusable here: it reverts untracked modules. To prove a test fails, mutate a
    **copy** of the source and run with `PYTHONPATH=<copy>/src`.
  - Mutation anchors must match exactly once. Check by loading `scripts/mutation_check.py` MUTANTS and counting each
    anchor in `SRC/file`. M05 and M17 anchors were already adjusted.
  - `recovery.py` is crash reconciliation, not the coordinator. Check `git status` before writing a module whose name
    might already exist.
- **Worker step counts in tests:**
  - `import_plan` → CONTRACT_READY → (1) BUILDING → (2) VERIFYING → (3) next stage.
  - A parked task with `initial_seconds: 0` is re-picked immediately by `worker --once`.
  - After a crashed subprocess worker, sleep past the lease (use `h.write_config(lease=1.0)`).
- **Fake agent** (`adapters/fake_agent.py`):
  - A whole-value `"${cycle}"` keeps int type.
  - `writes` are relative to the call's cwd; the director's cwd is `recovery_out/`, so amendments go in
    `amendment/...` (`helpers.amendment_writes`).
  - `write_abs` writes absolute paths.
  - Helpers: `plan()` builds a fake director step; `operator_step()` is in `test_recovery_capacity.py`.
- **`Controller.transition`:** a `before` hook that writes `tasks.ctx_json` is overwritten by the CAS update. Pass ctx
  through the `ctx=` argument instead.
- **Messages some tests match on:** the rebind message must keep the phrase "requires a blocked task".
- **Surfaces:** with state names changing, keep inbox, milestones, report, notify and health in step
  (`milestones._stage` indexes a dict by state).
- **User rules:**
  - Errors loud, no silent fallbacks.
  - Questions to the user as plain text, not a picker.
  - Commit only on the branch; the live checkout stays untouched.
  - No live trading or GPU spend without explicit authorization.
