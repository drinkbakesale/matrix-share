# Engineering brief: session-driver mode and fresh Codex calls (2026-09-18)

Status: **Implemented** on branch `session-driver` (2026-09-18) with the §8 defaults the user approved ("ok great,
so build it"): capped carry-overs, the clock paused while the chat builds, Astra planning via `buildctl submit`.
Operator docs: `docs/OPERATIONS.md` §2c. Tests: `tests/e2e/test_session_builds.py` (S01–S09 in ACCEPTANCE.md §5c) and a
suite-wide check in `tests/conftest.py` that no Codex-role call in any scenario resumes a session. Chat skill:
`~/.claude/skills/build-driver`. Deviations from the text below: the resume guard is keyed on role (only the Claude
builder may resume), which is the same rule in live mode and testable in fake mode; a WAITING_DEPENDENCY with an open
dependency circuit is treated as a stop too, not only spent capacity; time parked for an operator is also not charged.

## 1. Why

In background mode the user sees nothing. A launchd worker runs the builder as a headless `claude -p`
(`adapters/claude.py:30`). `import-plan --handoff` kills the planning Codex session (`handoff.py:107`) and
`scripts/codex-handoff.zsh:36` starts an empty `codex` that nothing ever talks to. Questions go by
`codex queue --thread` to the chat the handoff just closed (`notify.py:84`). A build that runs out of recovery
calls parks silently (`coordinator.py:133` → `park(probe=False)`, wake_ts NULL; not in `REPORT_STATES`,
`controller.py:22`). Live example: `t-20260917-123e456a` (angles-to-ads), parked since 2026-09-17 18:51 UTC.

User decisions (2026-09-18):
1. An interactive Claude Code chat drives the build and Claude builds in that chat, where the user can see it.
2. Astra and Luna stay the planner and reviewers. Code, not Claude, decides accept, repair or stop.
3. **Every Codex call is a new `codex exec` session with no context from earlier Codex calls**, so Codex cost does
   not grow across a build.

## 2. Restated request (testable)

- **Trigger:** in a Claude Code chat the user says "in <project>, build X".
- **Visible result, all in that chat:** Astra's plan summary; Claude's edits as they happen; each check result
  and each review finding; any question that stops the build. No Codex window is opened, killed or queued into.
- **System result:** the controller runs planning, verification, review, escalation and recovery direction, each
  model call a fresh `codex exec`. Acceptance is computed in controller code from frozen checks and review output.
- **Rebuilds:** Claude rebuilds in the chat. Every re-review of a rebuild is a new, fresh Codex call. Codex never
  builds.
- **Out of scope:** removing background mode (it stays for parallel and overnight builds); changing models; the
  Luna/Astra invalid-output loop that burned the angles-to-ads budget (separate item, §7); `buildctl land`.

## 3. Active execution path (confirmed from code and the live DB)

| Step | Where | Notes |
|---|---|---|
| Submit | `cli.py:79 submit` → `intake.py` → `QUEUED` | `write_origin` records `$CODEX_THREAD_ID` (unset in a Claude chat) |
| Worker pick-up | `worker.py:77-81` | any task in `ACTIVE_STATES`, or `WAITING_DEPENDENCY` with `wake_ts<=now` |
| Dispatch | `controller.py:276 advance` → `stages/__init__.py HANDLERS[state]` | |
| Plan | `stages/planning.py` architect call via `run_agent` | 10 of 10 live architect calls were fresh |
| Build | `stages/building.py:handle_building` | runs `claude -p`, then `validate_builder_report` → `snapshot_candidate` → `record_candidate` → `VERIFYING`. **This is the seam.** |
| Verify / review | `verifying.py`, `reviewing.py` | → `ACCEPTED` / `BUILDING` (repair) / `RECOVERING` / `WAITING_DEPENDENCY` / `NEEDS_USER` / `BLOCKED` |
| Codex resume | `reviewing.py:76 _resume_session` → `adapters/codex.py:40` (`exec resume`) | the only Codex resume path; off only because the policy has `fresh_reviewer_sessions: true` |
| Capacity park | `coordinator.py:133` → `park(probe=False)` | no notify, and `waiting.py`/`follow.py` don't treat it as a stop |

Live Codex call record (`calls` table, all tasks to date):

| role | resumed | calls | avg input tokens | of which cached |
|---|---|---|---|---|
| routine_reviewer (Luna) | no | 33 | 866k | 766k |
| astra_reviewer | no | 66 | 298k | 238k |
| astra_reviewer | **yes** | 10 | 444k | 420k |
| architect | no | 10 | 710k | 629k |
| recovery_director | no | 7 | 128k | 91k |

Resumed Astra calls cost about 50% more than fresh ones. The last resumed Codex call was 2026-09-15 15:41 UTC.
Most of each call's cost is the agent's own tool loop inside one `exec` (Luna reads many files), not carried-over
history (§7).

## 4. Design

### 4.1 Builder mode
- New task column `builder` = `worker` (default) | `session`, added as an additive migration (schema 4).
- Set by `buildctl submit --builder session` and `buildctl import-plan --builder session`.
- `submit --builder session` refuses unless every live worker reports the current release. An old-code worker
  would otherwise pick up a session task in `BUILDING` and run `claude -p` itself.

### 4.2 Workers skip session builds
- The `worker.py` selection query excludes `state='BUILDING' AND builder='session'`.
- `CONTRACT_READY` still runs in the worker (it creates the worktree) and moves to `BUILDING`.
- `recovery.py reconcile` must not treat a session `BUILDING` with no running call as a crashed builder call.
- The `health.py` stall rule reports a session `BUILDING` as "waiting on your Claude session", not as a stall.

### 4.3 `buildctl build-packet TASK` (read-only)
- Prints what the chat must build: request, architecture, frozen contract (and its hash), open findings with IDs,
  worktree path, mode (initial / repair / contract_revision), any rejected-report errors, and the builder report
  schema.
- Factor this out of `handle_building.prepare` so both modes build from identical content.

### 4.4 `buildctl check TASK --report FILE`
- Requires state `BUILDING`, `builder='session'`, and no lease held.
- Runs the post-call half of `handle_building`, factored into a shared function that takes no call id:
  `validate_builder_report` → `snapshot_candidate` → `record_candidate` → transition to `VERIFYING`.
- An invalid report exits non-zero and prints the validation errors. State, candidates and findings are unchanged.
  This spends no model call, so there is no format-retry charge.
- It then blocks, reusing `waiting.py`, until the task reaches a stop, and prints the milestone summary. Exit codes:

| code | meaning | output |
|---|---|---|
| 0 | accepted | candidate, branch, report path |
| 10 | repair | back in `BUILDING`: finding IDs and corrective actions |
| 20 | needs the user | `NEEDS_USER`, `BLOCKED`, or capacity park (§4.6): question, options, exact command |
| 30 | timeout | still running; rerun `buildctl check TASK --wait-only` |
| 1 | error or cancelled | |

- `--wait-only` waits without submitting a report (also used after `submit`, while Astra plans).

### 4.5 Every Codex call is fresh (code invariant, not a policy flag)
- `calls.run_agent` raises `IntegrityError` when `provider == "codex"` and `resume_session` is set. This covers
  every role and purpose: architect, routine and Astra review, re-review after a rebuild, escalation,
  recovery_director, recovery_operator, invalid-output retry, oracle approval, audit.
- Delete the Codex branch of `_resume_session` and the `exec resume` argv in `adapters/codex.py`.
- Old policies may still contain `fresh_reviewer_sessions`: it is accepted and ignored (policy.py and
  migration.py:29 comment updated).
- A Codex prompt contains only its bounded packet: the request, architecture excerpt, contract, evidence packet
  and verification results for the current candidate. It never contains a session id, transcript or event log.
  Allowed carry-overs, each hard-capped (default: allowed, see §8.1):
  - open findings (ids and bodies);
  - the role's own rejected output plus the validation errors, for a format correction (≤ 20k chars);
  - Luna's result, for Astra (≤ 20k chars);
  - the user's answers;
  - summaries of at most 3 recovery cycles.
- The Claude builder in background mode keeps resuming its own session (`building.py:73`). That is Claude, not
  Codex, and unchanged.

### 4.6 Capacity park is a user stop (both modes)
- Add a predicate `awaits_user(task)`: `state in USER_STATES`, or `WAITING_DEPENDENCY` with `wake_ts IS NULL`,
  `circuit_open`, and reason `capacity_exhausted`.
- It is used by `notify` (desktop notification once), `waiting.py`/`follow.py`/`check` (status `needs_user`,
  `next: buildctl resume TASK --grant-calls N`), `inbox.py` (listed under needs-you) and the `health.py` message
  (prints the grant command, not the bare `buildctl resume`).
- Grant numbers always come from the user.

### 4.7 Budget and clock
- A session build makes no controller model call, so it consumes no call budget.
- Repairs still count toward `repair_limit` through `after_failure` / `repair_requested`.
- The wall clock pauses while a session task sits in `BUILDING` (default, see §8.2), the same way it pauses in
  `BLOCKED`.

### 4.8 Claude Code skill `~/.claude/skills/build-driver/SKILL.md`
1. Resolve the repo.
2. `buildctl submit --builder session`, then `buildctl check T --wait-only` in the background.
3. `buildctl build-packet T`.
4. Edit only inside the worktree.
5. Write the builder report, then run `buildctl check T --report` in the background.
6. Loop on exit 10.
7. On exit 20, put the question to the user in plain words and send their answer (`buildctl answer` /
   `resume --grant-*`) exactly as given.

Rules: never edit the contract or oracle; never answer a requirement question itself; never choose grant numbers;
never merge.

## 5. Affected layers

| Layer | Files |
|---|---|
| Schema / store | `store.py` (column, `awaits_user`), `migration.py` (schema 4) |
| CLI | `cli.py` (`--builder` on submit/import-plan, `build-packet`, `check`) |
| Build stage | `stages/building.py` (split into `builder_inputs()` + `accept_builder_report()`) |
| Worker / reconcile | `worker.py` (selection), `recovery.py` (session BUILDING), `health.py` (stall rule, message) |
| Codex calls | `calls.py` (guard), `stages/reviewing.py` (`_resume_session`), `adapters/codex.py`, `policy.py` |
| Stops | `coordinator.py` (`park`), `controller.py` (notify trigger), `notify.py`, `waiting.py`, `follow.py`, `inbox.py` |
| Budget | `budget.py` (clock pause) |
| Skills | new `~/.claude/skills/build-driver/`; Codex skills unchanged |
| Tests | `tests/unit`, `tests/e2e` (270 tests today) |
| Release | commit → `buildctl drain --wait` → `release-install` → bootstrap all 3 workers + watchdog |

## 6. Acceptance criteria

- **AC1:** A `--builder session` task on a fixture repo reaches `BUILDING`, and across ≥ 2 worker poll cycles the
  `calls` table has 0 `role='builder'` rows for it and no worker process spawns `claude`.
- **AC2:** `check --report` with a valid report inserts a candidate row, reaches `VERIFYING`, and exits 0 / 10 / 20
  matching the fake-agent script (accept / repair with finding IDs printed / stop with the question printed).
- **AC3:** An invalid report exits non-zero with the validation errors. Task version, candidates and findings are
  unchanged.
- **AC4:** Across a fake-agent task with ≥ 1 repair, ≥ 1 format retry, ≥ 1 Astra escalation and ≥ 1 recovery cycle,
  `SELECT COUNT(*) FROM calls WHERE provider='codex' AND resumed=1` = 0. A unit test that `run_agent(provider=codex,
  resume_session=...)` raises is **proven red→green** (guard reverted → test fails) on a source copy with
  `PYTHONPATH=<copy>/src` (`redgreen.py` is unusable in this repo).
- **AC5:** For each Codex role, the rendered prompt contains no session id, and each carry-over section respects its
  cap (test asserts it).
- **AC6:** In both modes, a task that exhausts `reserve_calls`:
  - (a) fires exactly one desktop notification;
  - (b) makes `wait`, `follow` and `check` end with `needs_user` and `next: buildctl resume T --grant-calls N`;
  - (c) is listed under needs-you in `inbox`;
  - (d) gets a watchdog message containing the grant command.
- **AC7:** Background mode is unchanged: all 270 existing tests pass, and a worker-mode fake-agent task still runs
  end to end.
- **AC8 (live):** One small real task in session mode on a throwaway repo reaches `ACCEPTED`. Claude's edits are
  visible in the chat, and that task's `calls` rows are Codex only, all `resumed=0`.
- **AC9:** Budget wall-clock seconds do not advance while a session task sits in `BUILDING` (under default §8.2).

## 7. Risks and unknowns

- **Old workers:** an old-code worker would build a session task itself. Mitigated by the release gate in §4.1 and
  by draining first.
- **Closed chat:** if the chat closes, a session task stays in `BUILDING` until the user resumes that Claude session
  or runs `check`. `inbox` must say so.
- **Chat context:** Claude's chat context grows over a long build and gets compacted. `build-packet` is re-read
  every round, so the build works from files, not chat memory.
- **Oracle and contract tampering:** the chat Claude has broad file access. Verification must keep using the frozen
  contract dir and hash-check it. Confirm during implementation; do not assume.
- **Per-call cost:** fresh sessions stop Codex cost growing across calls but do not shrink it inside a call. Luna
  averages 866k input tokens (mostly cached) per call from its own file reading. Cutting that (tighter packet,
  turn cap) is a separate item. So is the invalid-output loop: Luna cites non-existent line ranges and Astra omits
  requirement rows (32 `invalid_agent_output_retry` events to date).
- **Strict "no carry-over":** under §8.1 = strict, every format retry redoes a whole review from scratch.

## 8. Confirmations requested (defaults are safe to build on)

1. **Carry-overs:** allow the capped carry-overs in §4.5 (default), or nothing at all from earlier calls?
2. **Clock while Claude builds in the chat:** pause (default) or count against the build's time budget?
3. **Planning:** Astra plans inside the controller via `buildctl submit` (default: validated and sealed, fresh
   call), rather than Claude calling `codex exec` directly and then `import-plan`.
