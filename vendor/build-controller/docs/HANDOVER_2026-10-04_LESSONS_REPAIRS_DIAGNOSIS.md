# Handover 2026-10-04 — lessons registry, repair convergence, diagnosis protocol, lesson drafts

Read this first. It covers four related changes to how work gets built and verified, what is live, what is not,
and the exact procedure to land the remaining two **without** the conflicts found on 2026-10-03.

## 1. Why any of this exists

Two recurring failures, measured from the controller's own records and the in-chat harness:

1. **The same mistake is fixed and then made again.** Lessons were written (FAILURES.md, `.claude/agent-notes/`) but
   nothing on the planning or editing path read them.
2. **Repairs loop instead of converging.** 22 tasks, 59 repair requests (2026-09-28). Reviews produced new findings
   every round (`t-20260917-123e456a`: 26 reviews, findings F1→F12, each fixed then replaced), semantic documents
   never finished (`t-20260928-5a583197`), and one failure fingerprint went to the builder 6× (`t-20260915-0e8a8ea2`).

A third came from another chat: **Claude guesses one cause and patches it** instead of listing causes and running
the test that tells them apart (→ the diagnosis protocol).

## 2. State on 2026-10-04

| Piece | Where | Status |
|---|---|---|
| Lessons registry + hooks | `~/.claude/hooks/lessons.py`, `settings.json` (PreToolUse Edit/Write, Stop), `promote.py` | **LIVE** |
| Skills/agents read lessons at planning | verified-change-request, safe-new-feature, stabilization-loop, reviewer, debugger agents; build-router (Codex) | **LIVE** (instructions; hooks are the enforced backstop) |
| 77 lessons in 9 repos | `<repo>/.claude/lessons.jsonl` (angles-to-ads 31, creative-judge 13, polymarket-wallet-engine 11, landing-page-lab 6, voc-miner 5, pod-dispatch 3, phone-tutor 3, OutboundScale 2, agent-build-controller 3) | **LIVE but UNCOMMITTED in every repo** |
| Controller: lessons reach Astra's planning | commit `3181d05` | **LIVE** (since rel-f8e0902520ec3805, 2026-09-28) |
| Controller: repair convergence | commits `b477cb2`, `84a5e13` | **LIVE** (same release) |
| Draft review commands | `lessons.py drafts / draft-accept / draft-repeat / draft-reject`, drafts shown in `match`, SessionStart nudge in `harness.py` | **LIVE, inert** (no drafts are written until lesson-drafts lands) |
| **Diagnosis protocol** (controller) | branch `buildctl/t-20260929-cf5199a2` @ `bc7b341` — accepted by Astra 2026-09-29, 41 files / +4,081 lines | **NOT MERGED, NOT LIVE** |
| **Lesson drafts** (controller) | branch `lesson-drafts` @ `fefaad0` (on `84a5e13`) | **NOT MERGED, NOT LIVE** |
| Diagnosis in the in-chat harness | — | **NOT BUILT** (the diagnosis build explicitly excluded the hook) |

Live controller release when written: `rel-6692faa236d8ea15` (main `c22ad83`); `main` has since moved to `47ee733`.
**Re-check `git log main` and `buildctl workers` before starting — base everything on current `main`.**

### What each piece does (short)

- **Lessons registry.** Each lesson = file globs (+ optional function `symbols`), a one-line `rule`, the real incident
  (`example`), `trigger`, `origin`, optional `check` (shell command: exit 0 = mistake absent). Shown on edit (once per
  session), checked on Stop (blocks once if a check fails), listed at planning (`lessons.py match --paths ... --log`).
  `promote.py --failure` refuses a card without `--paths` (new lesson), `--repeat-of`, or `--no-lesson "reason"`.
- **Repair convergence (live).** Review findings carry `requirement_ids` + `origin`; blocking findings must name the
  required requirement they break; follow-ups never reach the builder; a reviewer cannot re-open a requirement it
  verified unless a cited file changed (`requirement_verdicts`); controller-assigned finding ids (`L/A<round>-n`);
  the same failure goes to the builder at most twice, then to Astra-directed recovery; a Luna-accept / Astra-repair
  split on judgment calls stops for the user (`buildctl answer`: accept / repair / amend — accept still runs the
  acceptance gate minus the disputed judgment). Spec: `docs/SPEC_REPAIR_CONVERGENCE_2026-09-28.md`.
