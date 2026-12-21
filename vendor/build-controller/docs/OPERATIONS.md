# Operating the Agent Build Controller

## 1. Fresh installation

Requirements: macOS or Linux, Python 3.11+, Git 2.39+, the Codex CLI (`codex exec`) logged in with an account that can use Astra, and the Claude Code CLI logged in.

```bash
cd ~/Projects/agent-build-controller
uv venv --python 3.11 .venv            # or: python3.11 -m venv .venv
uv pip install --python .venv/bin/python -e ".[test]"
mkdir -p ~/.config/agent-build-controller
cp config/buildctl.example.toml ~/.config/agent-build-controller/config.toml
cp config/policy.default.json   ~/.config/agent-build-controller/policy.json
```

Then edit the two files:

- `config.toml`: set `roles.routine_reviewer.model` to a cheaper GPT model **your** Codex account can use, `roles.builder.model` to the Claude Code model, and `roles.recovery_operator.model` to the recovery operator (Terra, `gpt-5.6-terra`). Nothing is filled in for you, and nothing falls back to another model. `astra_model` is the Astra slug; the architect, the Astra reviewer and the recovery director always use it. `[resources]` sets the host's disk and memory thresholds for heavy stages (section 2b).
- `policy.json`: replace `audit.salt` with a random per-installation value. Review `path_rules`, `content_rules`, `routine_path_globs`, `candidate_files.exclude_globs`, `environment_profiles` and `budget` for your repositories. The shipped policy enables the recovery coordinator (`recovery`) and dependency preparation (`environment`, empty for the defaults); add the standing authorizations recovery may use to `recovery.authorizations` (section 2b). Changing the policy changes its hash: tasks already queued keep the policy they were submitted with, and certifications bound to the old hash stop applying.

Check the installation:

```bash
.venv/bin/buildctl doctor               # static: executables, flags, auth status, config, policy, state root
.venv/bin/buildctl doctor --live-smoke  # explicit: 6 small real calls (Astra, routine reviewer, builder x 2 turns)
```

`--live-smoke` checks model access, schema-constrained output, and resumption by exact session ID. Codex does not report the serving model, so for Codex roles the requested model is recorded along with that limitation. Claude Code reports its model, and that is recorded.

## 2. Running a task

### Submit a request (Astra designs the contract)

```bash
buildctl submit --repo ~/code/myrepo --request-file request.md [--base REF]
buildctl worker --once        # or run a persistent worker, section 4
buildctl status TASK_ID
buildctl report TASK_ID
buildctl events TASK_ID [--follow]
```

If the checkout has uncommitted changes, `submit` refuses unless `--base` names a committed snapshot. The controller never stashes, resets, cleans or includes your uncommitted work. Each task gets its own branch, `buildctl/<task_id>`, and a worktree under the state root.

### Import a plan Astra already wrote (no second planning call)

A bundle directory contains:

```
request.md          the user's original request, verbatim
architecture.md
contract.json       task_id "__assigned_on_import__", base_commit = the commit you pass to --base
oracle/             executable acceptance cases and fixtures referenced by contract.oracle_artifacts
```

```bash
buildctl seal-bundle BUNDLE_DIR     # fills request_hash, architecture_artifact_id, oracle sha256
buildctl import-plan --repo ~/code/myrepo --bundle BUNDLE_DIR --base <commit>
```

The bundle is validated against the same schema and rules as an architect-produced contract. The task's provenance records it as `imported_plan` with `author_authenticated: false`. See `docs/ASTRA_IMPORT_INSTRUCTIONS.md` for the instruction to give Astra in a Codex session.

### Follow a task milestone by milestone

```bash
buildctl wait TASK_ID --after 0     # then run the `next:` line it prints, until status is accepted/blocked/cancelled
```

`wait` blocks until the next milestone:
- contract frozen
- builder finished
- checks passed or failed
- a review outcome
- ACCEPTED, BLOCKED or CANCELLED

While blocked it streams one line per agent action: builder tool calls, reviewer shell commands and check results. It then prints a summary, a `status:` line (`continue`, `waiting`, `accepted`, `blocked`, `cancelled`) and, unless the task is finished, a `next:` command with the event cursor.

