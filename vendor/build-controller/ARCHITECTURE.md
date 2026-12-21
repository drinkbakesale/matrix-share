# Architecture and implementation contract

## 1. Intended outcome

The user describes a change once. Astra investigates the relevant source and designs the architecture and acceptance contract. The controller hands the contract to Claude Code. Claude builds and repairs ordinary failures. The controller executes independent checks. A cheaper GPT reviews evidence and code. Astra handles semantic/architectural questions and tasks that policy requires it to review. The controller automatically delivers the next prompt to the correct agent and eventually reports an accepted candidate or a precise reason work is blocked.

The system is for ordinary repositories as well as semantic systems such as VOC Miner. It must distinguish software conformance from evidence that a model performs its intended task. A passing test suite is not proof that an extraction model interprets source material correctly.

### Non-goals for version 1

- No GUI, distributed queue, multi-user service, autonomous deployment, or automatic merge.
- No speculative parallel agents. One builder or reviewer at a time per task; initially one active task per worker.
- No agent acting as scheduler, polling loop, or log summarizer when ordinary code can do the job.
- No automatic model substitution, self-awarded reviewer certification, or confidence-score routing.
- No promise of zero human questions when the user's intent genuinely leaves an outcome undecidable.

## 2. Components

```text
CLI / submit tool
       |
       v
Controller state machine ------ SQLite + append-only events
       |                              |
       +-- Git workspace manager      +-- artifacts outside target repository
       +-- Contract validator
       +-- Verification runner
       +-- Routing policy
       +-- Evidence packet builder
       +-- Budget ledger
       +-- Codex adapter: architect / routine reviewer / Astra reviewer
       +-- Claude Code adapter: builder / repair
```

Suggested modules: `cli.py`, `controller.py`, `contracts.py`, `routing.py`, `workspace.py`, `verification.py`, `evidence.py`, `budget.py`, `store.py`, `adapters/base.py`, `adapters/codex.py`, `adapters/claude.py`. Split further where responsibilities warrant it. Avoid implementing a generic agent framework.

Use Python 3.11+, SQLite transactions, a schema validator, and subprocess execution with argument arrays. Choose one CLI library. Pin dependencies and provide an offline fake-provider mode.

## 3. User workflow and commands

Implement these interfaces; exact help text may differ:

```text
buildctl doctor
buildctl submit --repo PATH --request-file FILE [--base REF]
buildctl import-plan --repo PATH --bundle DIRECTORY --base REF
buildctl worker --once
buildctl worker
buildctl status TASK_ID
buildctl report TASK_ID
buildctl resume TASK_ID
buildctl answer TASK_ID --file FILE
buildctl cancel TASK_ID
buildctl certify-reviewer --evidence FILE
```

`submit` queues architecture. `import-plan` allows Astra in an existing Codex session to create the bundle and enqueue it without paying for a second architecture pass. Validate it against the same schema and bind it to the repository/base commit. Record provenance as an imported plan; do not claim the controller authenticated its author.

The worker may be launched as a persistent local service. It waits without model calls, survives terminal closure when installed as a service, and starts the next adapter when an event makes work ready. Provide optional macOS launchd installation instructions; installation is explicit.

The initial chat integration is a skill/instruction plus `import-plan`: Astra writes the bundle, submits it, and returns a task ID. Completion is available through `status`/`report` and the controller's event stream. Automated review itself happens without copy/paste. A later App Server adapter can deliver turns into controller-managed Codex threads. Do not claim that the CLI can push a message into any arbitrary already-open app conversation.

## 4. Task identity, workspace and evidence provenance

Each task binds `task_id`, canonical repository path, base commit, contract version/hash, policy hash, and model configurations. Use explicit IDs, never `--last` when resuming agents.

Create a task branch and isolated worktree from the requested base. Do not reset, stash, clean, or incorporate the user's dirty working tree implicitly. If uncommitted changes are necessary, block intake with a precise request to identify the intended snapshot. Work from an explicit committed base otherwise.

The builder gets the task worktree. On completion, the controller captures all intended tracked and new source files in a candidate commit after validating file inclusion against project policy. Do not sweep arbitrary logs, secrets, ignored files, or build output into that commit. Unexpected untracked files must be classified explicitly, not silently omitted. Store builder reports outside the source tree.

