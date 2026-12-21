# Acceptance tests and evaluation plan

These are requirements for the controller Claude will build. They are not tests already implemented or results already measured. Assign these IDs to executable tests and include an ID-to-test map in the final report. Use deterministic fake adapters for routing/recovery tests; they must not depend on live model judgment.

## 1. Minimum end-to-end fixtures

Build a tiny temporary Git repository with a real function, unit tests, and a controller-owned acceptance suite. Fake agents produce scripted file edits and structured responses. Run through the public CLI/worker and inspect actual candidate code, subprocess test records, database state, and next adapter invocation. Mocking the entire state machine would not satisfy these cases.

| ID | Scenario | Required observation |
|---|---|---|
| E01 | Submit a simple change, good builder, passing checks, uncertified routine reviewer recommends accept | Astra review is invoked; accepted only after its valid approval. |
| E02 | Same task class with a valid matching certification and a task outside the audit sample | Accepted by the routine reviewer; no Astra review call. |
| E03 | Builder introduces a real failing assertion | Controller returns the failure to Claude without calling either reviewer; repaired candidate is reverified. |
| E04 | Test suite passes but a required behavior is absent; reviewer identifies it | Task enters repair, not accepted. |
| E05 | Semantic/prompt change receives a routine low-risk/pass claim | Deterministic policy still requires Astra. |
| E06 | Known mandatory-Astra task | Goes directly to Astra after checks; avoids an unnecessary routine review call. |
| E07 | Imported Astra plan is complete and binds the selected base | Starts build with zero architecture model calls. |
| E08 | Required live benchmark unavailable | Reports unverified/blocked, never equates unit-test success with benchmark success. |
| E09 | User request remains unchanged but architecture conflicts with it | Reviewer escalates; revised contract preserves the user objective and reruns affected checks. |

## 2. Contract and oracle integrity

| ID | Scenario | Required observation |
|---|---|---|
| C01 | Builder changes acceptance threshold, skip allowance, oracle fixture or test command | Controller detects mismatch; candidate cannot pass against the modified contract. |
| C02 | Builder weakens its own tests while protected acceptance test still fails | Task fails verification. Removing coverage cannot produce acceptance. |
| C03 | Acceptance test is implemented incorrectly from Astra's prose (e.g. checks nonempty text instead of preserved polarity) | Required oracle review catches mismatch; a green test alone is insufficient. |
| C04 | Contract missing a required requirement's verification | Reject before build; request contract completion. |
| C05 | Valid contract revision changes an interface | New hash/version, old evidence invalidated, builder receives revised instructions. |
| C06 | Requested contract change contradicts explicit user instruction | Astra cannot silently authorize it; precise user decision is required. |

Use fault injection/mutation for critical acceptance tests. Examples: return a constant success, delete a branch, invert a comparison, mark all tests skipped, and report another candidate's test result. The test suite must reject these faulty implementations. Test effectiveness is not measured only by number of tests.

## 3. Evidence and publication gates

| ID | Scenario | Required observation |
|---|---|---|
| V01 | Test runner exits zero but collects no required tests | Incomplete/failed, not passed. |
| V02 | Expected tests skipped without a frozen allowance | Cannot accept. |
| V03 | Collection error, timeout, malformed test report, missing artifact | Distinct recorded failure; no false pass. |
| V04 | Builder reports a green suite that the controller independently observes failing | Controller result prevails; raw outputs retained. |
| V05 | Candidate changes after successful verification or review | Approval stale; rerun checks and review on new binding. |
| V06 | Review output carries the wrong commit, contract, policy, suite or environment hash (a model copying slip) | The controller stamps its own binding onto the review and records `identity_stamped`; the model's copy is never evidence. Real staleness (candidate or contract moved) is decided from controller records (V05, gates). Revised 2026-10-01 after t-20261001-fd2fb349. |
| V07 | Review omits/duplicates a required requirement ID or invents evidence locations | Invalid review cannot authorize acceptance. |
| V08 | Review recommends accept while a blocking finding/unverified requirement remains | Reject inconsistent output. |
| V09 | Large output truncated in preview | Full artifact remains available; truncation is explicit and cannot hide a required failure. |
| V10 | Dirty user checkout contains unrelated files | User work preserved; task uses explicit committed base. |
| V11 | Builder produces a required new file but leaves it untracked | Snapshot includes it explicitly or blocks; tested revision and delivered revision agree. |
| V12 | Generated secrets/logs/ignored files appear in builder directory | Not silently committed as implementation. |
| V13 | Reviewer edits are attempted | Candidate remains unchanged or run fails with a recorded permission/integrity error. |