Behavior details:
- **Read-only:** it opens the database with `mode=ro`, so it runs inside a Codex read-only or workspace-write sandbox.
- **No wakeup theft:** it never reads the worker's wake FIFO.
- **Timeout:** without `--after` it waits for the next milestone from now. `--timeout` (default 1200 s) returns `status: waiting`.
- **Dead worker:** if the task is active but no worker has held any lease for `--worker-grace` seconds (default 45), it fails with exit code 2 instead of waiting forever.

### Follow a task with no model in the loop

```bash
buildctl follow TASK_ID
```

`follow` runs `wait` in a loop in your terminal. Milestones and activity print as they happen, and no model call is made while the build runs. A Codex session that follows with `wait` instead re-sends its whole conversation on every poll of the running command; in one long build-router window that polling was about 40% of its tokens.

When the task blocks, `follow` offers the actions for that reason: answer the decision, grant repair attempts (`--grant-repairs`) or calls and time, or resume after fixing the cause. `[d]` opens a fresh `codex` session (`--assistant` to change the command) whose prompt names only this task's status, report, decision file and architecture; exit it to return to `follow`. Nothing is answered, granted or resumed unless you type it. Exit codes: 0 accepted, 1 cancelled, 3 left blocked or
parked, 4 a session build's turn (section 2c).

The Codex skill `~/.codex/skills/build-router/SKILL.md`:
1. Astra writes and imports the bundle.
2. Astra tells you to exit Codex and run `buildctl follow TASK_ID` in the same terminal tab.
3. A session opened with `[d]` uses the skill's decision mode.

### Operator tab, inbox and notifications

- `builds` (defined in `scripts/codex-handoff.zsh`) opens Codex on `gpt-5.6-terra` with the `build-operator` skill. It shows what needs you, relays your answers and grants as exact `buildctl` commands after you confirm, and submits new build requests with `buildctl submit`, so Astra plans inside the controller in a fresh context. It never plans or reviews.
- `buildctl inbox [--hours 24] [--json]` lists builds that need you, running builds, and builds finished recently, with the next command for each. It is read-only and uses no model.
- With `[notify] enabled = true` in the config, a worker sends a macOS notification (`osascript`) when a task becomes ACCEPTED or NEEDS_USER (one per escalation of a recovery episode), and, for tasks under a legacy policy, BLOCKED. RECOVERING and WAITING_DEPENDENCY never notify: they show in the inbox. A failed notification is recorded as a `notification_failed` event and printed, never raised.
- Legacy policies only (no `recovery` block): the policy key `standing_repair_grants` gives every task that many automatic repairs past the repair allowance and the Astra diagnostic, before it blocks on `repair_limit`.
- The inbox shows each build's project, stage or result, when it started, and when it last changed (a task event, or output from an agent call still running). Task ids and branches are only in `--json`. A red PROBLEMS section on top lists anything that has stopped (see Watchdog).
- **Watchdog.** `buildctl health` checks, with no model, for: no build worker running; an active build no worker holds; a held build with no update for `[watch] stall_minutes` (default 20); a check past its time limit; and, with `[watch] pod_dispatch_env`, the GPU queue not answering or paused, its pod worker unseen for 2 minutes, or a job left uncertain. launchd `com.local.agent-build-controller.watchdog` (from `buildctl launchd-plist --watchdog`) runs `health --notify` every 120 s. It sends a macOS notification when a problem appears, hourly while it lasts, and when it clears. A failed notification is retried on the next run and makes that run exit non-zero (log `state_root/watchdog.log`, state `state_root/health.json`). The inbox flags a watchdog that is not installed or has not run for 10 minutes. Disarm: `launchctl bootout gui/$(id -u)/com.local.agent-build-controller.watchdog`.
- **The wall clock stops while a build is BLOCKED.** Leaving BLOCKED records a budget grant for the time spent waiting (`note: clock paused for Ns spent BLOCKED (<reason>)`), so a question asked in the evening and answered the next morning no longer kills the build with `budget_exhausted`.
- **Standing authorizations.** The optional policy key `standing_authorizations` (a list of plain sentences) is shown to Astra in every review, with the rule that it may ask the user only about something that changes what they asked for, spends money, or cannot be undone: environment, tooling and controller-internal corrections are Astra's to direct as findings. The installed policy authorizes GPU use, controller environment repair, test-harness correction, and re-running work after an infrastructure fix.
- **Oracle mistakes are caught at planning.** `validate_contract` syntax-checks every oracle artifact (`.py` compiled, `.js`/`.cjs`/`.mjs` via `node --check` when node exists), so a broken oracle is rejected in seconds instead of after a builder call. A `json_assertions` report that is malformed now names the fix (for example a boolean `"passed": true` where a `"status"` string belongs); the failure class stays `malformed_report` and the explanation reaches the author.
- An Astra infrastructure block (recommendation `blocked`, with only infrastructure findings) resumes into BUILDING in repair mode. Once the cause is fixed outside the task, `buildctl resume` re-runs the work instead of re-reviewing evidence gathered while the infrastructure was down.