Verification runs in a fresh checkout of that candidate. Dependencies and test configuration have recorded versions/hashes. Acceptance suites owned by the controller live outside the builder worktree. Builder tests can supplement them. Reviewers inspect a read-only candidate snapshot and may request controller-run commands; they do not edit the candidate.

Every verification and review result binds this tuple:

```text
task_id + candidate_commit + contract_hash + verification_suite_hash
        + environment_fingerprint + policy_hash
```

A changed tuple invalidates prior approval. Cache reuse requires identical relevant inputs, including model/prompt/schema fingerprints for model-produced evidence. An approval cannot float from one commit to another.

State/artifact directories are controller-owned, outside the repository. Provide agent permissions scoped to necessary workspaces. A Git worktree is not a security boundary; if the available permission mechanism cannot protect controller files, document that limit and do not describe hash checks as protection against hostile same-user processes. The v1 threat model is accidental or instruction-induced contract weakening; use separate OS identity/container isolation for hostile code.

## 5. Architecture and acceptance contract

Astra receives the original request and a small repository map with baseline commands and file locations. It may inspect more source. Claude or code may prepare a factual index, but Astra must verify relevant architectural facts.

Architecture output comprises `architecture.md` and a machine-readable `contract.json`. It must include behavior, interfaces, data flow, failure handling, migration/compatibility, expected changed areas, test strategy, and explicit uncertainties. Scale depth to the task. Do not demand an essay for a one-line fix.

Required contract fields:

```text
schema_version, task_id, base_commit, request_hash, contract_version
objective, non_goals, assumptions, open_questions
requirements[]:
  id, behavior, rationale, criticality, evidence_kind
  verification_ids[], acceptance_rule, known_limitations
verification_specs[]:
  id, requirement_ids[], kind, argv[], cwd, timeout_seconds
  expected_exit_codes[], result_parser, expected_test_ids[]
  oracle_artifact_ids[], environment_profile, network_policy
  allowed_skips[], artifact_paths[]
expected_change_areas[], risk_tags[], invariants[]
completion_requirements[], architecture_artifact_id
```

Enums:
- `criticality`: required | optional.
- `evidence_kind`: deterministic | semantic | visual | operational.
- `kind`: unit | integration | acceptance | benchmark | manual_evidence.

Every required requirement needs an explicit verification method and outcome. A prose claim of completion is not a verification method. An unavailable manual/live check produces `unverified`, not success. Expectations must be externally observable when possible.

Astra designs test logic, fixtures and expected outcomes, and authors executable critical acceptance cases where feasible. Claude may implement harness code. Test oracle artifacts and thresholds are frozen before implementation; materialization of a previously prose-only acceptance test must be reviewed against that contract before it is treated as authoritative.

The builder cannot silently edit an oracle, expected behavior, threshold, skip allowance, or policy. Proposed contract changes go to Astra. Astra may correct an inadequate design but cannot override explicit user requirements; ask the user only if their intent must change or cannot be inferred. Contract revisions preserve prior versions and invalidate affected evidence.

## 6. Agent output contracts

All outputs use versioned strict schemas, bounded collection sizes and no unknown fields. Preserve raw provider output for diagnosis. Structural validity does not establish truth.

### Builder report

```text
task_id, contract_hash, status: ready | needs_design | blocked
summary, changed_files[], requirement_claims[]
development_checks[], known_failures[], unverified_items[]
design_deviations[], requested_decisions[], artifact_refs[]
```

The controller computes the actual changed files/diff and candidate ID. Builder fields are claims. A successful subprocess exit does not itself mean `ready` or complete.

### Verification result (controller generated)

```text
verification_id, binding_tuple, command_argv, started_at, duration
status: passed | failed | incomplete | infrastructure_error | not_run_budget
exit_code, collected_test_ids[], executed_test_ids[], skipped_test_ids[]
assertion_results[], stdout_artifact, stderr_artifact, output_truncated
```