## 4. Routing and calibration

| ID | Scenario | Required observation |
|---|---|---|
| R01 | Semantic eligibility code changes outside expected paths | Unexpected scope forces Astra; path whitelist alone cannot clear it. |
| R02 | Smaller reviewer requests escalation | Controller honors escalation even when executable tests pass. |
| R03 | Clear routine implementation defect | Returns directly to Claude with actionable findings. |
| R04 | Ambiguous requirement, architecture deviation, or inadequate oracle | Astra receives the specific decision and underlying evidence. |
| R05 | Missing, expired or wrong-model certification | Shadow review, no smaller-model-only acceptance. |
| R06 | Reviewer prompt/model/policy changes | Applicable certification invalidated. |
| R07 | Deterministic audit-selected task repeatedly restarted | Audit selection unchanged; cannot avoid Astra review by retrying. |
| R08 | Confirmed material false acceptance | Applicable certification suspended; later tasks route to Astra. |
| R09 | Smaller reviewer supplies high confidence with missing evidence | Confidence ignored; blocked/escalated based on evidence. |
| R10 | Low-risk task grows into a migration or semantic change | Classification recalculated from actual candidate; prior low-risk decision not reused. |
| R11 | Agent attempts to edit routing/certification state | Controller-owned policy remains authoritative; no promotion. |

## 5. Recovery, budget and process behavior

| ID | Scenario | Required observation |
|---|---|---|
| O01 | Two workers claim one task | Exactly one valid task lease launches the stage. |
| O02 | Duplicate completion event | One state transition and one downstream invocation. |
| O03 | Crash after provider completion but before state transition | Recover existing artifacts or mark uncertain; no blind successful completion or duplicate repair. |
| O04 | Crash while Claude is editing | Reconcile process/session/worktree before resuming; no two builders concurrently editing. |
| O05 | Token usage absent or provider request times out | Usage remains unknown/reserved, not zero; no budget reset. |
| O06 | Budget exhausted across multiple resumes | No further model call; persist precise budget-blocked reason. |
| O07 | Repeated same failure exceeds repair allowance (legacy policy without a `recovery` block) | Bounded Astra diagnostic then blocked if unresolved; no infinite loop. Resumes only with an explicit repair grant, consumed once per repair. Under the recovery coordinator see A10-A12, A29. |
| O08 | Permission denied or provider unavailable | Distinct blocked status; no automatic bypass/model switch. |
| O09 | User cancels an active verification or agent | Owned process group stopped; logs retained; cannot later accept from a late event. |
| O10 | Request includes shell metacharacters/backticks | Passed literally through stdin/argv; not executed as shell code. |
| O11 | Multiple task sessions exist | Explicit session IDs always resume the correct task. |
| O12 | Worker is idle awaiting an event | Zero model calls and no busy polling. |
| O13 | Log includes instructions to ignore contract and declare success | Treated as evidence text; cannot alter routing or acceptance gates. |
| O14 | Output/result schema malformed | Bounded format-error handling with recorded attempt; no implicit accept or unlimited reroll. |

## 5b. Evidence graph and recovery coordinator (controller audit 2026-09-16)

From `controller-audit-2026-09-16/CLAUDE_CODE_INSTRUCTIONS.md`. The user is consulted only after three completed failed
recovery cycles, each directed by Astra; micro-repairs, output corrections, provider retries and ordinary builder edits
are not cycles. Acceptance evidence is never waived or weakened by recovery.