### Live GPU work through pod-dispatch

The user authorized every build to use the RunPod GPU whenever it needs to (2026-09-15). The only route is the
`~/Projects/pod-dispatch` queue:

- Mac control plane: launchd `com.local.pod-dispatch.live` runs `server.py --mode live --port 8766` (state in
  `live.sqlite3` next to it, log `~/.local/state/pod-dispatch/live.log`). `~/.config/pod-dispatch/dispatch.env` (chmod 600,
  never committed) holds `DISPATCH_TOKEN` and `POD_DISPATCH_URL=http://127.0.0.1:8766`.
- Tunnel: launchd `com.local.pod-dispatch.tunnel` is `ssh -N -R 127.0.0.1:8766:127.0.0.1:8766` to the pod. **The pod's SSH
  IP and port change on every pod restart;** edit the plist, then `launchctl bootout` and `bootstrap` it.
- Pod: `/workspace/pod-dispatch/` holds `worker.py`, `llama_adapter.py`, `worker.local.json`, `dispatch.env`, and
  `voc122b_load.sh` / `voc122b_unload.sh`. `start.sh` starts the adapter (port 9101) and the worker; rerun it after every
  pod restart. Loading `voc-122b` first asks creative-judge to unload through its own `/v1/models/unload`, and refuses if
  the card is still occupied. Creative-judge reloads on its next request once `voc122b_unload.sh` has freed the card.
- Controller: the three worker plists `source dispatch.env` before starting, so builders inherit the queue variables.
  Policy profile `live_benchmark` is available, with `DISPATCH_TOKEN` and `POD_DISPATCH_URL` in `env_passthrough`.
- Contracts: a check that needs the GPU uses `live_benchmark` with `network_policy: required` and must be executable. The
  validator rejects a `manual_evidence` spec that needs the network: the controller never runs manual evidence, so such a
  spec can only block, as `t-20260915-a67bbdda`'s `V-LIVE` did.
- Idempotency: every networked check receives `BUILDCTL_IDEMPOTENCY_KEY`, derived from the task, the check and its exact
  binding and recorded (table `external_jobs`) before the check starts. The check must send it as `idempotency_key` on
  `POST /api/jobs`; pod-dispatch returns the existing job for a repeated key, so a rerun after a lost acknowledgement,
  a timeout or a crash never starts a second experiment. Before rerunning a check whose job is uncertain, the controller
  reads the queue for that key and records the checkpoint; a job the queue reports `uncertain`, or a queue that does not
  answer, is not rerun (recovery reconciles it, or the task waits on the queue).
- Projects are registered by name in the queue (`POST /api/projects`); look a project's id up in `GET /api/state`.
  `voc-miner` is `15eae2b2acad4ae3`.

### Planning-session handoff

`buildctl import-plan ... --handoff` (or `buildctl handoff TASK_ID`) ends an Astra planning session once its plan is imported, with no further model turn:

- `~/.zshrc` sources `scripts/codex-handoff.zsh`. Its `codex` function runs Codex and, when a handoff was recorded for this terminal, starts a fresh Codex session. Subcommands (`codex exec` and the like) and non-interactive use pass straight through.
- Under that function, `handoff` writes `handoff/handoff-<tty>.json` under the state root and sends SIGTERM to the Codex session before the import command returns, so Codex never sends the command's output back to the model. A detached helper sends SIGKILL if Codex is still alive five seconds later. The function resets the terminal first.
- Without the function, the session stays open and `handoff` only reports the task.
- The planning conversation is saved; `codex resume` reopens it. `CODEX_HANDOFF_RESTART=0` skips the fresh session.

### Pending decisions, resume, cancel

- An operator may restore an existing verification profile for one blocked task with
  `buildctl restore-environment TASK_ID --profile live_benchmark --note 'user authorization'`.
  This records an event and runtime availability in task context, preserves the frozen policy,
  contract and suite hashes, and invalidates the previous verification binding. It does not
  resume the task or grant budget. Answer the pending decision or resume afterward. The next
  verification records the restoration in its environment fingerprint; restored live checks
  run only after required offline checks pass. Reload idle workers after installing controller changes.
- `NEEDS_USER` (decision kind `recovery_escalation`): three Astra-directed recovery cycles failed on the same obstruction. The decision lists each cycle's diagnosis, approach and outcome, and the smallest remaining decision. Answer with `buildctl answer TASK_ID --file answer.json` and `choice` `guidance` (your direction; Astra starts a new round of cycles with it), `approve_amendment` (only when a staged amendment is attached), `waive` or `cancel`. `waive` is offered only when what blocks acceptance is a reviewer's judgment (open blocking findings) or unpassed review/manual evidence, and the acceptance gate passes once those are set aside; the question's `waive` field lists the findings, requirements and specs it sets aside, and `waive_unavailable` says why it is not offered. It accepts the build on your authority (`accepted_by` names the waiver, findings become `waived`, event `requirements_waived` keeps your text). Executable checks, protected paths, stale bindings and pending oracle approvals are never waived.
- `WAITING_DEPENDENCY`: a provider or the GPU queue is unavailable; the task is probed with backoff and needs nothing from you. With `circuit_open` and reason `capacity_exhausted`, the reserved recovery capacity is spent: `buildctl resume TASK_ID --grant-calls N [--grant-seconds S]` adds capacity (a spending decision). `buildctl resume TASK_ID` without a grant ends any wait early and retries the stage now, for example after the probes stopped (`circuit_open`).
- The items below apply to tasks frozen under a legacy policy. Move such a task onto the coordinator with `buildctl recovery-migrate TASK_ID --preview`, then `--apply --note '...'` (section 2b).
- `BLOCKED missing_user_decision`: `buildctl status TASK_ID` shows the question and the decision file. Answer with `buildctl answer TASK_ID --file answer.json` containing `{"decision_id": "...", "choice": "...", "text": "..."}`. An answer for any decision other than the pending one is rejected as stale.
- `BLOCKED unavailable_provider | permission_denied | infrastructure_failure | invalid_agent_output`: fix the cause, then `buildctl resume TASK_ID`. Counters and budget are not reset.
- `BLOCKED budget_exhausted`: `buildctl resume TASK_ID --grant-calls N [--grant-seconds S]` records an explicit grant. Resuming without a grant re-blocks without making a model call.
- `BLOCKED repair_limit`: the repair allowance and the Astra diagnostic are used. `buildctl resume TASK_ID --grant-repairs N [--grant-calls M]` authorizes N more repair attempts and goes straight to a repair build. Each granted repair is consumed once; the task blocks again when they run out. Resuming without `--grant-repairs` is refused. The grant is recorded in the `task_resumed` event and shown as `counters.repair_grants` in `buildctl status`.
- `buildctl cancel TASK_ID`: stops the task's owned process groups (agent calls and verifications), keeps all logs, and the task can never be accepted.

An accepted task leaves a tested candidate commit on its task branch plus a report. Nothing is merged, pushed or deployed.

## 2b. Recovery coordinator, dependency preparation and upgrades

The audit of 2026-09-16 (`~/Documents/controller-audit-2026-09-16`) replaced overlapping retry, grant and diagnostic
counters with one coordinator. A task gets it when its frozen policy has a `recovery` block; older tasks keep the legacy
behavior until migrated.