- **Diagnosis protocol (not live).** A structured record before any repair: level 0 (obvious, cited evidence) /
  1 (3–7 hypotheses with supporting and falsifying predictions, a discriminating test, its result) / 2 (stubborn: a
  ledger across rounds so a falsified cause cannot be re-proposed). The controller re-runs the discriminating test
  itself. Astra/Terra recovery diagnoses become this record. CLI for the harness: `buildctl diagnosis validate FILE`
  (structure only) and a receipt-aware evaluate (patch_allowed + reason codes). `buildctl diagnosis export-lesson`
  turns a confirmed, verified diagnosis into a lessons.jsonl-shaped record — **manual, never writes a registry**.
  It plugs into the convergence same-failure stop: a repeated failure escalates to level 2.
- **Lesson drafts (not live).** In the transaction that observes a fix — a finding resolved on a later candidate than
  it was last open on, or a recovery cycle that succeeded (repository-owned kinds only) — a draft is captured
  (`lesson_drafts` table) and, right after the transition commits, appended to `<repo>/.claude/lesson-drafts.jsonl`
  with the files the repair changed, the builder's account of the fix and what caught it. Automatic, per repair, not
  at task end. Exports never raise into the state machine; a worker sweeps unexported drafts at start. Review with
  `lessons.py drafts`.

The manual diagnosis export and the automatic drafts **complement** each other: drafts catch every repair; a confirmed
diagnosis is the high-quality lesson for the ones that were diagnosed. Step 2 connects them.

## 3. The conflicts, and how to avoid each (found by trial merges 2026-10-03)

Trial: current `main` + `bc7b341` → 1 conflict, **395/395 passed**. Plus `fefaad0` → 1 conflict, **405/406**.

| # | Conflict | Cause | Resolution |
|---|---|---|---|
| C1 | `src/buildctl/recovery_plan.py` `check()` signature | `main` (`135a146`) added a `stamp(plan, …)` identity line; the diagnosis build added a `cancel_event: Any = None` parameter | Keep both: the new signature with `cancel_event`, followed by the `stamp(...)` line. |
| C2 | `src/buildctl/store.py` migration slot | both branches claim migration **6** | Diagnosis = **6** (lands first). Lesson drafts = **7**: change its comment to `# 7:`. ⚠️ When concatenating the two blocks, keep the diagnosis block's closing `""",` before `# 7:` — losing it makes `store.py` a SyntaxError (this happened in the trial). Verify: `python -c "from buildctl.store import MIGRATIONS; print(len(MIGRATIONS))"` → 7. |
| C3 | **Real break**: `diagnosis_cli.py` (~line 85, `dirty = _git(repo_path, "status", "--porcelain")` → `ev.deny("dirty_baseline", …)`) | Any uncommitted file counts as an edit. `.claude/lessons.jsonl` is uncommitted in all 9 repos, so every standalone diagnosis evaluation there would be denied; `.claude/lesson-drafts.jsonl` likewise. Failing test: `tests/e2e/test_diagnosis_protocol.py::test_evidence_binding_and_level0` ("standalone valid") | Exempt exactly those two paths, sharing one constant with `intake.py` (which already exempts both). See Step 1.3. `diagnosis_gate._dirty` (controller task worktrees) does not see these files today; apply the same exemption there anyway for consistency. |
| C4 | Avoidable, not a code conflict | Uncommitted lessons files also trip every other "is the repo clean?" check | Commit `.claude/lessons.jsonl` in each of the 9 repos (ask the user; brand-store-style repos auto-commit). Keep the code exemption regardless — `lesson-drafts.jsonl` is appended by the controller at any time. |

## 4. Procedure