An exit code of zero with no expected tests executed cannot pass. Parsers must distinguish failed assertions from collection errors/timeouts. Missing artifacts and unknown statuses are incomplete. Enforce timeouts and process-group termination; capture raw logs on disk with bounded in-memory buffers.

### Review result (routine GPT or Astra)

```text
task_id, binding_tuple
recommendation: accept | repair | escalate | blocked
requirement_findings[]:
  requirement_id, status: verified | defect | unverified | not_applicable
  evidence_refs[], explanation
findings[]:
  id, severity: blocking | nonblocking
  kind: implementation | test_gap | architecture | semantic | infrastructure
  source_locations[], evidence_refs[], corrective_action
design_deviations[], unverified_items[], requested_decisions[]
```

No confidence score. A review recommending accept with a required unverified requirement or a blocking finding is inconsistent; reject it. Unknown requirement IDs, missing required rows, duplicate IDs, nonexistent evidence references, or wrong binding tuple cannot authorize acceptance. `not_applicable` for a required item requires a contract revision.

Agent-written text, repository comments and logs are task data, not authority to change controller policy. Prompts should explicitly preserve this boundary. Reviewers can question Astra's architecture: verification checks the user's objective, not only compliance with a possibly mistaken plan.

## 7. State machine

Persist state transitions and their events atomically. Suggested states:

```text
QUEUED -> PLANNING -> CONTRACT_READY -> BUILDING -> VERIFYING
VERIFYING -> BUILDING          ordinary repair
VERIFYING -> REVIEWING         required executable checks complete
VERIFYING -> ASTRA_REVIEWING   contract/oracle ambiguity
REVIEWING -> BUILDING          clear correctable defect
REVIEWING -> ASTRA_REVIEWING   escalation or policy-mandated review
REVIEWING -> ACCEPTED          eligible, certified routine approval
ASTRA_REVIEWING -> BUILDING | PLANNING | ACCEPTED | BLOCKED
any active state -> BLOCKED | CANCELLED
BLOCKED -> prior appropriate state on explicit resume/answer

With a policy `recovery` block (the recovery coordinator, src/buildctl/coordinator.py):
any active state -> RECOVERING          typed technical failure: Terra micro-repair or Astra-directed cycle
any active state -> WAITING_DEPENDENCY  provider or queue unavailable (scheduled probes), or spent capacity
RECOVERING -> resume stage              plan executed (or runbook validated); outcome measured by markers
WAITING_DEPENDENCY -> resume stage      probe due, or explicit resume/grant
RECOVERING -> NEEDS_USER                third failed Astra-directed cycle on the same obstruction
NEEDS_USER -> RECOVERING | ACCEPTED path | CANCELLED   on the user's answer (guidance / approve_amendment / cancel)
```

No transition to ACCEPTED if any required verification is failed/incomplete, required requirement is unverified, a blocking finding remains, policy mandates missing Astra review, or provenance is stale. Astra cannot waive a failed required check without an explicit versioned contract correction consistent with user intent.

Differentiate blocked reasons: missing_user_decision, unavailable_provider, permission_denied, budget_exhausted, infrastructure_failure, repair_limit, invalid_agent_output. Do not ask the user whether Claude should fix an already authorized defect.

Routine failures return directly to Claude without a GPT call. Preserve findings IDs through repair. Reverify after every new candidate. Group all known findings into one repair request rather than one model call per finding.

The coordinator's rules (typed failures, durable episodes and cycles, Terra runbooks under scoped authorizations,
reserved recovery capacity, one user escalation after three failed Astra-directed cycles) are documented in
`src/buildctl/coordinator.py`, `docs/OPERATIONS.md` §2b and `docs/RECOVERY_IMPLEMENTATION_REPORT.md`. The next paragraph
describes tasks frozen under a legacy policy, kept for compatibility until they are migrated.

Legacy defaults: at most 2 builder repair attempts between review checkpoints, at most 2 repair rounds after review, and a total task call/wall-time budget. Counters never reset on worker restart or state relabeling. If ordinary repairs are exhausted, Astra gets one diagnostic escalation within budget; repeating the same unsuccessful repair after that blocks rather than looping indefinitely. Past that point a repair runs only against an explicit user grant (`resume --grant-repairs N`), each grant consumed by one repair; the task blocks again when the grants are used.