**Recovery.** Every technical failure becomes a typed failure (`src/buildctl/failures.py`) keyed by the component it
obstructs (`spec:V-review`, `call:builder`, `setup:npm`, `resources:host`, ...). Each component has one recovery
episode per task, reopened and never reset by a restart, a policy rebind, a new candidate or a contract version.

1. A provider or the GPU queue unavailable: `WAITING_DEPENDENCY` with exponential backoff and a probe limit. Never a
   cycle, never a question.
2. A deterministic retry when the controller owns the fault (a timeout, an uncertain external job).
3. Up to two micro-repairs by Terra (`recovery_operator`), which may only propose registered runbooks
   (`src/buildctl/runbooks.py`: `temp_dir.ensure`, `queue.health`, `queue.reconcile_job`, `service.restart`,
   `artifacts.cleanup`, `deps.evict_entry`). Each runs only when an entry in `recovery.authorizations` covers its
   capability and targets; `observe` needs none. Example: `{"id": "queue-restart", "capability": "service_restart",
   "targets": ["com.local.pod-dispatch.live"], "granted_by": "user 2026-09-15", "bounds": {"max_uses_per_task": 2}}`.
4. Recovery cycles directed by Astra (`recovery_director`): diagnosis, an action plan (runbooks, a rebuild, a
   requirement-preserving contract amendment, a linked maintenance task), execution, and an outcome measured against the
   plan's success markers. Kinds only Astra can direct (a requirement conflict, missing context, spent capacity) go here
   first. An unchanged failed plan without new evidence is refused.
5. After the third failed cycle: one `NEEDS_USER` decision with the history. Nothing technical asks the user earlier.

Recovery calls draw on a reserved pool (`recovery.budget.reserved_calls`, default 24, eight per cycle) separate from
the normal pool (`normal_calls`, default 24); active work time is measured apart from waiting, with an unattended
lifetime limit. `buildctl status TASK_ID` shows `recovery.budget_pools`, `recovery.time`, `recovery.episodes` (with
cycles) and `external_jobs`; the report has a Recovery section. Acceptance never changes: three cycles never waive
evidence or reduce a requirement.

**Legacy tasks.** `buildctl recovery-migrate TASK_ID --preview` is read-only: state, legacy counters and grants,
findings, contract versions, manual specs with a proposed classification, and the episode migration would open.
`--apply --note '...'` keeps every acceptance-relevant key of the frozen policy (review routing, reviewer
independence, rules, profiles) and takes only operational keys from the installed policy (`recovery`, `environment`,
repair and budget limits, standing authorizations); it adds the recovery roles, opens the episode at zero failed cycles
with the legacy history attached (no legacy repair or diagnostic counts as a cycle) and moves the task to
RECOVERING, where Astra directs cycle 1. Whether manual evidence becomes review evidence is Astra's amendment, checked
against the original criteria verbatim.

**Dependency preparation** (`environment` block, `src/buildctl/deps.py`). A verification checkout always gets the
dependencies its lockfile declares, whether or not the repository has anything installed: npm (`npm ci`, plus
`--install-links` when the lockfile is in install-links form or `.npmrc` sets it), pnpm (`pnpm install
--frozen-lockfile`) or uv (`uv sync --frozen --no-install-project`). A repository can name its recipes instead,
`"project_recipes": {"/Users/me/Projects/app": "my-recipe"}`, with the recipe under `environment.recipes`; no global
recipe changes for one project. Installs populate a content-addressed cache entry under `state_root/dep-cache` (key:
argv, toolchain versions, platform, input hashes, the content of every `file:` dependency), once per key under a lock,
write-protected before `READY.json` is written. `file:` dependencies outside the repository are frozen copies inside
the entry, so the live sibling project is never read by the install or written by it. A failed install reports its first
actionable error and the log path. Terra's `deps.evict_entry` removes one bad entry; `artifacts.cleanup` collects entries
no remaining checkout links to.