Rules that apply throughout: the live install runs **directly from** `~/Projects/agent-build-controller/src`
(editable venv) — never edit that tree while workers run; work in a git worktree and fast-forward `main` only
after a drain. Run tests with `PYTHONPATH=$PWD/src ~/Projects/agent-build-controller/.venv/bin/python -m pytest tests -q -p no:cacheprovider`
(the venv's editable install points at the live tree; `PYTHONPATH` makes the worktree win). Full suite ≈ 10–17 min.
Check the result line explicitly — a `grep … && git commit` chain commits even when tests fail.

### Step 0 — preflight
1. `sqlite3 "file:$HOME/.local/state/agent-build-controller/controller.sqlite?mode=ro" "select task_id,state,builder,repo_path,updated_at from tasks where state not in ('ACCEPTED','CANCELLED')"`.
   A recent **session** build of this repo means another chat is building on `main` — stop and ask (that is how the
   2026-09-29 overlap was caught).
2. `git -C ~/Projects/agent-build-controller status --short` — only `?? .claude/`, `?? backups/` expected.
3. Decide with the user whether the 5 stale tasks (`784afe68`, `5656432f`, `123e456a`, `dddd9356`, `0e8a8ea2`, idle
   since 09-16..09-21) are cancelled first. A release does not need them cancelled.

### Step 1 — land the diagnosis build (with C1, C3 fixed)
1. `git -C ~/Projects/agent-build-controller worktree add -b land-diagnosis <scratch>/land-diag main`
2. `git merge --no-edit bc7b341`; resolve **C1** as in §3.
3. Fix **C3**. Create one shared constant (e.g. in `src/buildctl/lessons.py`):
   `RUNNING_RECORDS = {".claude/lessons.jsonl", ".claude/lesson-drafts.jsonl"}` — and use it in `intake.py`
   (replace the local set), in `diagnosis_cli.py` (filter the `--porcelain` lines: a line is ignored only when its
   status is `??` **or** ` M` / `M ` **and** its path is in `RUNNING_RECORDS`), and in `diagnosis_gate._dirty`.
   (If lesson-drafts is not merged yet, define `.claude/lesson-drafts.jsonl` in the constant anyway.)
   Add a test: a repo with an untracked `.claude/lessons.jsonl` and `.claude/lesson-drafts.jsonl` evaluates as
   clean; one with any other untracked file is still `dirty_baseline`. Prove it red/green (revert the filter → fails).
4. Full suite (expect ≈ 395 + your new test, all passing). Run lesson L-001's and L-003's guidance against the diff
   (`python3 ~/.claude/hooks/lessons.py match --paths <changed files>`).
5. **Fresh review** of the merged diff — nobody outside the build's own chat has reviewed these 4,081 lines, only Astra.
   Use the `reviewer` agent; ask it specifically about replay safety (L-003), the receipt/evidence binding, and the
   interaction with the convergence same-failure stop.
6. Commit on `land-diagnosis`. Do not release yet if Step 2 follows immediately (one release is less disruption).

### Step 2 — lesson drafts on top (with C2 fixed) and connected to diagnosis
1. In the same worktree: `git merge --no-edit fefaad0`; resolve **C2** (`# 7:`, keep `""",`), verify 7 migrations.
2. Connect them (small, in `lesson_drafts.capture_resolution` / `_export`): when a diagnosis record exists for the
   resolved finding (same task + subject/finding id) and it is confirmed, add to the draft `diagnosis_id`, the
   confirmed hypothesis statement, and the falsified `cause_key`s — this is the "root cause" a reviewer of the draft
   needs. Do **not** auto-append to `lessons.jsonl`; drafts stay proposals. Point the docs of
   `buildctl diagnosis export-lesson` at `lessons.py draft-accept` as the normal path.
3. Tests: existing `tests/e2e/test_lesson_drafts.py` (11) must pass; add one e2e where a diagnosed repair produces a
   draft carrying the diagnosis. Mutation-check the new lookup (turn it off → the test fails).
4. Full suite (expect ≈ 406 + new, all passing). Fresh review of the Step 2 diff. Commit.

### Step 3 — release
1. Back up: `B=backups/pre-diagnosis-$(date +%Y%m%d); mkdir -p $B; sqlite3 ~/.local/state/agent-build-controller/controller.sqlite ".backup $B/controller.sqlite"; git rev-parse HEAD > $B/live-commit.txt`; verify with `pragma integrity_check` and row counts.
2. Optional read-only rehearsal: `.venv/bin/python scripts/release.py plan --out <scratch>/plan --baseline <current main>`
   from the worktree. ⚠️ This script is hard-wired for the 2026-09-16 recovery release: **never install its
   `policy-new.json`** (it re-applies that transform and drops recovery authorizations), and the gate "baseline refuses
   the new config" only applies when config keys change — no config change is needed here.
3. `~/.local/bin/buildctl drain --note "upgrade: diagnosis + lesson drafts (<commit>)" --wait 900`; confirm
   `buildctl workers` shows no live workers.
4. `git -C ~/Projects/agent-build-controller merge --ff-only land-diagnosis` (remove any untracked copy of a doc the
   branch adds first).
5. `buildctl release-install --note "<commit>: diagnosis bc7b341 + C1/C3 fixes + lesson drafts fefaad0 (migration 7). Backup <B>. Rollback: drain; git checkout <previous main> -- src/; buildctl release-install; restart workers (migrations additive)"`.
6. `for k in 1 2 3; do launchctl kickstart -k gui/$(id -u)/com.local.agent-build-controller.worker.$k; done` (KeepAlive
   workers that respawned during the drain refuse to start — expected in `worker.N.log`).
7. Verify: `buildctl workers` (3 on the new release, drain None), `pragma user_version` = 7, tables
   `diagnosis_subjects` and `lesson_drafts` exist, task count unchanged, `buildctl inbox` renders.
8. Update memory (`project_repair_convergence_2026-09-28.md`, MEMORY.md line) and remove the scratch worktrees.

### Step 3b — the build-router skill
If the diagnosis build changed `release/skills/build-router/SKILL.md`, diff it against `~/.codex/skills/build-router/SKILL.md`
(which already has the "Known lessons" step) and merge by hand — the release copy overwrites the live one.

### Step 4 — wire the diagnosis protocol into how chat work is done (harness; not part of the controller release)
Nothing in `~/.claude` uses the diagnosis protocol yet. Proposed, smallest first; get the user's go-ahead:
1. **stabilization-loop Step 3 and the `debugger` agent**: produce a diagnosis record (level per the rules above),
   validate it with `buildctl diagnosis validate`, and run the receipt-aware evaluate before any repair edit.
   A falsified hypothesis is recorded, never re-proposed.
2. **PreToolUse hook in shadow mode** on Edit/Write during fix work: call the evaluate command, log
   `patch_allowed` + reason codes to `~/.claude/state/gates/log.jsonl` via `gatelog.py`, **do not block**. Arm only
   after the fires are reviewed (`gatelog.py --review`) — the existing test-integrity gate has 290+ unreviewed fires,
   so budget for the review or it never leaves shadow.
3. **Recording**: on a confirmed diagnosis, `buildctl diagnosis export-lesson` → `promote.py --failure ... --paths`
   (or `lessons.py draft-accept` once drafts exist for it).

### Step 5 — after release
- Measure AC-11 of the convergence spec on the next 10 controller tasks: ≤ 2 builder repairs per failure fingerprint;
  median new blocking findings per review round after round 1 ≤ 1 (from `events` and `reviews`).
- Review drafts as they appear (`python3 ~/.claude/hooks/lessons.py drafts`; the SessionStart hook nudges).
- Watch diagnosis overhead: one extra builder-model call per repair (`builder_diagnosis` role).

## 5. Reference

**Controller commits / branches** (repo `~/Projects/agent-build-controller`)
- `e811c2d` the 09-21 live edits committed as found · `3181d05` lessons → architect · `b477cb2`, `84a5e13` repair
  convergence (+ review fixes) · `bc7b341` diagnosis (branch `buildctl/t-20260929-cf5199a2`) · `fefaad0` lesson
  drafts (branch `lesson-drafts`; `82662de` + review fixes).
- Backups: `backups/pre-convergence-20260928/`, `backups/pre-lesson-drafts-20260929/`.
- Lessons on this repo: L-001 (every human wait classified in `stops.py` with the exact next command), L-003 (anything
  derived from stored state must be identical on replay — persist the first derivation).

**Harness** (`~/.claude`, not a git repo)
- `hooks/lessons.py` (+ `hooks/tests/`, 25 tests), `hooks/promote.py`, `hooks/harness.py`, `settings.json` hooks.
- Skills edited: `skills/{verified-change-request,safe-new-feature,stabilization-loop}/SKILL.md`; agents
  `agents/{reviewer,debugger}.md`; Codex `~/.codex/skills/build-router/SKILL.md` (+ `release/skills` copy in the repo).
- Memory: `project_lessons_registry_2026-09-28.md`, `project_repair_convergence_2026-09-28.md`.

## 6. Open items (not part of the procedure above)
- Commit `.claude/lessons.jsonl` in the 9 repos (C4) — user decision.
- 5 stale controller tasks — cancel? (Step 0.3).
- GPU pod worker reported silent ~75 h on 2026-09-28 — check before pod-dependent builds.
- From the 2026-09-28 harness review, **not started**: hard gates for outbound sends / deploys / `git push` / live-trading
  arm (today memory rules only, sessions run with permissions bypassed); a Stop check refusing "Verified Complete"
  without test runs; clearing the 290+ unreviewed test-integrity gate fires; `route.py` ignoring pasted content and
  task notifications (it misfires on both); trimming MEMORY.md (contains a plaintext Netlify token).
- FAILURES.md reuses ids F-024, F-025, F-057, F-058, F-068, F-069.
- angles-to-ads defects still in code: `scripts/render_ab.ts` hand-copies `PRODUCT_IDENTITY` (lesson L-008);
  `callLocal` sends `json_object` (F-063 fix only on build branch `t-20260915-0e8a8ea2`).
- The convergence ratchet accepts any changed file as grounds to re-open a requirement (kept deliberately; AC-11 will
  show whether it matters).