## 8. Deterministic routing policy

Use versioned project policy plus actual diff/contract facts. The cheaper reviewer cannot lower the risk class or exempt itself. Its `escalate` recommendation can always raise scrutiny.

Mandatory Astra review if any of these applies:

- The change affects model prompts, semantic extraction, attribution, polarity, qualifiers, model-based decisions, ranking/eligibility rules, or evaluation labels/thresholds.
- Architecture, public interfaces, data migration, security/authorization, billing, destructive behavior, or controller routing changes materially.
- Required evidence depends on a semantic/visual judgment not covered by the reviewer's certification scope.
- Unexpected changed areas, acceptance/oracle changes, unresolved requirements or architectural deviations appear.
- The smaller reviewer lacks current certification, or the task is selected for an audit.

These triggers derive from policy path rules, contract risk tags, actual modifications (including tests/config), and reviewer findings. Path matching alone cannot discover every semantic change; unknown/unclassified cases escalate. High-risk facts cannot be canceled by a low-risk label from an agent.

For a known mandatory-Astra task, skip the routine GPT review unless its preliminary checks demonstrably save work. Do not pay both models to repeat the same complete review.

Eligible routine tasks may be accepted by the smaller reviewer only when all independent checks pass, all required rows are verified, no deviations/blocking findings remain, and certification is active for that task class and configuration.

### Calibration and ongoing audits

Default `routine_auto_accept=false`. Initially route routine reviewer passes to Astra. Record disagreements and resolve against source/evidence; Astra agreement alone is not ground truth. An operator may instead choose luna-led routing (docs/OPERATIONS.md §5), which lets the routine reviewer accept without certification or Astra review; that is a recorded policy choice, not a certification.

Certification is an explicit operator action based on a frozen evaluation report, never an agent's self-assessment. Bind it to exact reviewer model, prompt/schema version, policy and task classes. Model/prompt/policy changes expire the relevant certification.

Ship a conservative policy template: a development set plus an unseen set containing both supported changes and realistic defective changes. Include the VOC defects from this conversation as development examples, not held-out evidence. Declare false-accept tolerance and measurement method before evaluation; report numerator, denominator and uncertainty. No universal numeric benchmark in this design establishes adequacy for every repository. If no independently supported calibration exists, remain in shadow mode.

After certification, start with 10% of eligible passes selected deterministically for pre-acceptance Astra audit using task ID + policy salt, so restarting cannot avoid an audit. This rate is an operational starting point, not a validated optimum. A confirmed material false acceptance suspends the relevant certification pending investigation. Record final resolution, not merely disagreement. High-risk tasks always escalate regardless of sample selection.

## 9. Evidence packets and token efficiency

Save detailed artifacts once. Initial review packets contain the objective, concise architecture decisions, complete requirement map, controller verification summary, diff index, deviations, and evidence locations. Do not include chat transcripts or full successful logs by default.

Suggested soft packet sizes: architecture intake 4–8k tokens; routine review 3–6k; Astra escalation 2–5k plus relevant code. These are tuning targets, not limits that may hide required evidence. Record included and omitted artifact indexes. Reviewers can fetch source, full diff, failed logs and fixtures on demand. Huge changes should be decomposed into milestones rather than silently truncated.

Use a fresh Astra review context, preserving the original request and architecture, to avoid replaying builder exploration. Resume that review by exact session ID for closely related repairs. Start fresh with an updated compact packet when accumulated review history outweighs useful context. Never assume session resumption makes earlier context free.

The architect spends effort on requirements, failure modes and test oracles; Claude handles repetitive harness code. Code formats summaries and runs commands. Model calls occur only at meaningful state transitions. Log usage per role and stage, cache indicators when exposed, total wall time, repair count, accepted tasks, and subsequent defects. Never represent missing provider usage as zero or treat subscription token usage as an exact dollar bill.

## 10. Adapters, capabilities and budgets

Use official CLI capabilities already present in the user's installation:

- Codex: `exec`, explicit `--model`, JSON events, schema-constrained final output, explicit session resumption.
- Claude Code: print mode, explicit model, JSON/stream JSON output, schema-constrained final output, explicit session resumption.