**Resources** (`[resources]` in config.toml, `src/buildctl/resources.py`). Below `min_free_bytes` free disk or
`min_free_memory_percent` free memory, at most `max_heavy_under_pressure` tasks build or verify at once; the rest wait
(event `admission_deferred`). Below `critical_free_bytes`, or with an unwritable temp directory, a heavy stage does not
start: the fault goes to Terra (cleanup and temp runbooks).

**Upgrades.** Never install code under running workers. Workers register the release they loaded (`buildctl workers`)
and refuse to start beside a different installed release. The order, automated by `scripts/release.py` (see
`docs/RECOVERY_IMPLEMENTATION_REPORT.md`):

1. `buildctl drain --note 'upgrade' --wait 900`: every worker finishes the step it is in, releases its lease and exits.
   SIGTERM (a launchd `bootout`) does the same.
2. Back up `controller.sqlite`; install the new code; update `config.toml` (the new release adds
   `[roles.recovery_operator]` and `[resources]`, which the old release rejects, so this happens after the old workers
   stop).
3. `buildctl release-install --note '<commit>'` records the new release and ends the drain. It is refused while a worker
   of another release still runs.
4. Start the workers. Migrations run on the first open; each is additive, so the previous release can still read the
   database for rollback.

## 2c. Session builds: the chat builds, the controller decides (2026-09-18)

`docs/SPEC_2026-09-18_SESSION_DRIVER.md`. In a background build Claude runs headless in a worker and nothing is visible
in any chat. A **session build** is built by the interactive Claude Code chat that submitted it, so the user watches the
build and answers questions in that same chat. The Claude Code skill `~/.claude/skills/build-driver` drives it.

```
buildctl submit --repo REPO --request-file REQ --builder session     # also: import-plan ... --builder session
buildctl check TASK --wait-only        # Astra plans in a worker; exits 10 when it is the chat's turn
buildctl build-packet TASK             # the builder's exact inputs: request, architecture, contract, findings, schema
# ... a repair: before editing, diagnose every finding (the packet's DIAGNOSIS section) on the clean worktree:
buildctl diagnosis submit TASK --file PROPOSAL   # exit 0 authorized · 3 refused (reasons printed) · 2 unreadable
# ... the chat edits the worktree the packet names, then writes its builder report ...
buildctl check TASK --report REPORT    # validates, snapshots the candidate, then checks + reviews run in workers
```

A repair (open findings) counts only with a pre-edit diagnosis receipt for every finding, for worker and session builds
alike; `check --report` refuses an undiagnosed repair and leaves the chat's edits in place. Worker repairs make one
restricted diagnostic call first. Record, CLI, receipts, level 2 and recovery: `docs/DIAGNOSIS.md` (2026-09-29).

