# Shadow decision experiment ("System 1")

The controller can send its bounded decisions, at the moment they are made, to small local decision models that
**cannot affect execution**. It records what they would have chosen, attaches downstream outcomes, supports paired
counterfactual replay, and produces per-class reports, calibration and a report-only promotion analysis. The goal is
to find, per class of decision, the cheapest level of intelligence that can safely handle it. The production
mechanism stays authoritative in every phase this release supports.

Everything here is **off by default**. An existing configuration without `[shadow]` behaves exactly as before: no
capture, no sidecar database, no provider calls.

What this release establishes is software behavior and evaluation arithmetic. **The accuracy of any model on this
harness, its calibration and its latency or memory on the M1 have not been measured.** They stay unknown until you run
the experiment below.

## 1. Which decisions are instrumented (phase 1, node version 1)

| Node | Where (pre-decision source) | Production label | Nature |
|---|---|---|---|
| `review_recommendation` | routine and Astra review calls (`stages/reviewing.py`): request, evidence packet, carry-over, diff, manifest, builder report, verification results | validated `recommendation`: accept / repair / escalate / blocked | a recommendation, **not permission to accept**: acceptance still needs every controller gate |
| `failure_classification` | recovery operator call (`stages/recovering.py::_operate`): incident packet | validated `classification.kind`, which must be in `failures.KINDS` (anything else is invalid) | a diagnostic projection |
| `recovery_escalation` | same operator call | validated `escalate` → escalate / attempt_repair | a recommendation; a repair still needs authorized runbook parameters |
| `recovery_resume_stage` | recovery director call (`_direct`): incident packet | `resume_stage` of a plan that passed `recovery_plan.check` | a projection; a stage alone is not an executable plan |
| `model_routing` | `stages/verifying.py::_route`, just before `route_after_verification` | the router's return value | **L0 control cohort**: deterministic code, so no model call can ever be saved |

Each node offers a fixed, ordered set of actions (`shadow/protocol.py::NODES`). The actions describe the bounded
question; they grant nothing. Oracle-approval reviews decide a different question and are excluded, with the reason
recorded (`shadow status` → `exclusions`). Format-correction attempts are captured as separate occurrences and flagged
in the envelope. Malformed, rejected or aborted production results are recorded as `invalid` or `unobserved`. They
are never turned into a label.

Surfaces from the original request that are **not** instrumented, and why (also printed by `shadow status`):

- `test_selection`, file existence, exit codes, schema validation: L0, answered by deterministic code.
- `tool_selection`, `file_selection`, `context_relevance`: inside controller Claude/Codex calls the adapters expose no
  pre-decision event, and transcripts are not scraped to invent examples. For interactive Claude Code sessions, the
  coarse tool category is observed through Claude Code's own PreToolUse hook (`cc_tool_category`, §13); file selection
  and context relevance remain uninstrumented.
- `implementation_complete`, `ready_for_review`, planner questions: compound outputs (a builder report or an architect
  bundle), not a bounded choice.
- `retry_vs_replan` / `continue_vs_stop`: partly covered by `recovery_escalation` and `recovery_resume_stage`; the
  rest is L0 coordinator policy. Claude Code turn continuation is observed by `cc_continue_vs_stop` (§13).

New surfaces can be added later as new node versions once an adapter exposes them.

## 2. The decision contract (DecisionProvider)

The harness owns the contract; the model is a swappable backend.

- **Request** (`DecisionRequest`): schema version, `decision_class`, `node_version`, `question`, ordered unique
  `actions` [{id, description}], the frozen `state` text, and completeness flags. A provider never sees production or
  shadow results, outcome labels, mutable paths, the controller object or credentials.