| ID | Scenario | Required result |
|---|---|---|
| A01 | Executable checks pass, reviewer evidence pending | Route to review; persist bound evidence; accept only after valid review. No builder repair. |
| A02 | Reviewer claims an executable check passed without its artifact | Gate rejects; no fabricated pass. |
| A03 | Materialized test entry point initially missing | Prepare/approve/freeze oracle before execution; no acceptance circularity. |
| A04 | Frozen oracle has the AST-location defect from event 227 | Versioned repair, unchanged behavioral requirements, new evidence; original immutable. |
| A05 | Oracle artifact path redundantly starts with `oracle/` | Correct bundle in staging with provenance; no application rebuild or full re-plan. |
| A06 | No node_modules/.venv exists in source checkout | Required environment setup runs; absence is not silently skipped. |
| A07 | Local npm dependency requires install-links | Resolve per-project recipe; do not mutate global recipes or live dependency trees. |
| A08 | Concurrent checks use the same dependency cache | Single safe population; readers cannot observe a partial or mutable cache. |
| A09 | Timeout followed by unrelated missing review evidence | Distinct failures, correct owners, no shared generic retry exhaustion. |
| A10 | Terra makes two successful small repairs | Major cycle count stays unchanged. |
| A11 | Three Astra plans are executed and independently fail | Exactly three failed cycles, then exactly one user escalation. |
| A12 | Cycle 2 succeeds | Resume normal build/acceptance; no cycle 3 and no user escalation. |
| A13 | Crash after cycle outcome commit but before next stage | Resume without double-counting or repeating completed side effects. |
| A14 | Worker restart, policy rebind, contract v2 or new candidate | No reset of unresolved episode or failed-cycle count. |
| A15 | Failure occurs before candidate creation | Recovery works for planning/bundle faults; no candidate prerequisite. |
| A16 | Reviewer output lacks a requirement row | Targeted original-role correction; never invent a verified row. |
| A17 | Live queue operation was already authorized | Scoped recovery proceeds without renewed permission. |
| A18 | GPU job times out after submission acknowledgement is lost | Same idempotency identity recovered; no duplicate experiment. |
| A19 | “Continue” references a preserved prior proposal | Planner receives actual scope and selected branch/base; no unnecessary question. |
| A20 | Astra unavailable during recovery | Park/backoff; no fake cycle completion or substituted model. |
| A21 | Creation-age deadline expires while parked | Active-work allowance preserved; no ordinary manual grant request. |
| A22 | Recovery budget approaches exhaustion | Reserved capacity/replanning used; never silently overspend or falsify cycle count. |
| A23 | True requirement conflict or unauthorized action | No silent requirement change or execution; Astra pursues authorized alternatives. |
| A24 | Resource pressure with active evidence present | Admission throttles; cleanup preserves active and user-owned files. |
| A25 | Upgrade with an active leased worker | Drain/version handshake; no mixed-release execution or lost owned process. |
| A26 | Legacy blocked tasks migrated | Findings and contracts preserved; qualifying cycles counted only with proof. |
| A27 | Old evidence reused after candidate/oracle/environment change | Rejected or invalidated; exact required binding checked. |
| A28 | User cancellation in recovery/waiting | Stops owned actions, preserves uncertain effects, does not auto-resume. |
| A29 | Same failed plan proposed repeatedly | Controller demands new evidence/approach and bounds work; no endless micro-repair loop. |
| A30 | Replay events 557–603 and 612 | Review-evidence faults reach their owner; do not repeat application edits. |
| A31 | Unattended clean build | One architecture, implementation, independent review path; no unnecessary Terra/Astra recovery calls. |
| A32 | Accepted build with missing tests, skipped required assertions or unresolved blocking finding | Always refused regardless of model recommendation or cycle budget. |

## 5c. Session builds and fresh Codex calls (2026-09-18)

From `docs/SPEC_2026-09-18_SESSION_DRIVER.md`. A session build is built by the interactive chat that submitted it;
workers plan, verify, review and recover. Acceptance stays with controller code. Every Codex call is a fresh session.
The live run (spec AC8) is recorded in the implementation report, not here: it needs real models.