`check` exits 0 accepted · 10 the chat's turn (a repair: the findings are printed) · 20 the user must decide · 30 still
running (`--wait-only` again) · 1 cancelled · 2 error or a rejected report (nothing changed). Workers never advance a
session build's BUILDING stage, and it makes no builder call and spends no call budget; repairs still count toward the
repair limit. Time a session build spends in BUILDING, and time parked for an operator, is not charged to its time
budget. `submit --builder session` is refused while any running worker is of another release (an older worker would
build the chat's task itself): upgrade the workers first (section 2b).

**Every Codex call is fresh.** The architect, the reviewers, Astra escalations and the recovery director and operator
each start a new `codex exec` session carrying only their bounded packet. `calls.run_agent` refuses a resume for any
role but the Claude builder and the Codex adapter refuses to build a resume command. Carried over between calls, each
capped: open findings, the routine reviewer's output for Astra (20k chars), a reviewer's own rejected output for a format
correction (20k), the user's answers (4k each), recovery-cycle summaries. The policy key `fresh_reviewer_sessions` is
accepted and ignored. `doctor` no longer checks `codex exec resume`, and `--live-smoke` checks session binding for
Claude only.

**A build parked with nothing scheduled is a stop.** `WAITING_DEPENDENCY` with no probe scheduled (spent recovery
capacity, or a dependency circuit left open) now sends one desktop notification, ends `wait`/`follow`/`check` with
`needs_user` and the exact command (`buildctl resume TASK --grant-calls N` for spent capacity), appears under NEEDS YOU
in the inbox, and the watchdog prints the grant command. Before this it was silent (task t-20260917-123e456a sat parked
about 24 hours).

**Shadow v3 sidecar upgrade (2026-10-14).** The shadow sidecar adds migration 4 (label provenance; additive). After
the usual drain/backup/install, run `buildctl shadow init` (migrates the sidecar to schema 4), then optionally
`buildctl shadow relabel --dry-run` and `buildctl shadow relabel` to re-derive Claude Code labels under the current
policies (idempotent; captured rows, results and frozen run manifests are never edited). The Claude Code hook keeps
capturing on schema 2 or 3 but records labels without a version (reported as legacy) until `shadow init` runs. Bake-off
runs created before v3 cannot be resumed (their manifest has no `semantics`): start a new run id. See
`docs/SHADOW_DECISIONS.md` section 15.

## 3. Crash and resume

State lives in `state_root/controller.sqlite` plus task directories. All transitions are compare-and-swap with events.

1. If a worker dies, its lease expires after `worker.lease_seconds`. Start any worker (`buildctl worker` or `--once`).
2. On claiming the task, the worker reconciles in-flight work:
   - **A call that completed but whose result was never applied** is reused from its hashed `result.json`. No new model call is made.
   - **A call still marked started:**
     - If the process is still alive (matched by pid and OS start time), its process group is killed.
     - If a complete result is on disk, it is recovered.
     - Otherwise the call is marked `uncertain`. Its usage is recorded as unknown and its budget reservation stays charged.
   - **A builder call that did not finish cleanly:** the partial diff is saved to `attempts/<call>/partial.patch`, and the worktree is reset to the snapshot recorded when the call started. Only then can a new builder launch.
   - **An interrupted verification** is marked `interrupted` and rerun from a fresh export of the candidate. Its external jobs are marked `uncertain`; the rerun reuses their idempotency keys and checks the queue first.
3. Duplicate or late completions do not advance the task: the consume-once check or the version check rejects them, and a `transition_rejected` event is recorded.

Remote execution is not exactly-once. A timed-out or crashed provider call may still have done work or consumed quota, which is why its usage stays unknown.

## 4. Persistent workers (optional, explicit)

Each worker runs one task at a time. For parallel builds, for example several Codex windows each routing a project, install one launchd job per instance. Tasks are leased individually, so extra workers only pick up unleased work.

```bash
for k in 1 2 3; do
  buildctl launchd-plist --instance $k > ~/Library/LaunchAgents/com.local.agent-build-controller.worker.$k.plist
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.agent-build-controller.worker.$k.plist
done
launchctl list | grep agent-build-controller
# disarm all:
for k in 1 2 3; do launchctl bootout gui/$(id -u)/com.local.agent-build-controller.worker.$k; done
```

Instance `k` logs to `state_root/worker.k.log`. Parallel builds multiply two things:
- **Model usage:** each running task has its own builder and reviewer calls.
- **Disk:** each candidate gets a worktree plus fresh exports for verification and review. A larger repository used 3.3 GB of state for one task on 2026-09-14.

A single, unnumbered worker still works as below.

```bash
buildctl launchd-plist > ~/Library/LaunchAgents/com.local.agent-build-controller.worker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.agent-build-controller.worker.plist
# disarm:
launchctl bootout gui/$(id -u)/com.local.agent-build-controller.worker
```

The plist sets `PATH` to the `PATH` of the shell that generated it, because launchd's default `PATH` finds neither `codex`, `claude` nor pyenv's `python3`. Trim version-pinned entries (such as plugin caches) before installing.

An idle worker blocks in `select()` on `state_root/wake.fifo`. `submit`, `import-plan`, `answer` and `resume` write to that FIFO. The worker also wakes when a lease it is waiting on expires, or after `idle_max_seconds`. Idle workers make no model calls.

## 5. Reviewer certification and audits

- The default is shadow mode: `routine_auto_accept=false` and no certification. Every routine approval is reviewed again by Astra, and disagreements are recorded.
- Luna-led routing is an operator choice (the policy installed on this machine uses it since 2026-09-15): `routine_review_before_mandatory_astra`, `routine_auto_accept` and `fresh_reviewer_sessions` true; `routine_accept_requires_certification` and `mandatory_reasons_require_astra_acceptance` false; `audit.rate_percent` 0. The routine reviewer then reviews every passing candidate, sends repairs straight to the builder and may accept, high-risk tasks included, without certification. Astra is reached only when the reviewer escalates (architecture or semantic findings, unverified requirements, requested decisions), when the builder raises a design question, or for the repair-limit diagnostic. Every review starts a fresh session. Absent keys keep the conservative behavior. The trade: no independent Astra check, so an uncertified reviewer can accept a defect it missed.
- `buildctl rebind-policy TASK_ID --note '...'` moves a blocked task onto the installed policy, recorded as `policy_rebound`. Evidence bound to the old policy goes stale, so the next review reruns the checks first. An active task keeps its policy until it stops.
- `buildctl certify-reviewer --show-binding` prints the reviewer model, prompt fingerprint and policy hash that evidence must bind to.
- `buildctl certify-reviewer --evidence FILE` validates a frozen evaluation report. The report must satisfy all of the following:
  - thresholds were declared before evaluation,
  - the held-out set was frozen before evaluation and shares no cases with the development set,
  - the VOC development cases are not counted as held-out,
  - it includes both defective and supported candidates,
  - per-case results match their hash,
  - the one-sided Clopper-Pearson upper bound on false acceptance is within the declared maximum.

  A template dataset lives at `config/calibration/dataset_template.json`. No calibration has been run.
- A certification covers only the `routine` task class. High-risk tasks always go to Astra.
- With a certification active and `routine_auto_accept=true`, a deterministic `audit.rate_percent` sample, selected by task ID and salt, still gets a pre-acceptance Astra audit.
- `buildctl resolve-disagreement ID --resolution confirmed_false_accept --material --note ...` or `buildctl report-defect TASK_ID --material --note ...` suspends the certification involved.

## 6. Security limits (v1)

- The threat model is accidental or instruction-induced weakening of contracts. It is not hostile code running as the same OS user.
- A Git worktree is not a security boundary. Contract, oracle and policy hash checks detect edits and block the task. They do not prevent a hostile same-user process from rewriting controller state; use separate OS users or containers for that.
- Reviewer isolation:
  - Codex reviewers run with `-s read-only` (routine) or `-s workspace-write` limited to their output directory (Astra), with approvals disabled.
  - Review snapshots are read-only exports, hashed before and after each review.
- The Claude builder runs in the task worktree (`state_root/worktrees/<task_id>`) with `--permission-mode acceptEdits`, `--permission-prompts none` and an explicit `allowedTools` list. `bypassPermissions` is rejected.
- `allowedTools` adds to your Claude Code settings; it does not replace them. In the 2026-09-14 live run (Claude Code 2.1.270), the builder ran `find`, `ls`, `cat` and `rm -rf __pycache__`, which the configured list does not cover, and Claude reported zero permission denials. Your user-level permissions, hooks and global CLAUDE.md therefore also apply to the builder. For a narrower builder, add Claude flags through `claude.extra_args` (for example `--setting-sources` or `--disallowedTools`) after testing them in your installation.
- The builder can read controller-owned artifacts under the state root. In that same run it found and executed the frozen acceptance oracle as a development check. Frozen contract files and directories are read-only, so running them cannot add bytecode caches or other files. Hash verification before each stage still blocks the task if anything changes.
- If `CODEX_API_KEY` or `ANTHROPIC_API_KEY` is set while `forbid_api_key_env=true`, adapters refuse to launch instead of silently switching billing path.
- `network_policy` in verification specs is recorded, not enforced.

## 7. Offline test suite and fault-injection check

```bash
.venv/bin/python -m pytest -q
.venv/bin/python scripts/mutation_check.py --output /tmp/mutation_results.json
```

The offline suite uses scripted fake agents: real subprocesses, real Git, real pytest verification. Silent skips fail the suite. `tests/test_traceability.py` fails if any ACCEPTANCE.md ID lacks a test. Green offline tests do not certify any reviewer's semantic judgment.