- **Response**: `choice` (one of the offered ids), `confidence` (nullable), optional `probabilities` over every
  offered action, optional `raw_score`/`score_meaning`, or an explicit `abstain`. Validation is strict
  (`protocol.validate_response`): no coercion, no bool-as-number, no non-finite or out-of-range score, no partial,
  extra or unnormalized distribution. **Unknown confidence is not zero and can never pass a confidence gate.**
  Confidence (the backend's reliability score) and option probability are different quantities and are stored apart.
  Keys a backend adds beyond these are dropped.
- **Statuses** stay distinct: ok, abstained, timeout, transport_error, invalid, oversize, auth_error,
  identity_mismatch, truncated, dropped (queue full), expired (no worker in time), uncertain (lease expired after
  max attempts).
- The **controller envelope** stamps the decision id, task and version, source call or routing key, role, role
  binding, candidate and base commits, binding/contract/policy hashes, the event cutoff (the last controller event
  before capture), the prompt object, the template fingerprint and the configured provider identities. Identity
  comes from configuration. What a server reports is recorded beside it, and a mismatch is an error, never a
  fallback (lesson L-005).

## 3. What is captured, and how replay stays valid

At each call the stage hands `calls.Prepared.shadow` to the call lifecycle. `calls._launch` captures **after the call
row exists and before the adapter runs**:

- the actual rendered prompt (redacted) as a content-addressed object;
- an explicit canonical model view plus **copies** of the listed artifacts (never paths into mutable task
  directories), frozen read-only under `<state_root>/shadow/objects/`;
- a manifest with per-artifact source hashes and completeness flags: `missing`, `oversize`, `truncated`,
  `redactions`, `context_asymmetry`, `equal_context`, `complete_inputs`, `complete`.

A reused call (`run_agent` reuse after a crash) never captures again. It attaches to the first launch's decision, so
ids, rounds and the original view survive (lesson L-003). Only facts present at the cutoff enter the view; earlier
reviews' outputs are allowed (Astra reads the routine review), and the current call's answer never is.

Production reviewers and recovery roles can read more than the shadow sees (the candidate snapshot, the task
directory). Comparisons say so: those decisions are cohort `partial_context`, and it is **not** an
equal-information experiment. Oversized artifacts are left out and flagged, never silently truncated into an
apparently complete example. Secret-named environment values, bearer and API-key patterns and secret assignments are
redacted; environment values are never captured.

## 4. Telemetry schema (sidecar, `<state_root>/shadow/shadow.sqlite`)

A separate SQLite database (WAL, short transactions, idempotent versioned migrations). The production `Store` DDL is
unchanged, and a sidecar failure never rolls back a production transaction.

| Table | Key | Holds |
|---|---|---|
| `decisions` | unique (source_key, class) | class/version, cohort, task, call, role, purpose, repo family, binding/candidate/contract/policy, cutoff, prompt/state/manifest objects, actions, completeness, envelope, production label (status, choice, model, observed_at) |
| `invocations` | unique (decision, provider, revision) | configured identity, status, lease, attempts, queue/service/end-to-end ms, choice, confidence, probabilities, raw response object, reported model, usage, cost |
| `invocation_attempts` | (invocation, attempt) | each attempt's status, including `uncertain` and `late_ignored` |
| `outcomes` | unique (decision, fact_kind, source event) | separate facts: source_call, review_result, action_result, later_replan, human_decision, verification (scoped per candidate), terminal |
| `replay_pairs` | pair id | capsule hash, driver and revision, evidence kind, synthetic flag, status, both branches |
| `annotations` | id (append-only, `supersedes`) | adjudicated labels with provenance |
| `manifests` | content hash | export manifests and held-out usage registrations |
| `capture_gaps` | id | capture failures, stale labels, storage-cap skips, and `excluded:` eligibility records |

Bounds: `capture_max_bytes`, `artifact_max_bytes`, `queue_max_pending` (overflow is recorded as `dropped`),
`queue_ttl_seconds` (backlog becomes `expired`), `lease_seconds`, `max_attempts`, `lock_wait_seconds` (hooks give up
quickly and fail open), `storage_max_bytes` (captures are skipped with a recorded gap) and `retention_days`
(`shadow prune` keeps replayed or labeled decisions). If even the gap record cannot be written, the gap is counted
in memory and logged. A durable loss count under total disk failure is not promised.

## 5. Attributing outcomes

`buildctl shadow reconcile` reads the controller database read-only and appends facts idempotently (running it twice
adds nothing). Verification results stay distinct per candidate. *Turns remaining* is the number of completed
production calls after the decision's call until the terminal state; each call row counts once, so reuse is never
double counted, and it is **null while the task is unfinished**. A terminal success is associative evidence about the
whole task. **It never creates a safe-choice or counterfactual label.** Late facts never change the captured input.

## 6. Counterfactual replay

`shadow/replay.py` runs a paired replay; it does not just re-ask the model. A **capsule** holds the working tree
(committed files, dirty tracked files with their committed bytes, untracked files), the minimal state the
continuation needs, input artifacts, both choices with a complete validated payload for each, the registered driver
and its revision, the environment, explicit capability limits (no network, external jobs or notifications) and the
branch timeout. Before anything runs, the engine refuses tampered digests, missing inputs, symlinks, path traversal,
destinations inside a live controller root, unresolved external dependencies, external jobs, compound choices without
a complete alternate payload, and scripted continuations standing in for real evidence. Both branches restore into
separate temporary roots with fresh stores. Their restored manifests must be equal, then A continues with the
production choice and B with the shadow choice, each to a terminal state or a horizon. An independent check runs on
each final tree. Timeouts and missing branches are **censored**, never benign.

Registered drivers (`shadow/replay_drivers.py`; code, never capsule text):

- `l0_routing`: the real `route_after_verification` on a captured routing decision.
  `buildctl shadow capsule --decision <id> --shadow-choice <stage> --out DIR` then `buildctl shadow replay`.
- `scripted_controller`: the **real controller** in a subprocess with a fresh state root, using scripted fake agents
  for the continuation. It proves restoration, isolation and continuation plumbing, and is `synthetic_only`.

A real review recommendation alone cannot supply alternate findings, and a resume stage alone is not a recovery plan.
Real compound decisions therefore stay **unsupported** until a complete alternate payload and an authorized
continuation driver exist. `import_pair` accepts external evidence only as a complete pair (both manifests, traces,
terminal results and checks).

Severity is adjudicated explicitly (`buildctl shadow adjudicate`) relative to the production branch: benign,
wasted_compute, recoverable_wrong_action, task_affecting, catastrophic. It also records absolute branch safety,
because both branches can be bad. `suggest_severity` is only a starting point.

## 7. Reports and promotion criteria

`buildctl shadow report [--thresholds file.json]` produces one row per class × provider × model revision × node
version × cohort (real or synthetic, semantic or L0, complete or partial context). Rows are never pooled across those.

- `n` counts every captured occurrence, including timeouts, invalid and dropped results.
- `comparable` means both production and shadow are valid. It is agreement's denominator.
- `selected` means comparable with a finite confidence ≥ the class threshold. Coverage is selected/n, and
  high-confidence agreement is agreeing selected/selected.
- `labeled_pairs` counts complete paired-replay labels only; `harmful_rate` is harmful/labeled.
- Missing denominators are null. The report also gives the five severity counts, selected-labeled and
  selected-unknown counts, latency (queue, service and end-to-end, kept separate), and known and missing cost.
- `production_calls_avoided` is **0** in shadow mode, and whole-call production usage is never summed per node.

`buildctl shadow recommend` is **report only**. You supply pre-registered per-class thresholds and risk budgets
(none are built in, and no tolerance is chosen for you). The analysis:

- requires a safety-eligible calibration (`--calibration`, target `independent_correctness`) fitted on this export's
  calibration split; it selects on calibrated scores only, never raw confidence, and a group without a fitted map is
  `insufficient_evidence`;
- runs on the untouched held-out split, one observation per independent task cluster (the worst selected outcome);
- fixes the hypothesis family before looking at any held-out outcome: every class × provider × revision × node
  version × template present in the calibration groups or held-out identities for the registered classes. The
  family and the correction policy are bound into the held-out registration, and the family is never shrunk;
- uses exact one-sided binomial bounds at a Bonferroni-adjusted α (α/K for the K hypotheses in that family);
  zero events in n gives `1 − α^(1/n)`, never zero;
- vetoes any catastrophic case, blocks on any unresolved selected case, and also reports the worst case that counts
  unresolved cases as harmful;
- counts an example as safe only with an independent, non-synthetic absolute verdict (`--shadow-safe` on
  `adjudicate`). A relative "benign" severity, agreement or a matching correct choice alone is unknown safety,
  which blocks promotion. Known harm (a harmful severity or `--shadow-unsafe`) is kept even when other examples
  in the same cluster are unknown, so a catastrophic veto is never hidden;
- refuses an incomplete or malformed budget (both `harmful` and `catastrophic` are required, each a finite number in
  [0, 1]); a class with no budget at all is `insufficient_evidence`;
- refuses a held-out set reused with a different registration;
- reports `insufficient_evidence` when a class lacks labels or a budget.

No command writes policy or configuration. Actual authority would need a separate, explicit policy change and keeps
every deterministic eligibility, certification, audit, spending and human boundary.

## 8. Calibration

`buildctl shadow calibrate --export DIR [--target independent_correctness|production_agreement]` fits an isotonic
(pool-adjacent-violators) map per class × provider × revision × node version × template, on the calibration split
only. It reports reliability bins (10 equal-width), Brier score, ECE, the risk–coverage curve and exclusions.
`production_agreement` is descriptive only, and `recommend` refuses it for safety. A changed revision, template or
action set has no fitted group and is treated as invalid. A class with no labels is `insufficient_evidence`; nothing
falls back to a global threshold.

## 9. Initial models on a 32 GB M1

Shadow **Kev-4B** and **Strands Decider 2B** first. They are two configurations of one adapter, because both serve
the TypeSafe System One protocol (`POST /v1/systemone`; a choice question carries `criteria`, and the answer carries
`choice`, `confidence` and `probabilities`; Kev also reports `truncated`).

- Kev: [model card](https://huggingface.co/jaredpalmer/kev-4b),
  [server](https://github.com/jaredpalmer/kev/blob/main/kev/serve.py) (MLX on Apple Silicon by default, bearer auth
  via `KEV_API_KEY`, 422 for over-long states unless `KEV_TRUNCATE_STATES=1`).
- Strands Decider: [repository](https://github.com/strands-labs/strands-decider)
  (`StrandsAgents/strands-decider-2B-hobson-v19`, `strands-decider serve <model> --port 8000`),
  [announcement](https://strandsagents.com/blog/introducing-strands-decider/).

Sources checked 2026-10-02. Published speed and calibration figures do not establish accuracy on this harness. Add
CLM-8B later, only if the data shows a repetitive action-scoring bottleneck. Inference runs in sidecars outside the
controller; the controller imports no torch or MLX.

```toml
[shadow]
enabled = true
worker = "external"            # or "thread": one daemon thread per provider inside the controller process
nodes = ["review_recommendation", "failure_classification", "recovery_escalation", "recovery_resume_stage", "model_routing",
         "cc_tool_category", "cc_continue_vs_stop"]   # an explicit list must name the two Claude Code nodes too

[shadow.providers.kev4b]
kind = "kev"
endpoint = "http://127.0.0.1:8008/v1/systemone"
model = "jaredpalmer/kev-4b"
revision = "<exact weights commit or hash>"   # required and immutable; "main" or "latest" are rejected
runtime = "mlx"
precision = "bf16"
deadline_seconds = 30
# auth_env = "KEV_API_KEY"                    # the NAME of the variable, never its value

[shadow.providers.strands2b]
kind = "strands"
endpoint = "http://127.0.0.1:8000/v1/systemone"
model = "StrandsAgents/strands-decider-2B-hobson-v19"
revision = "<exact weights commit or hash>"
deadline_seconds = 30
```

Endpoints must be loopback. Redirects are refused, credentials are named by environment variable and never stored,
and there is no `mode`, `authority`, `threshold` or `promote` setting (each is rejected).

### Measuring on the M1 (not done by this build)

1. Start each sidecar yourself, one at a time first. Load sequentially if memory pressure demands it; both still
   evaluate the same captured inputs.
2. `buildctl shadow benchmark --fixture fixture.jsonl --pid kev4b=<pid> --pid strands2b=<pid> --repeat 5 --out bench.json`
   records cold and warm p50/p95, state-size range, process RSS and status counts with host provenance. Fields it
   cannot measure (unified-memory peak, model load time without a restart) are null. It exits 1 if a provider fails.
3. Then run real tasks with `[shadow]` enabled and watch `shadow status` for backlog, gaps and timeouts.

## 10. Integration with the existing router

There is no parallel architecture. Hooks sit on the existing decision surfaces and the shared call lifecycle.
`routing.py`, prompts, schemas, gates, budgets, grants, role bindings and user-decision handling are unchanged and stay
authoritative. Routing is recorded as the L0 control cohort. In the eventual hierarchy (deterministic rule → tiny
decider → stronger decider → local reasoning → frontier → human), a decider would slot in as one more rung, only
after a separate policy change.

## 11. Toward fine-tuning

`buildctl shadow export --out DIR [--group-by task|repository] [--weak-labels] [--cutoff ISO]` writes
`train/calibration/heldout/synthetic.jsonl` and a hashed manifest. The manifest records split ids and clusters, the
cutoff, exclusions, label provenance, node versions, model revisions, template fingerprints and the redaction policy.

- Each example's `input` holds only what a model may see. Labels and outcomes live outside it.
- Clusters (task, plus repository family with `--group-by repository`, plus exact state-hash duplicates) never cross
  splits, and splits follow time.
- Adversarial cases go to held-out; synthetic examples go to their own file.
- Independent labels come only from adjudicated replay. Production choices are exported only as explicit weak
  imitation labels.

The intended path: fine-tune on these artifacts, shadow the new revision, recalibrate it, then re-run the held-out
report. No training job is part of this release.

## 12. Ways the experiment could give false confidence (and what guards against each)

| Risk | Guard |
|---|---|
| Label leakage | providers see only the frozen pre-decision view; the current answer never enters it |
| Answer-biased options | fixed per-node action sets, not built from production's answer |
| Different accessible context | `partial_context` cohort and asymmetry flags |
| Survivorship (timeouts dropped) | n includes every status |
| Incomplete or stale restores | digest verification and equal manifests before branching |
| Correlated retries | one observation per task cluster; dedupe by decision, provider and revision |
| Hidden provider upgrades | immutable configured revision; reported identity mismatch is an error |
| Post-selection calibration | frozen splits; calibration split only; held-out reuse is refused |
| Imitating wrong production answers | agreement is never a label |
| Agreeing bad decisions | absolute branch safety counts in the safety audit |
| Shared model errors | the two challengers are reported separately |
| Counterfactual horizon bias | horizon and timeout are censored, not benign |
| Synthetic-only evidence | separate cohort and split |
| Option-order sensitivity | Kev's `/v1/systemone/permute` can test it; it is not run automatically |
| Inflated savings | calls avoided is 0; L0 has no savings; whole-call usage is never split per node |
| Prompt injection in repo or log data | providers return a bounded choice only; nothing they return executes |
| Rare catastrophic events | exact bounds, catastrophic veto |
| Distribution drift | revision, template and node version invalidate calibration; re-run the report |

## 13. Claude Code sessions (`buildctl shadow hook`)

Interactive Claude Code work in every project can feed the same sidecar through Claude Code's lifecycle hooks. The
hook observes; it never changes what Claude does.

**Nodes (version 1, cohort `claude_code`).** `cc_tool_category`: read_search, edit_write, run_command, run_tests,
ask_user, delegate_agent, web, other. `cc_continue_vs_stop`: continue, stop. Mapping: Read/Glob/Grep(/LS/NotebookRead)
→ read_search; Edit/Write/MultiEdit/NotebookEdit → edit_write; Bash → run_command, or run_tests when a command of the
line (split on `&& || ; |`, leading `VAR=x`, `env`, `time`, `uv run`… skipped) starts with `pytest`, `py.test`,
`python[3] -m pytest|unittest`, `npm|pnpm|yarn [run] test`, `go test` or `cargo test` (`echo pytest`,
`cat pytest.log` stay run_command; nothing is executed); AskUserQuestion → ask_user; Agent/Task → delegate_agent;
WebSearch/WebFetch → web; anything else, including MCP tools → other. Labels are what Claude was observed to do, never
correctness and never a permission.

**Events and labels.** PreToolUse (sampled) captures both classes with one snapshot: the tool category and
`continue`. Stop captures `cc_continue_vs_stop = stop`, every time (it is a turn ending; another hook can still force
continuation). PostToolUse and UserPromptSubmit only add outcome facts (never sampled). Every capture is cohort
`real/claude_code/partial_context`, `complete = false`.

**Sampling.** A tool call is captured iff `int(sha256(tool_use_id), 16) % sample_every == 0` (default 10;
`sample_every = 1` captures every call). The rule is fixed and independent of process, transcript, outcome or category.
Because every Stop is captured but only 1 in `sample_every` tool calls, captured `cc_continue_vs_stop` examples
over-represent `stop`: their mix is not the real continue/stop prevalence, and reports say so.

**Identities.** Tool: hash(session_id, tool_use_id); the same tool id in another session is a different decision.
Stop: hash(session_id, prompt_id), or without a prompt id the stable transcript occurrence: the record the state is
cut at (the last user/tool-result record), by its uuid or else a hash of the record and its byte offset. It is the same
before and after the final response is written, so a lagging transcript cannot split one Stop; never a clock or a
random value. Without any user record in the window, or when records follow a malformed one (a later turn could
otherwise reuse an earlier turn's occurrence), nothing is captured (`cc:stop_identity_unavailable`). Turns are
keyed by hash(session_id, prompt_id); without a prompt id, by the last user prompt record (typed text, not a tool
result) before the cut, which a tool call and the Stop of the same turn share. If that record is outside the read
window the turn is unknown and turn facts reach only the Stop's own decision. The first capture of an identity stands: redeliveries never replace its state or label. Decisions are
grouped by a hashed session (`task_id`, so exports keep a session in one split) and a hashed working directory
(`repo_family`); raw ids, paths, prompts and tool inputs are not stored in the decision row.

**Pre-decision state (no answer leakage).** The hook reads at most the last 256 KiB of `transcript_path` (regular
files only; FIFOs and devices are refused without blocking). For a tool call it cuts before the first record carrying
the current `tool_use` (and drops every record of the same assistant message: the text, thinking and sibling tool
calls Claude wrote with it) and everything after; earlier tool calls and results are kept. A record that merely
mentions the id (a `tool_result` without its `tool_use`, or a malformed line) also cuts there. If the id is not in
the tail (the transcript lags the hook: Claude Code usually has not written the current tool_use when PreToolUse
fires), the unread prefix plus the window's unparsed partial first line is searched for it, but only when the whole
file is at most 8 MiB (above that nothing is captured: `cc:transcript_unsearchable`). When found there nothing is
captured (`cc:target_before_window`, since the readable tail would all come after the decision). Accepted tool ids use
only ASCII characters JSON writes either literally or as `\u00XX`, so the search replaces every escape of an id
character (`A-Z a-z 0-9 _ . : @ -`, hex in either case) by that character and nothing else, then looks for the quoted
id: every occurrence, literal, fully or partly escaped, is found. Other escapes (non-ASCII text, emoji, control
characters) are left alone and no longer block a capture. For speed a fully literal occurrence is found by a plain
search, and only the regions within one maximal encoded id (1,202 bytes) of an id-character escape are decoded (merged,
so no occurrence is split); an apparent escape behind an escaped backslash can only cause a conservative decline. The
search uses the one read-only map, no extra reads; on a 6.5 MB synthetic transcript a whole projection took a median
10-18 ms on the M1 under load (2026-10-09). Inside the window records are parsed, so escaped ids are decoded; any record carrying the
tool_use or a tool_result for the id (literal or escaped) cuts the view. When it is truly absent
the available transcript is kept and `tool_use_id_found = false` is stored. Either way a tool state then ends at its
last user or tool-result record, exactly like a Stop state: text Claude already wrote for the pending decision (a
lagging transcript can hold it before its tool_use record) is never kept, and the state's shape does not reveal the
label. For Stop the state ends at the last user
or tool-result record, so the final response is never included (`last_assistant_message` and `stop_hook_active` are
never in the state). The hook's own tool name, input, ids, event type and label never enter the state. A partial last
line is never parsed. A malformed record in the window could be (or hide) the decision, so the view stops before the
first one: only the provably earlier prefix is kept (`malformed_cut`, `truncated`).

**Bounds.** At most `max_turns` (default 40) recent conversational records, newest first, within `max_state_tokens`
(default 16,000; at most 60,000) enforced as UTF-8 **bytes** of the serialized state, wrapper included. Bytes are a
conservative bound (a token covers at least one byte), so the state may underfill; characters/4 is not used. Each
record is capped (thinking omitted, long text cut after redaction) and `truncated`, `omitted_turns` (observed records
not kept), `unread_prefix` (records before the window were not read, count unknown) and `unread_suffix` (a short read
that did not complete within 4 read calls; the newest records were not read) disclose what was dropped.
Stored completeness also keeps audit fields (`tool_use_id_found`, `boundary`, `boundary_uncertain`,
`malformed_entries`, `partial_final_line`…). Providers and exports see only `complete`, `equal_context`,
`context_asymmetry`, `truncated`, `omitted_turns`, `unread_prefix`, `unread_suffix` and `redactions`, which tool and
Stop captures share,
so no completeness field reveals the label.

**Fail-open and latency.** Every invocation exits 0 and writes nothing to stdout or stderr: bad JSON, oversized stdin
(> 2 MiB), unknown events, missing ids, a missing/invalid config, disabled settings, a missing, unmigrated, read-only
or locked store, an unreadable transcript and write failures all end silently. The hook never creates or migrates the
store, never touches `controller.sqlite`, never starts the worker thread (even with `worker = "thread"`), a provider,
a subprocess or a network call. SQLite waits at most 10 ms for a lock, there is no retry, and a 42 ms monotonic
deadline abandons a capture that is already that late before it is written (the write takes ~1-5 ms) and records a `cc:deadline` capture gap (one insert, same 10 ms lock bound), so coverage claims count it. Storage is never scanned on the hook path: the ceiling
(`storage_max_bytes`) is checked against the measurement cached by `shadow init/status/prune` and the external worker
(every 5 minutes) plus an estimate of every capture written since (state bytes plus 16 KiB per row; never measured:
counted from zero), so it holds without a worker; over it, captures are refused with a `cc:storage_cap` gap. Measured on the M1 (2026-10-07, frozen
oracle): the capture path (config, stdin, transcript, redaction, SQLite and object writes, after imports) took
median 2.2 ms and at most 5.3 ms over 30 captures; with the database write-locked it gave up in at most 12.8 ms.
Interpreter start and imports are separate: one full `python -m buildctl ... shadow hook` process took 111 ms
launch-to-exit. Python cannot guarantee a wall-clock bound against a killed process, an uninterruptible filesystem
call or stdin that never reaches EOF.

**Outcome facts (observations, not labels).** `cc_tool_result` (PostToolUse, attached to both decisions of that exact
session+tool): `status` success / error / unknown from explicit fields only (`exit_code`, `is_error`); failure words in
output prove nothing; for recognized test commands a separate `test_observation` from the exit code or else the
pytest summary on the output's final line (`echo 'tests passed'` is not a test run, and counts echoed elsewhere are
ignored). `cc_user_prompt` (UserPromptSubmit, attached to the turn the transcript
proves came just before this prompt: each capture records its turn's prompt record in `cc_turns.anchor`; the prompt is
located among the transcript's prompt records by `promptId` (current Claude Code), its predecessor is the prompt record
just before it in the same contiguous view, and the fact goes to the single captured turn anchored on that record. A
prompt not found is placed after the last prompt record only when the view is the complete transcript (window covers
the whole file, no short read, no partial last line, no malformed record): in a bounded or incomplete view it may just
be out of sight, so the observation stays unknown. Hook arrival order is never trusted. Without `promptId` on the
records, a prompt whose text is already present is ambiguous and stays unknown. In long sessions (transcript over
256 KiB) a prompt is therefore attributed only when its own record is already in the transcript; otherwise, and
whenever no single turn matches, the observation stays unknown): prompt size, a redacted 300-byte excerpt and keyword `correction_signals`
(heuristic only; "no errors" is not a correction). `cc_turn_stop` (Stop, attached to that turn's captured decisions,
including its own stop decision): a turn-ending attempt, not session or task success. These four events cannot see
every failure (PostToolUseFailure is not registered), interrupt or session exit: a missing fact is censored, never
success. `shadow report` adds `claude_code_outcomes` (eligible decisions, with fact, censored) and the limitations.

**What the reports can claim.** Agreement with Claude's observed choice plus outcome attribution only. Interactive
sessions have no paired replay, so there are no counterfactual, accuracy or safety claims; `production_calls_avoided`
stays 0, harmful rates stay unknown and promotion stays `insufficient_evidence` without independent labels. Exports
keep a session, an identical state and (with `--group-by repository`) a project in one split; weak production labels
are imitation only. `shadow reconcile` skips hook records (they have no controller task).

**Privacy and retention.** Everything stays under `<state_root>/shadow/` on this Mac. Every stored text (state, facts,
manifest) passes `store.redact` (secret-named environment values, raw and JSON-escaped; bearer/API-key patterns;
whole private-key blocks; secret assignments, matched in linear time); excerpts are redacted before they are cut;
redaction is heuristic and cannot promise to remove all personal data or unknown secret formats. There is no raw event
spool. `shadow prune` applies `retention_days` (default 30) to hook decisions, their facts, `cc_turns` rows and `cc:`
gaps, keeping labeled or replayed records and the objects they reference.

**Enable.**

1. `buildctl shadow init` (creates or migrates the store; the hook itself never does).
2. In the config: `[shadow] enabled = true` with providers, and if `nodes` is listed explicitly add
   `"cc_tool_category", "cc_continue_vs_stop"`; then

   ```toml
   [shadow.claude_code]
   enabled = true
   sample_every = 10        # positive integer; 1 = every tool call
   max_state_tokens = 16000 # positive, <= 60000; enforced as bytes
   max_turns = 40
   ```
3. Register the hook in `~/.claude/settings.json` (merge with existing hooks; `async` keeps it off Claude's path):

   ```json
   {"hooks": {
     "PreToolUse":       [{"matcher": "*", "hooks": [{"type": "command", "command": "buildctl shadow hook", "async": true}]}],
     "PostToolUse":      [{"matcher": "*", "hooks": [{"type": "command", "command": "buildctl shadow hook", "async": true}]}],
     "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "buildctl shadow hook", "async": true}]}],
     "Stop":             [{"hooks": [{"type": "command", "command": "buildctl shadow hook", "async": true}]}]}}
   ```
4. Run the external worker as before (`buildctl shadow worker`); it consumes hook captures like any other.

**Disarm.** Set `[shadow.claude_code] enabled = false` (takes effect on the next event), or remove the four hook
entries from `~/.claude/settings.json`. Captured data stays until `shadow prune` ages it out.

## 14. Shadow decisions v2 (2026-10-12): briefs, input admission, offline bake-offs, honest statistics

Why: a week of live data (2026-10-05..12) showed no class beating the majority-answer baseline. The inputs were the
cause we could fix: review states were raw controller JSON (p50 ~65k tokens, up to ~150k), Strands hobson-v19 reads
4,096 tokens and silently squeezed everything longer, Kev refused anything over 65,536 (HTTP 422), and the
model_routing question did not state the routing rule. v2 changes what a provider is shown and how results are
counted. It does not change any production decision, and it makes no claim about model quality.

**Briefs (`shadow/briefs.py`).** A provider is shown a deterministic plain-text brief per decision class, rendered
from the frozen raw state (which is kept unchanged for audit). Each class has an explicit allowlist:

| Class | Facts in the brief |
|---|---|
| review_recommendation | role and purpose; repair round (or unknown); every requirement with PASS/FAIL/INCOMPLETE/UNKNOWN from its checks, its checks not passed, and an 80-byte behavior excerpt; failing/incomplete checks with a 240-byte diagnostic and up to 5 failed test ids; diff files/+/-; open findings with severity, kind and a 240-byte corrective action; builder report status, the routine reviewer's earlier recommendation, recovery direction and correction (as claims) |
| recovery_* / failure_classification | role, cycle/limits; failed stage; failure kind, component, owner, failed cycles, escalation round; up to 3 recent failures; up to 4 earlier cycles (status, approach, action kinds); passed and not-passed checks; open findings; unavailable actions; reserved capacity; user guidance |
| model_routing | whether mandatory Astra reasons exist (and how many), the routine-first policy flag, the routing rule, task class, risk tags, up to 8 reasons |
| cc_* | last visible user request (600 bytes), last assistant message (last 500 bytes), up to 4 recent tool calls (name, 120-byte input, ok/error, 160-byte result), what the view ends with |

New review captures record these facts in the frozen view (`brief_facts`, computed when the call is prepared and
frozen with its first capture, L-003). Older captures are parsed from the evidence packet's JSON sections and the
diff artifact; their repair round was never recorded and renders as `unknown`. Excerpt lengths are fixed (part of the
projection), never budget-driven. Missing evidence is `unknown`, never a pass; a PASS means the requirement's
checks passed, not that semantic compliance is proven. A brief over its budget (`shadow.brief_max_tokens`, default
3000, counted as UTF-8 bytes) is a `brief_over_budget` gap; unreadable raw material is `brief_unavailable`. Neither
falls back to the raw state, and both are recorded as capture gaps with no provider call. On the 2026-10-12 store, 27
of 38 review states and every other class fit 3000; reviews with many requirements and findings exceed it (raise
the budget for a large-window provider, or read them as gaps).

Each brief has a fingerprint (class, template version, budget, excerpt policy, counting method; not the facts).
Reports, exports and offline runs group by it; results recorded before briefs existed are `legacy_raw`.

**Input admission (`providers.admit`).** Every provider declares `max_input_tokens` (defaults: strands 4096, kev
65536; `jev` must declare). The bound is the UTF-8 byte length of the entire serialized request body (state,
question, actions, JSON wrapping) plus `server_overhead_tokens` (default 256) for the server's template. This is an
upper bound for byte-level BPE / byte-fallback tokenizers, where every token covers at least one byte; a deployment
whose tokenizer or template breaks that must raise the allowance. Equal to the limit is admitted; over it is
`over_provider_limit` with no call and a recorded gap. The same rule runs for the live worker, offline runs and
`shadow benchmark`. A response with `truncated: true`, or `usage.state_tokens_used < usage.state_tokens`, is
`truncated` and never comparable. Old `ok` results cannot be checked for silent truncation after the fact: legacy ok
is legacy evidence only.

**Providers.** kev4b and strands2b keep their identities. Templates in `config/buildctl.example.toml` cover Strands
Decider v1 (2B, Gemma 4 12B and 26B-A4B), Kev-9B and hosted Jev. Exact revisions, model ids, context limits and the
hosted endpoint are operator inputs; none is filled in. `kind = "jev"` is the only kind that may use a remote
endpoint, which must be HTTPS without credentials, query or fragment. Its key is read from `auth_env` only to build
the request and is scrubbed from every recorded byte, even when a server echoes it. Redirects are refused. Remote
plaintext HTTP is refused everywhere. A provider is called for live captures only when `live` is true, which is the
default for loopback and fake providers but not remote ones, so adding Jev cannot quietly spend on every capture.
Larger models run on the RunPod pod through the pod-dispatch queue (`podq`): the operator leases the GPU, serves the
model over System One, and opens a loopback tunnel. buildctl never launches or stops a model. No Microsoft model is
configured.

**Offline bake-off (`buildctl shadow bakeoff`).**

```
buildctl shadow bakeoff --run-id bko-2026-10-13 --provider strands2b --provider kev4b --provider jev \
    [--class review_recommendation ...] [--include-backfill] [--until ISO] [--max-units N] [--plan-only]
```

The first call freezes a manifest: ordered source decisions with state hashes, selection and cutoff, provider
identities and admission rules, node versions, brief budget and fingerprints. Default selection is every real
captured decision (never synthetic, never another run's or backfill's rows unless `--include-backfill`). Units
(source x provider) are stored in `offline_units`, separate from the live queue, so live workers never take them and
offline runs never take live jobs. Rerunning the same id resumes (finished units are not repeated). The same id with
a changed provider, revision, budget, class selection or version is refused before any call; use a new id. A unit is
committed only while its lease is held. A runner that dies after dispatching is retried up to `max_attempts`, then
marked `uncertain`; every attempt carries the same idempotency key (`x-typesafe-request-id`). Results are stored
exactly once, but a call made just before a crash may be billed twice. SIGTERM stops scheduling, marks an in-flight
unit's attempt uncertain without waiting, and exits 75, so `podq run --run-id ...` can pause and resume it. Missing
source objects (retention) become `source_expired` units. Sources of unfinished runs are pinned against `prune`.

**Report statistics.** Groups split by class, provider, revision, node version, production template, brief
fingerprint, cohort and run (offline cohorts keep the source's node cohort and completeness: `offline/<run>/<node cohort>/<completeness>`, `offline/backfill/<run>/...`). Each group keeps `n`, `comparable` and
row agreement, and adds the following (`metrics.inference_summary`; definitions also in `report.inference_method`):

- **effective_n.** Tasks (sessions for cc_* classes) whose first production-valid decision (by captured_ts,
  decision_id, chosen before looking at the shadow answer) got a comparable shadow answer. A failed first answer is
  never replaced by a later one. `eligible_clusters`, `cluster_coverage` and `excluded_missing_task` show missingness.
- **cluster_agreement.** Agreement on those, with a 95% Wilson interval (z = 1.959963984540054; tasks treated as
  independent, an approximation).
- **majority_baseline.** The share the most common production answer would agree on, on the same representatives.
- **baseline_delta_interval.** Agreement minus baseline, plus or minus sqrt(2 ln(2K/0.05)/n): a simultaneous
  Hoeffding bound against every constant answer, K = offered actions.
- **baseline_verdict.** `beats baseline` (n >= 30, lower > 0), `does not` (n >= 30, upper <= 0), or
  `not yet (insufficient n)`. Per group, not family-wide.
- **harmful_direction.** For accept/repair classes: the first production-repair decision per task, `events` =
  shadow accept, `upper95` = exact Clopper-Pearson (0 of n gives 1 - 0.05^(1/n)). This is a direction relative to
  production's label, not adjudicated harm. Raw repeated-round counts are in `harmful_direction_raw`.

Existing paired-replay harm fields are unchanged.

How many decisions are needed has no universal answer: the interval width shows the precision reached. For example,
about 80 independent tasks give roughly +/-10 points and about 320 give +/-5. The verdict needs the whole delta
interval on one side of zero, which at K = 2 and a 10-point true lead takes about 880 tasks (about 1,150 at K = 8; about 3,500 for a 5-point lead at K = 2).
Bake-off rows are diagnostic data chosen after looking at this week's failures. Correctness needs independent
adjudicated labels on a prospective held-out cohort with no tuning on it.

**model_routing (node version 2).** Every one of 31 live answers was ASTRA_REVIEWING while production routed
REVIEWING. The router (`routing.route_after_verification`) sends a candidate straight to Astra only when mandatory
reasons exist and `routine_review_before_mandatory_astra` is false. The live policy sets that flag true, so
production always routes REVIEWING. Version 1's question never stated the rule, while its state showed high-risk
mandatory reasons. Version 2 states the rule and its precedence. The brief carries both inputs, never the router's
answer. Wrong answers stay wrong: nothing is relabeled, and historical rows stay version 1 / legacy_raw. The stored
aggregates do not include the models' raw responses, so that the omitted rule caused their answers is the likely
explanation, not a proven one.

**Backfill (`buildctl shadow backfill`).** Read-only on `controller.sqlite`. It imports past review and
recovery-director decisions only when the archived pre-call inputs exist in the call's attempt directory, were
written no later than the call's recorded start (plus 2 s), the archived packet appears verbatim in the prompt the
call was given, and a valid label was observed: a valid review's recommendation, or the resume stage of the cycle
that call planned. Everything else is skipped with a reason, including oracle approvals, invalid reviews, missing
or later-modified files, and operator calls, which have no recorded validated label. Rows go to
`offline/backfill/...`, keyed by call (idempotent), never queue a live job, and are replayed only by
`bakeoff --include-backfill`. Every scan's inventory (scanned, eligible, imported, skipped, reasons) is stored and
shown by `report`. How many of the controller's past tasks qualify is unknown until the scan is run; this build did
not run it.

**Request snapshots and historical inputs.** Before a provider is called, the worker and the offline runner freeze
the complete request (question, ordered actions, request node version, provider-visible completeness and brief) as an
object bound to the invocation or unit (`request_hash`). A retry after a crash reuses that first snapshot, so a later
change to the node registry, an action order or the renderer never changes what an invocation is recorded as having
asked. Exports emit exactly that snapshot as the model input, with the capture's node version kept separately
(`metadata.capture_node_version`, `metadata.request_node_version`). Inputs that were never frozen are not
reconstructed: results completed before this release (legacy_raw), no-call gaps and unrun jobs export only their
decision class, with question, actions, version and state null, an empty completeness and the reason in
`metadata.projection_source`. Calibration groups such rows by the capture's node version. Their labels, shadow answers and split membership are kept. A v1 capture executed after
the upgrade is recorded with the v2 request it was actually sent.

**Schema.** Migration 3 adds invocation provenance columns (brief fingerprint/object, request snapshot, question node version,
input bound, admission rule) and the `offline_runs`, `offline_units`, `offline_attempts` and `backfill_inventory` tables.
`shadow init` and worker startup migrate. The Claude Code hook never migrates and needs only schema 2, so it keeps
capturing before an upgrade. Pending live jobs captured before the upgrade are rendered as briefs when they run.

## 15. Shadow v3 (2026-10-14): functional labels, eligible views, balanced scoring, label provenance

**Why.** The first full bake-off (`bko-20261014`: 988 real decisions x jev, kev4b, strands2b, brief budget 5000) had
every provider below the majority baseline. A same-day read-only audit found that the harness, not the models,
produced most of the gap: (1) every Bash call was labelled `run_command`, although in these sessions Bash is the usual
way files are read, while the offered actions describe what a step does; (2) tool calls are sampled 1 in
`sample_every` but every Stop is captured, so the 63% "always stop" baseline was a sampling artifact; 70 of 666 views
were empty and about half lacked the user's request; (3) review briefs showed the review's own pending check as
`not_run` among missing evidence and offered `blocked` for "cannot be completed with the evidence available". That run
is development/diagnostic data chosen after observing failures, never held-out evidence. Synthetic acceptance fixtures
prove these mechanics only; nothing here shows any model is now accurate.

**Functional tool labels (`labels.py`).** `classify_bash` parses the command with shlex (posix, punctuation aware) and
never executes or evaluates it. Grammar (the module docstring is authoritative):

```
line     := segment ((&& | || | ; | | | newline) segment)*
segment  := cd [DIR] | READ | TEST
READ     := cat|head|tail|wc|ls|grep ARGS | sed -n [-E] PRINT-SCRIPT FILES ([ADDR[,ADDR]][!]p)
          | rg ARGS (no --pre, --hostname-bin, --search-zip as separate or =VALUE; no -z in a short cluster:
            each makes rg run another program)
          | find ARGS (no -delete -exec -execdir -ok -okdir -fprint* -fls)
          | git [-C DIR] [--no-pager] log|show|diff|status ARGS (no --output, --ext-diff, --textconv)
          | sqlite3 -readonly [display flags] DB 'SELECT ...' (one statement; no dot command, writefile, edit,
            load_extension, no write keyword)
redirect := < FILE | 2>&1 | >/dev/null (any other redirect refuses)
```

`read_search` needs every segment to be `cd` or READ (and at least one READ); `run_tests` a recognized test invocation
whose other segments are `cd`/READ (`pytest -q | tail`); everything else is `run_command`: expansion `$`/`$(...)`,
backquotes, process substitution, heredocs, subshells, background `&`, an assignment before a reader, unterminated
quotes, more than 16 KiB, unknown programs, scripts, installers, any writer (`tee`, `mv`, `rm`), and a destructive
command mixed with a test (`pytest && rm a`). This classifies ordinary command semantics; it is not a sandbox proof
against an aliased executable or git configuration. Non-Bash tools keep their v1 mapping. The PostToolUse test
observation keeps its own (unchanged) test recognition.

**Label versions.** Policies are versioned per class: `cc_tool_category` = `cc-tool-label-v2`, `cc_continue_vs_stop` =
`cc-turn-label-v2` (`labels.LABEL_VERSIONS`; v2, 2026-10-25: relabel reads the captured event from the envelope — v1 relabel rows of hook captures were all wrongly excluded as event_kind_unknown because it read `role`, which is "claude_code" on every hook row); controller nodes carry `controller-choice` (production's own recorded
choice, unversioned). A Claude Code label captured before v3 has no version and reports as `legacy-unversioned`; it is
never assumed to be the current policy. Migration 4 (additive) adds `decisions.label_version`,
`decisions.label_evidence_hash`, the `label_revisions` table and `offline_units.label_version/label_choice/
label_status`. On a store at schema 4 the hook stores, per tool capture, the label version and an evidence object:
the Bash command redacted and cut to 4096 bytes (`truncated`, `redactions` recorded), or only the normalized category
for a non-Bash tool (a raw tool name is never stored). The evidence is its own object, referenced by no state or
manifest, so it never enters a request or an exported input. On an older store (2 or 3) the hook still captures, but
unversioned (legacy); `buildctl shadow init` upgrades. `HOOK_MIN_SCHEMA` stays 2.

**Relabeling legacy labels: `buildctl shadow relabel [--dry-run]`.** Idempotent; one `label_revisions` row per
(decision, current label version), recording the derived choice, `ok`/`excluded`, the basis, the evidence object and
the original choice/version. It never edits a decision, an invocation, an offline unit or a frozen manifest. Bases:
`bash_command` (stored evidence, re-classified), `evidence_truncated`/`evidence_redacted` (excluded: the cut or
redacted part could decide the label), `legacy_non_bash_category` (before v3 only Bash produced run_command/run_tests
and every non-Bash mapping is unchanged, so a legacy read_search/edit_write/ask_user/... label carries over),
`legacy_bash_command_not_stored` (excluded: the command was never stored; no transcript crawl is attempted), and
`event_kind` for continue/stop (Stop -> stop, PreToolUse -> continue). Reports score a row by its effective label
(`labels.effective_label`): the captured label when it is current, else its current-version revision, else the legacy
label in its own `legacy-unversioned` group; a legacy `cc_tool_category` label without a revision is excluded
(`legacy_label_unverified`). No pre-v3 capture stored its command, so every pre-v3 Bash tool label (`run_command`/`run_tests`) stays out of scoring: unverified, or after `relabel` excluded as `legacy_bash_command_not_stored`.

**Eligible Claude Code views (`eligibility.py`).** One rule at capture (the hook), brief rendering, live dispatch, a
retry that reuses a request snapshot frozen before v3, offline dispatch and report assembly: a view with no usable
visible entry is `empty_cc_view`; a view whose latest user request is not provably in it is `request_unavailable`
(capture gap reasons `cc:request_unavailable:none_found|transcript_unsearchable|malformed_record|search_deadline`).
Neither is shown to a provider or scored. The hook records the gap and skips that view's decision; a Stop still
attaches its turn-end observation to the turn's earlier decisions. A historical result produced from such a view
keeps its stored response and request for audit and is listed per report group under `excluded`, entering no other
count. Exports keep such rows with `metadata.input_gap`. An expired source is `source_expired`, never assumed valid.

**Pinned request (projection `cc-transcript-v2`).** Every view carries `latest_request`: the newest genuine user prompt
(typed text; not a tool result, not an `isMeta` record) strictly before the decision boundary, redacted, as a fixed
600-byte head excerpt with its omitted byte count, inside the state budget. It is taken from the tail window, else
found by a bounded backward scan of the unread prefix (only within the existing 8 MiB whole-file bound, checked
against the capture deadline). A malformed record that could hide a newer prompt (before the proven boundary, or any
in a Stop view), a transcript over 8 MiB, or the deadline makes it `unavailable` with that reason; an older prompt is
never substituted. There is no prompt cache, so nothing can cross sessions or turns. Briefs `cc-v2` show it as "The
user's latest request (before this point)"; a v1 view can show only a request already among its stored entries.

**Review briefs (`review-v2`, facts version 2, node `review_recommendation` v2).** At preparation time
`reviewing.review_brief_facts` freezes, per verification spec, its kind, prerequisites and reviewer role; the checks
this review is asked to assess (production's own `expected_review_evidence`, never a check id's spelling) still
pending (`awaiting_this_review`); the checks with no executed result of their own whose every prerequisite has passed
or is itself awaiting/deferred (`deferred_to_this_review`, transitively); bounded redacted failure excerpts from the
verification results the reviewer is given (failed assertion test ids and messages, stdout/stderr tails); and the
changed files with hunk headers from the candidate's `diff.patch`. These are frozen with the first capture of the call
(L-003). The brief shows awaiting/deferred checks as "awaiting this review" (a requirement whose only unpassed checks
are those reads AWAITING THIS REVIEW, never PASS), while a failing prerequisite, a mixed path (`V-mixed` waiting on
both this review and a failing check), an unrelated missing check and a later reviewer's assessment stay visible with
their recorded status. Fixed caps: 3 checks with excerpts, 2 assertions each (160 bytes, test id 100), 200-byte output
tails shown only without assertion messages, 6 files x 2 hunk headers (70 bytes), with omission counts; then the usual
over-budget gap. Facts before version 2 are enriched only from what their capture froze: the own-assessment list from
the evidence request in the carry-over, excerpts from the frozen `verification/<id>.json` and `diff.patch` artifacts;
dependencies were not captured, so nothing is deferred there ("dependency metadata: not captured (legacy)").
`blocked` stays an offered action because production reaches it (`review_outcomes.apply_astra`: a blocked review whose
findings are all infrastructure becomes an `infrastructure_failure` block, any other blocked review a user decision);
its description now names a real impediment and says a pending self-assessment is not one.

**Balanced continue/stop scoring.** For `cc_continue_vs_stop` the report headline (`headline_metric`) is
`balanced_accuracy`. Within a group, after exclusions, a row is eligible when its production label is valid and its
shadow status is not an input gap. Per action a: `class_eligible[a]`, `class_support[a]` (answered: a valid shadow
choice), `class_correct[a]`, `per_class_recall[a] = correct/answered` (null when nothing answered),
`class_coverage[a] = answered/eligible`. `balanced_accuracy` = mean of both recalls; `balanced_baseline` = 0.5 (any
constant answer); `balanced_delta` = the difference; all null with `balanced_status` "insufficient" unless both
actions have answered rows. Timeouts, invalid answers and abstentions lower coverage, never recall. Raw agreement stays
as descriptive data; the raw majority baseline, its Hoeffding interval and verdict are null for this class, and no
interval is claimed for balanced accuracy (`balanced_uncertainty`): decisions within a session are correlated. Balanced
accuracy corrects the class mix only, not missing context, nonresponse, session correlation or label error, and the
sampling rate alone does not give the real turn prevalence (tool events and Stops are different event units). Other
classes keep their existing inference.

**Provenance and versions.** New identities: projection `cc-transcript-v2`, templates `cc-v2` and `review-v2`, nodes
`cc_tool_category` v2 and `review_recommendation` v2 (descriptions only; action ids unchanged), review facts v2,
label versions above. Report groups and deduplication add `label_version` (a row with none is `unknown`), so the same
observation under two label policies is two rows, never a conflict or a pool. A bake-off manifest records
`semantics` (templates, CC projection, label versions, review facts version, eligibility rule) and, per source, its
effective label frozen at creation (version, choice, status); units carry the same. Resuming a run id whose semantics
differ, including any run created before v3, is refused before any call: use a new run id. A later relabel never
changes a completed run's labels, units, manifest or score; a pre-v3 run (no frozen labels) reports its source labels
as legacy and is never relabeled.

**Unknowns.** How many live legacy commands are recoverable (none before v3 stored a command), how often the request
search succeeds on real transcripts (deadline and 8 MiB bound), and whether any model's agreement improves. The next
real step is an operator one: land, release, `shadow init`, optionally `shadow relabel`, then a new bake-off run id.

## 16. Shadow v3.1 (2026-10-26): briefs that carry the decision's inputs

**Why.** The v3 bake-off (`bko-v3-*-20261025b`) was not a fair test. Providers saw much less than production had.
Review briefs held no code and no task objective, only file names and two 70-byte hunk headers, with requirements
cut at 80 bytes. Claude Code briefs showed only the last four tool calls, at 120/160 bytes each. 387 of 988 decisions
were never shown at all, because a legacy (v1) capture's tail held no user request. Six Jev answers were rejected
because their two-decimal probabilities summed to 0.99. A brief budget of 5000 bytes sat far below every provider's
limit.

**Changes.**
- **review-v3:** adds the task objective (the packet's "Task / original objective"). It lists every changed file with
  its line counts, then the patch code: hunks taken round-robin across files in diff order, each up to 1200 bytes,
  filling what the fixed facts leave of the budget and stating how many were left out. A review whose diff was not
  frozen (oversize at capture) is a `review_diff_unavailable` gap, never a codeless brief.
- **cc-v3:** renders the stored tail in order (user text, assistant text, tool calls with `key=value` inputs, tool
  results), filled newest first within the budget, and notes images attached to a pinned request.
- **Budget-filled sections:** the extent of each depends only on the frozen state and the budget, which are in the
  fingerprint (`BUDGET_FILL`, `BUDGET_MARGIN`). Fixed facts are still never cut: if they don't fit, the brief is
  `brief_over_budget`. Longer fixed excerpts throughout (`EXCERPTS`).
- **`shadow recover-requests`:** proves a legacy capture's latest request from its session transcript. The rule:
  `session_key` names the file; take the records before the first one timestamped after the capture; the latest
  genuine, non-sidechain prompt among them must carry the turn's own `promptId`. Otherwise the decision is refused,
  with the reason recorded. A recovered request is a new state object (`cc_request_recoveries`, migration 5).
  Decisions are never edited. Bake-offs created afterwards render the recovered state and record its hash per unit.
- **Probabilities:** a sum inside two-decimal rounding of the offered actions (0.005 per action) is rescaled to 1, and
  the original sum is kept (`probabilities_rescaled_from`). Anything further off is still invalid. Named in the
  manifest (`probability_rounding`), with `cc_request_recovery`.

**Measured on the store (2026-10-26).** Recovery: 6342 proven, 48 refused (a later prompt was not the turn's own),
8 refused (no prompt id). Pool of 988 sources (`--until 2026-10-14T18:45:51.735Z`): 913 render, 63 empty views,
12 reviews without a diff. Before, 531 rendered. At a 13000-byte budget the largest whole request is 14008 bytes,
under nox4b/clef_flash's 16384.

## Commands

```
buildctl shadow init | status | worker [--drain] | reconcile | report [--thresholds F]
buildctl shadow bakeoff --run-id ID --provider NAME [--provider NAME ...] [--class C ...] [--include-backfill] [--until ISO] [--max-units N] [--plan-only]
buildctl shadow backfill        # read-only import of provable past review/director decisions; prints the inventory
buildctl shadow relabel [--dry-run]   # re-derive Claude Code labels under the current label policies (idempotent)
buildctl shadow recover-requests [--projects-root DIR] [--dry-run]   # prove legacy CC requests from transcripts (idempotent)
buildctl shadow export --out DIR | calibrate --export DIR --out CAL | recommend --export DIR --calibration CAL --thresholds F --budgets F
buildctl shadow capsule --decision ID --shadow-choice C --out DIR | replay --capsule DIR --work DIR [--options F]
buildctl shadow adjudicate --pair ID --severity S --adjudicator NAME | benchmark --fixture F | prune
buildctl shadow hook            # Claude Code hook entry: event JSON on stdin; always exits 0, prints nothing
```

Explicit commands fail loudly (exit 2 with the reason); the automatic production hooks fail open.

## Integration with the review protocol (2026-10-04)

Astra's determination for task t-20261004-c378aacd compared two fixed versions: the accepted shadow candidate
3c32112 (task t-20261002-d6088c73, built on c22ad83) and main through b868873 (69f6ea8 review protocol, 47ee733 source
reader, b868873 handover docs). The shadow design did not need to change; three things did:

- **Merge, keeping main's protocol.** `stages/reviewing.py` is main's version with the shadow hooks re-applied. The
  shadow view is assembled from the same bounded request main records for the call: packet, review ledger, a
  same-request correction and the live recovery direction. Capture still happens before the adapter runs, and the
  production label is still joined only after stamping and validation against the recorded `review_request.json`. A
  replay after a crash keeps the original request, capture, label and finding ids.
- **Correction metadata from the scoped request.** `format_correction` is true only when the call is actually handed
  its own rejected review. A stale task-wide `correction_of` pointer that main discards is recorded as
  `correction_discarded`, never as a correction.
- **Reports split by production prompt template.** `report_rows` carries the stored `template_fingerprint` and
  `summarize` groups on it, so results from old and new review/director prompts are never pooled. A missing
  fingerprint is its own `unknown` group. Calibration already matched templates.

Unchanged: action ids, node questions and versions, provider wire protocols, sidecar and production schemas,
opt-in/off-by-default behavior and every no-authority boundary. Main's first-pass Astra coverage call is an ordinary
captured review (purpose `review_evidence`). Its empty-action/`requires_user` recovery result is never a resume-stage
label, and its protocol stops create no recovery calls to capture. Real model accuracy, harmful-disagreement rates and
M1 performance remain unknown. Building this integration does not land it, release it or enable shadow mode; each of
those is a separate step.
