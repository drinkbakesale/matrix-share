# Spec: repairs that converge

Status: **Implemented on branch `repair-convergence` (2026-09-28), with the proposed answers to §8.** See §12 for
where the build differs from the text below. Written 2026-09-28 from the live
controller database and source at `7b3d40d` (plus the unreleased `lessons-in-planner` branch, which does not
touch any file below except `prompts.py`, in a different template).

## 1. Problem, from the records

22 tasks, 59 `repair_requested` events. Five tasks took 4–15 repairs. Every loop is bounded (the policy
limits and the recovery coordinator's 3 cycles end it), but nothing makes the repairs **converge**. Three
mechanisms, in order of how much they cost now:

| # | Mechanism | Evidence | Still live? |
|---|---|---|---|
| A | **Review target moves.** Every blocking finding is fixed, and the next build gets new ones. | `t-20260917-123e456a`: 26 reviews over 7 builds, findings F1→F12, each gone in the next build; F9 (concurrency lock) and F10 (symlink containment) look like new requirements. `t-20260922-56e05b9d`: F1→F15 over 4 builds, cancelled. | yes (09-17, 09-22, 09-28) |
| B | **Semantic documents have no finish line.** Requirements judged by rubric ("evidence-bounded", "complete audit"); the same findings are re-raised reworded. | `t-20260928-5a583197`: 19 reviews over 7 drafts; R2-F1 and R6-F1 raised 7×, F3 6×; Luna **accepted** `e27108a`, Astra sent it back. | yes (building now) |
| C | **Same failure re-sent unchanged.** | `t-20260915-0e8a8ea2`: verification fingerprint `b8046050` sent to the builder 6×; `f9e7879c` and `41cdc711` 3× each. | partly — see §2 |
| — | *(cost, not a loop)* 19 of 55 reviews on the three A/B tasks were rejected by validation (line ranges that do not exist, finding ids cited as evidence) and re-run. | `reviews.valid=0` | yes |

Why each happens, in code:

- **A.** `ROUTINE_REVIEWER` (`prompts.py:104`) is told to find defects "against the user's objective", not the
  contract. `REVIEW_RESULT.findings[]` (`schemas.py:91`) has **no requirement link**, so the controller cannot
  tell a contract violation from a new idea. Shadow mode (`routine_auto_accept=false`, no certification) sends
  every Luna pass to Astra, so a build must survive the union of two open-ended reviews.
- **B.** `apply_astra` (`review_outcomes.py:141`) records a Luna/Astra disagreement in `disagreements`
  (2 unresolved rows today) and then acts on Astra alone. Nothing ever reads the table.
- **C.** Every review outcome resets `repairs_since_review` to 0 (`repairs.py:46,106`;
  `review_outcomes.py:88,169`), so an identical verification failure returns whenever a review sits between
  attempts. In the coordinated path (`coordinated_repair`, live since 09-16) **nothing compares a fingerprint
  with the previous one**; the legacy path's `diagnostic_fingerprint` check (`repairs.py:62`) is not used there.

## 2. Out of scope: failure classification (item 4 of the proposal) is already done

The three `INFRA-infrastructure_failure` repairs on `0e8a8ea2` came from the **pre-coordinator stop-gate
ladder** (`stop_gate.py`, action `sent_to_builder`), last fired 2026-09-16 12:28. Since the recovery release,
`Controller.block` routes through `classify_block` (`failures.py`): manual-evidence gaps → `oracle_harness`,
owner **director** (contract amendment); infrastructure → owner **operator**; only `product_defect` reaches the
builder. `verifying.py:227-255` blocks on `infra` and `unavailable` rather than repairing. The only work kept
from item 4 is the regression test in §6 (AC-9).

## 3. Change 1 — findings are bound to the contract

**Schema** (`schemas.py`, `REVIEW_RESULT.findings[]`): add
- `requirement_ids`: array of contract requirement ids (may be empty);
- `origin`: enum `requirement_violation | regression | contract_gap | follow_up`.

**Validation** (`review.py`, `validate_review` → a new `_binding_errors`):
- a `blocking` finding with origin `requirement_violation` or `regression` must list ≥1 `requirement_ids`, each
  a real required requirement of the frozen contract;
- `contract_gap` (the contract itself is inadequate for the user's objective) may be blocking **only from
  Astra and only with a `contract_amendment`**; from Luna it is invalid as blocking (it becomes an escalation
  reason, see below);
- `follow_up` must be `nonblocking`.

**Routing** (`review_outcomes.py`): a Luna `contract_gap` finding (nonblocking) adds an escalation reason
`contract_gap` so Astra decides whether to amend. Astra's amendment goes through the existing
`handle_amendment` path, which already versions the contract and invalidates affected evidence — scope growth
becomes explicit and recorded instead of arriving as a repair.

**Prompts** (`ROUTINE_REVIEWER`, `ASTRA_REVIEWER`): replace "against the user's objective" with "against the
frozen contract and the user's request"; state the four origins and that improvements outside the contract are
`follow_up`. Follow-ups are written to the task report, never sent to the builder.

## 4. Change 2 — review rounds ratchet

Already present: outstanding blocking findings must be re-reported or resolved (`review.py:71`), and the packet
carries them (`reviewing.py:105`). Missing: any limit on **new** blocking findings.

**Rule** (deterministic, in `_binding_errors`): a new blocking finding (id not in `known_findings`) is invalid
when **all** of its `requirement_ids` were marked `verified` by a valid review of the **same role** at an earlier
candidate **and** none of its `source_locations` files changed between that candidate and this one
(`git diff --name-only`). Message: "requirement R3 was verified at <commit> and <files> have not changed since;
re-open it only as a regression with a changed location". This forbids re-litigating settled requirements
without forbidding real regressions or genuinely missed violations.

**Data**: add `requirement_verdicts` (task_id, requirement_id, role, candidate_commit, status, review_id) —
written in `_record` from `requirement_findings`. New migration, additive (the release notes require additive
migrations).

**Finding-id collisions**: reviewers reuse `F1`, `F2` across roles and rounds, and `upsert_findings` overwrites
by `(task_id, finding_id)`. The controller assigns ids for **new** findings as `<role-initial><round>-<n>`
(e.g. `L3-1`, `A3-2`) before upsert and returns the mapping in the event; reviewers keep citing existing ids.

## 5. Change 3 — a repeated failure never goes to the builder unchanged

**Counters** (`repairs.py`): keep `repairs_since_review` resetting on a review repair (a review brings new
direction), but add `ctx.failure_counts: {fingerprint: n}` incremented on every `after_failure`.

**Rule**, in both `after_failure` and `coordinated_repair`, before any limit check: if
`failure_counts[fingerprint] >= 2` (the builder has already had this exact failure twice):
- coordinated path → `handle(... Failure("product_defect", ..., cause="same failure after 2 repairs"))`, i.e.
  straight to an Astra-directed recovery cycle, skipping the remaining builder allowance;
- legacy path → the existing `repair_limit_diagnostic` transition.

Verification fingerprints are already content-based (`verifying.py:242`). Review fingerprints hash finding ids
(`repairs.py:15`), which change on rewording; with change 2's controller-assigned ids a re-raised finding keeps
its id, so the review fingerprint becomes stable too.

## 6. Change 4 (was 5) — Luna/Astra disagreement on semantic work goes to the user

**Trigger** (`apply_astra`): Astra recommends `repair` **and** the routine review of the same candidate
recommended `accept` **and** every blocking finding in Astra's review has `kind == "semantic"` or cites only
requirements whose `evidence_kind` is `semantic` (or whose verification is `review_evidence`).

**Action**: `ctrl.block(task, "missing_user_decision", ..., decision=("reviewer_disagreement", {...}),
resume_state="ASTRA_REVIEWING")` with both reviews and three options: **accept as is** (records acceptance by
user with both reviews attached), **repair per Astra** (sends Astra's findings to the builder; this round's
disagreement is then settled for those requirement ids), **amend the contract** (opens Astra amendment).
The answer arrives through the existing `buildctl answer TASK --file answer.json` (`{"decision_id", "choice", "text"}`); applying it marks the `disagreements` row resolved through the existing `decisions.resolve_disagreement` (the same function behind `buildctl resolve-disagreement`), with the user's choice as the resolution.

Code-behavior disagreements (any non-semantic blocking finding) keep today's rule: Astra decides.

This is a new stop that needs a person, so lesson **agent-build-controller L-001** applies: it must be classified
in `stops.py` and reported by every surface (`wait`, `follow`, `check`, `inbox`, watchdog, notify) with the exact
next command (`buildctl answer TASK --file <answer.json>` with the decision id and the three choices spelled out).

## 7. Acceptance criteria (each a test in `tests/e2e/test_repair_convergence.py` unless noted)

1. **AC-1** A Luna review with a blocking finding that has no `requirement_ids` is rejected by validation;
   the same finding as `follow_up`/nonblocking is accepted and appears in `buildctl report` under follow-ups,
   and no `repair_requested` event is emitted for it.
2. **AC-2** A blocking `contract_gap` from Luna is invalid; a nonblocking one produces
   `routine_review_escalated` with reason `contract_gap`.
3. **AC-3** Replay of the `123e456a` shape with a scripted reviewer: round 2 raises a new blocking finding on
   R3, which round 1 marked `verified`, with an unchanged file → validation error naming R3 and the commit;
   the same finding citing a file changed since round 1 is accepted as `regression`.
4. **AC-4** Two reviewers both returning `F1` for different defects produce two distinct stored findings
   (`L1-1`, `A1-1`), and a later resolution of one does not resolve the other.
5. **AC-5** A verification failure with the same fingerprint, recurring after a review-requested repair, is
   sent to the builder at most twice in total; the third occurrence produces `recovery_started` (coordinated)
   with cause "same failure after 2 repairs" and **no** third `repair_requested` carrying that fingerprint.
6. **AC-6** Luna `accept` + Astra `repair` with only semantic findings → task `BLOCKED` with
   `missing_user_decision` and decision kind `reviewer_disagreement`; `buildctl answer` with each of the three
   choices produces respectively `task_accepted` (accepted_by `user`), `repair_requested`, and an amendment
   review; the `disagreements` row becomes `resolved`.
7. **AC-7** Same as AC-6 but with one `implementation` finding → no user stop; `repair_requested` as today.
8. **AC-8** The new stop is reported by `wait`, `check`, `inbox` and notify with the exact `buildctl answer`
   command (lesson L-001's check passes: see §9).
9. **AC-9** (kept from item 4) A `required_evidence_unavailable` block and a verification
   `infrastructure_error` never emit `repair_requested` with `source: verification` when recovery is enabled.
10. **AC-10** Whole suite green (342 today, plus the new tests); `prompt_fingerprint` for both reviewer roles
    changes and `buildctl doctor` reports the reviewer certification state as expired/none (there are 0
    certifications today, so nothing is lost).
11. **AC-11** Measured after release, on the next 10 tasks: no task receives more than 2 builder repairs for one
    fingerprint; the median blocking findings introduced per review round after round 1 is ≤ 1. (Read from
    `events` and `reviews`; a regression here is a spec failure, not noise.)

## 8. Decisions needed before building

1. **Follow-ups**: nonblocking only, listed in the report (proposed) — or also turned into a queued follow-up
   task automatically?
2. **Semantic disagreement**: go to the user (proposed) — or let Luna's accept stand when every blocking finding
   is semantic, and ask the user only if Astra marks one "critical"?
3. **Ratchet strictness**: proposed rule rejects re-opening a requirement the **same role** verified. Should it
   also bind across roles (Astra cannot re-open what Luna verified)? Proposed: no — Astra exists to catch what
   Luna missed.
4. **Shadow mode**: every routine pass still goes to Astra until a reviewer is certified. Out of scope here, but
   it doubles review cost on every round; certifying Luna for code tasks would halve it.

## 9. Known lessons for these files

- **agent-build-controller L-001** (F-064): every wait that needs a person must be classified in `stops.py` and
  reported with the exact next command. Change 4 adds such a wait; AC-8 covers it, and the lesson's check
  (`python3 -c "... awaits_user ... park_next ..."`) must still exit 0.

## 10. Files

| Layer | File | Change |
|---|---|---|
| Types / contracts | `src/buildctl/schemas.py` | `findings[].requirement_ids`, `findings[].origin`; decision kind `reviewer_disagreement` |
| Validation | `src/buildctl/review.py` | `_binding_errors` (changes 1, 2) |
| Routing | `src/buildctl/stages/review_outcomes.py` | contract_gap escalation; disagreement stop; follow-ups to report |
| Routing | `src/buildctl/stages/repairs.py` | `failure_counts`; same-fingerprint rule in both paths |
| Review packet | `src/buildctl/stages/reviewing.py` | pass prior `requirement_verdicts` and changed-files-since-verified to validation |
| Prompts | `src/buildctl/prompts.py` | both reviewer templates |
| Persistence | `src/buildctl/store.py` + migration | `requirement_verdicts`; finding-id assignment |
| Decisions / stops | `src/buildctl/decisions.py`, `src/buildctl/stops.py`, surfaces | new decision kind and stop |
| Report | `src/buildctl/report.py` | follow-ups section |
| Tests | `tests/e2e/test_repair_convergence.py`, `tests/helpers.py` (scripted reviews gain the two fields) | AC-1…AC-10 |

## 11. Risks

- **Reviewer schema change** breaks every scripted review in the tests (`helpers.review()`); expect a
  mechanical update across the suite.
- **Over-binding**: a real defect the contract did not anticipate can now only block through Astra's amendment
  path. That is the intent, but it adds an Astra call where a repair used to go straight to the builder.
- **Release**: same drain + `release-install` procedure as `lessons-in-planner`; the live tree currently has
  another session's uncommitted edits in `verifying.py`, `verification.py`, `workspace.py` — this spec does not
  touch those files, but the release still ships whatever is in the tree.
- **In-flight tasks** (`5a583197` BUILDING, `5656432f` BUILDING, `123e456a` WAITING_DEPENDENCY) keep their
  policy hash; reviews validated after release use the new schema — confirm the migration marks them to finish
  under the old validator or re-bind explicitly.

Recommended next step: `safe-new-feature` (or a controller build through `build-driver`), after §8 is answered.

## 12. As built (2026-09-28)

Decisions taken: §8.1 follow-ups are report-only; §8.2 semantic disagreements go to the user; §8.3 the ratchet binds
per role (Astra may re-open what Luna verified); §8.4 shadow mode untouched.

Differences from the text above, found while building:
- **Where the disagreement arises in production.** Live policy is luna-led, so a routine accept is final unless
  something forces Astra; in `5a583197` that was an Astra-assigned `review_evidence` spec. The tests model that path.
- **The stop bypasses recovery** (`ctrl.block(..., hard=True)`): with the coordinator on, a reviewer's question is
  otherwise routed to Astra as director, and Astra is one side of the disagreement.
- **Answering** uses the existing `buildctl answer TASK --file answer.json` (choices `accept`, `repair`, `amend`).
  `accept` is refused while any required executable check has not passed on the candidate (a person may overrule a
  reviewer's judgment, not a test result). `repair` records the requirement ids in `ctx.astra_settled_requirements`,
  so a later Astra judgment on them is not asked again.
- **AC-5 wording:** the rule applies outside recovery cycles. Inside an executing cycle Astra has given new direction
  and the cycle's own attempt bound applies, so an in-cycle repair may carry the same fingerprint.
- **Renumbered reviews:** `result.json` is the call's hashed record (calls.result_hash) and is never rewritten. When
  new findings are renumbered, the review with stored ids is written to `review.json` beside it and `reviews.result_path`
  points there (every reader takes `["parsed"]`).
- **Follow-ups** are also filtered out of the builder packet (`stages/building.py`), which previously received every
  open finding, blocking or not.
- **Prompts:** an `accept` may now carry nonblocking follow-ups (both reviewer templates said findings must be empty).
- **Migration 5** adds `requirement_verdicts`; additive, as the release notes require.
- **AC-8:** the stop is a `BLOCKED/missing_user_decision` with a decision, which `stops.py` and every surface already
  report; `inbox` shows the question, the options and the requirement ids. Lesson L-001's check passes on the branch.
- **AC-11** (median new blocking findings per round ≤ 1, ≤ 2 builder repairs per fingerprint) is measured after release
  from `events` and `reviews`; it cannot be tested before real reviews run.

Tests: `tests/unit/test_finding_binding.py` (10), `tests/e2e/test_repair_convergence.py` (12). Each mechanism was
switched off in turn (same-failure rule, binding + ratchet, renumbering, disagreement stop, follow-up filter,
contract-gap escalation, accept guard); every one made at least one of these tests fail.

### Fresh review (2026-09-28) and what changed

A fresh reviewer found two blocking defects and three should-fix; all but one are fixed, each with a test that
fails when the fix is reverted:
- **Crash replay** (verified by the reviewer by killing the worker between recording a review and its outcome): the
  replay renumbered again and rejected its own review. The first run's mapping and round are now kept in
  `review.json` and re-applied before validation; the round count excludes the review's own row.
- **User accept skipped the acceptance gate.** It now runs `gates.violations` against the routine reviewer's accepting
  review and waives only Astra's disputed findings and the review evidence for exactly the disputed requirements;
  protected paths, stale bindings, executable checks, pending oracle approvals and any other open finding still stop
  it. The disputed findings are marked resolved in the same transaction.
- **User repair under the coordinator** left the answered decision on the task; the answer now clears it.
- **Ratchet key:** only re-reporting a still-open blocking finding is exempt; reusing a resolved id is a re-opening.
- **Unreachable candidate commits** no longer fault the review: that requirement is left unsettled and a
  `ratchet_unavailable` event records why.
- A user's `repair` is recorded as `ambiguous`, not `confirmed_false_accept` (which feeds reviewer certification).

**Known limitation, kept:** the ratchet accepts any changed file in `source_locations`, even one unrelated to the
finding, and a finding naming one unsettled requirement is not ratcheted. A reviewer who finds a genuinely missed
defect in unchanged code on a settled requirement must report it as a `defect` row (which still sends a repair)
rather than a new blocking finding. AC-11 measures whether this is enough.

Full suite after the fixes: 368 passed.

## Revision 2026-10-03 — review protocol (supersedes §4 "review rounds ratchet" and AC-3)

Measured on the builds of 2026-09-26..10-02 (56 of 144 reviews invalid) and diagnosed by Astra; branch
`review-protocol`. Tests: `tests/unit/test_review_protocol_rules.py`, `tests/e2e/test_review_protocol.py`,
`tests/unit/test_finding_binding.py`, `tests/e2e/test_repair_convergence.py` (AC-3).

1. **A correction belongs to one request.** `ctx.correction_of` is shown only to the same role, purpose, candidate and
   binding that produced it (`reviewing.correction_context`), with the rejection reasons read from that review's own
   record; oracle outcomes and recovery plans clear it. Recovery direction (`ctx.recovery_guidance`) is delivered to
   the reviewer and builder while its cycle is executing, and recorded (`recovery_guidance_delivered`).
2. **Citations.** The packet lists controller-counted line counts for changed files and a source reader
   (`python -m buildctl.cite`) that prints numbered lines and the exact reference. A rejected reference says why (the
   file's real length); nothing is clipped to fit.
3. **Controller-owned fields are not asked for.** `task_id`, `binding` and oracle `files_hash` are absent from the
   provider schema and stamped before validation. A focused review (design_question, escalation, diagnostic,
   user_answer, gate_violation) owes rows only for what it assessed unless it accepts. An oracle approval advances
   when every requested oracle is satisfied and nothing is asked of the user, whatever the overall recommendation.
4. **The ratchet is replaced.** Reviewers are shown a REVIEW LEDGER of their role's earlier decisions. A defect found
   late in unchanged code is admissible with evidence and recorded (`late_discovery`). Rejected instead: a new
   blocking finding that repeats one this role itself declared resolved (same requirements, same files, none changed
   since), or reuses its id.
5. **Rejected review output is not a recovery incident.** After its one correction, with the recovery coordinator
   on, the task stops BLOCKED (`invalid_agent_output`, "review protocol error") with the reasons; `buildctl resume`
   asks again. A recovery plan may carry no actions when it sets `requires_user`; the incident packet lists which
   action kinds can run (`available_actions`).
6. **Findings and repairs.** Recovery plans no longer create `RC-*` findings. `review_fingerprint` hashes each
   blocking finding's requirements, kind and files, not its id. A product obstruction's success markers are the
   failing checks and `finding_resolved:<id>` for the findings open when it was raised.
7. **First-pass coverage.** When the routine reviewer asks for the first repair and required review evidence
   assigned to Astra has not been produced, Astra reviews the same candidate first (`first_pass_coverage`), so the
   builder receives one consolidated set.

Not changed: §8.2 (a reviewer split on a judgment call goes to the user). Astra proposed narrowing it; it is the
user's earlier decision and was left as is.