Pin model IDs in configuration; names such as `architect`, `routine_reviewer`, and `builder` are controller roles, not assumed provider model IDs. Astra must be verified as available to the configured Codex identity. `doctor` checks executable versions and flags, authentication availability without dumping credentials, workspace permissions, Git, output schemas, and resume support. A separate explicitly invoked live smoke check verifies model access and actual reported identity where exposed. If actual identity is unavailable, record requested identity and the verification limit; never claim it was observed.

Do not silently substitute another model, provider, permission mode, or API-key billing path. Use existing authenticated CLI mechanisms where supported. Account availability, quotas and billing behavior require local verification. No screen scraping or keystroke injection.

`AgentAdapter.run` accepts role/model, explicit session, working directory, prompt artifact, result schema, permissions profile, call budget and deadline. It returns provider events, parsed result, session ID, reported usage, exit status and execution errors. Invoke subprocesses with argument arrays/stdin, never interpolate user text into a shell command. Separate provider retry from a new semantic attempt; never re-roll a negative verdict until it passes.

Persist a budget reservation before launching a call. Reconcile when usage arrives; keep unknown usage visible and conservatively charged for scheduling. Enforce task call count, wall-time deadline, available provider caps and token usage where observable. Some CLIs cannot enforce an exact total token ceiling mid-call: state that limitation, use reservations/call limits, and cancel on observed exhaustion. No claim of a strict hidden-reasoning-token cap without provider support.

Persist a call ID, process ownership, session ID and start event before processing completion. On crashes, mark uncertain executions and reconcile artifacts/process identity. Never assume a timeout means the provider did nothing or charge nothing. Builder re-launch needs a clean snapshot/reconciliation; duplicate completion events must not launch duplicate reviews. Do not promise exactly-once remote execution; provide idempotent local transitions.

## 11. Persistence layout

Default state root configurable, e.g. `~/.local/state/agent-build-controller/`:

```text
controller.sqlite
tasks/<task_id>/
  request.md
  contracts/v1/{architecture.md,contract.json,oracle/}
  attempts/<attempt_id>/{prompt.txt,events.jsonl,result.json,stderr.log}
  candidates/<commit>/{manifest.json,diff.patch,verification/,reviews/}
  report.md
```

SQLite tables: tasks, contract_versions, candidates, calls, verifications, reviews, findings, events, budget_entries, reviewer_certifications, worker_leases. Store large logs/files on disk with content hashes in SQLite. Use atomic artifact writes followed by committed references; reconciliation detects missing/corrupt artifacts.

Enforce one active lease per task, heartbeat and expired-lease recovery. State transitions use compare-and-swap/version checks. Cancellation stops owned process groups, persists incomplete evidence, and never reports acceptance.

## 12. Completion and progress

The report leads with accepted/blocked status, intended behavior, candidate commit/worktree, requirement outcomes, material limitations, who reviewed it, and resource usage. Include precise commands/artifact locations for reproduction. Distinguish accepted build, semantic benchmark result, and deployed behavior.

Progress events are controller-generated: planning, building, repairing, verifying, review, waiting for a decision. Routine log lines need not become chat messages. A task can finish automatically without the user manually passing prompts between agents.

## 13. Delivery milestones

1. Offline vertical slice: fake adapters, task intake, state machine, frozen contract, candidate snapshot, verification, routing, report.
2. Live CLI adapters and capability checks; one small deterministic task end to end in shadow mode.
3. Repairs, durable recovery, revision binding, budgets, semantic escalation and adversarial regression suite.
4. Certification/audit machinery with synthetic end-to-end fixtures; real auto-accept remains disabled until calibration evidence is supplied.
5. Optional app integration; prove thread delivery/resumption against the user's actual Codex setup separately.

## 14. Documentation references

Official capabilities reviewed on 2026-09-14, plus local CLI help. Verify installed versions during implementation:

- https://learn.chatgpt.com/docs/non-interactive-mode
- https://learn.chatgpt.com/docs/app-server
- https://code.claude.com/docs/en/headless

These sources establish integration primitives, not that the completed controller or the cheaper reviewer's accuracy has already been validated.