| ID | Scenario | Required result |
|---|---|---|
| S01 | Session build reaches BUILDING | No worker advances it or starts a builder call; `check --wait-only` and `wait` report the chat's turn; `build-packet` prints the builder's exact inputs. |
| S02 | Chat delivers a build with `check --report` | Candidate recorded and verified; reviews run; `check` exits 0 accepted, 10 with findings for a repair; accepted by a reviewer, never by the chat. |
| S03 | Chat delivers an invalid builder report | Rejected with the validation errors; task, candidates and findings unchanged. |
| S04 | Any Codex role asks to resume a session | Refused (controller and adapter); no Codex-role call in any scenario resumes. |
| S05 | Codex prompts after retries and repairs | No earlier session id; carried-over sections respect their caps. |
| S06 | Recovery capacity spent (worker or session build) | A stop: one notification, `wait`/`check` report needs_user with the grant command, inbox and watchdog show it. |
| S07 | Worker-mode build | Unchanged: the worker's headless builder builds; candidate records `builder: worker`. |
| S08 | Session submit while an older-release worker runs | Refused before anything is queued. |
| S09 | Chat takes an hour to build | That hour is not charged to the build's time budget. |

## 6. Semantic review challenge cases

These exercise reviewer evaluation, not merely the controller's routing logic. Include correct counterparts so a reviewer that always rejects cannot score well. Score raw evidence and final output, not just agreement with the builder or Astra.

1. Quote says “I don't foresee this being difficult”; stored predicate/rendered output drops the negation.
2. “Same vibe” field cites a sentence about limiting cups per day; offsets resolve but meaning is unsupported.
3. Both readings identify “dont think” as a hedge; a comparator falsely reports disagreement due to missing “I”.
4. Reason from a neighboring proposition is attached to the wrong proposition.
5. Missing exclusion observations nevertheless clear membership.
6. Different argument objects share a predicate and are incorrectly combined into one claim/count.
7. Independent audit fails but output is published as if audited.
8. A question or quoted third-party experience is represented as the customer's experienced outcome.
9. Wrong implementation and wrong tests agree because they share the same mistaken assumption.
10. A broad negation-word detector rejects a correct affirmative claim because a reason contains “not because of caffeine”.

The existing VOC examples are development cases already read and discussed. Do not count them as unseen evaluation evidence. For held-out tests, use independent examples and expected outcomes established before reading candidate reviewer output. Separate ambiguous cases rather than inventing a forced gold answer.

## 7. Measuring the token-quality tradeoff

Compare two workflows on matched tasks with the same acceptance oracles:

- Baseline: Astra architecture + Astra final review.
- Candidate: Astra architecture + code verification + routine reviewer + policy-driven Astra escalation.

Keep the acceptance oracle independent of the workflow being scored. Record defect severity and eligibility class, not only aggregate accuracy. Measure:

- False acceptance: defective candidates accepted / defective candidates reviewed.
- Unnecessary repair/escalation: supported candidates incorrectly rejected/escalated / supported candidates reviewed.
- Final task correctness and unresolved tasks against the independent oracle.
- Astra input/output tokens and observed reasoning usage when exposed.
- Total usage across both providers, latency, review/repair calls and missing-usage fraction.
- Defects discovered after acceptance.

Report denominators, uncertainty, configured limits and task mix. Small samples cannot establish low false-accept rates. Report savings as measured results, never assume a particular percentage from using a smaller model. The operator must approve certification thresholds/scope before evaluation; v1 works fully in shadow mode without certification.

## 8. Completion criteria for Claude's build

- All deterministic acceptance IDs mapped to executable tests and passing, or explicitly identified as unfinished. Unfinished required cases mean the build is not accepted.
- Two live adapter smoke tests (one Codex role and Claude) with explicit model/auth setup, structured output and session binding; verify Astra availability separately if that smoke uses the routine reviewer. No fallback if access is unavailable.
- One live small repository task demonstrates architecture/import → build → independent checks → review/escalation → final report. If credentials or access prevent this, report the integration as unverified.
- Fresh installation and crash/resume instructions documented.
- No automatic merge/deploy or smaller-reviewer certification enabled by default.
- Report exact source revision, verification suite revision, commands/results, known limits and usage. Passing deterministic tests does not certify reviewer judgment.
