# Hypothesis-driven diagnosis before repair

Task t-20260929-cf5199a2. A repair no longer starts from the first plausible explanation: every open finding a
repair addresses needs a pre-edit diagnosis that the controller has checked, and a repair made without one never
becomes a candidate. The same record, schema and CLI serve the controller and the external Claude harness.

What this enforces is provenance and identity: which evidence was cited, which test the controller itself ran, what
that test printed, which causes it falsified, and that the fix came after all of that. It does not establish that a
diagnosis is causally true. Whether hypotheses are genuinely different mechanisms, whether a level-0 citation really
identifies the cause, and whether a "new" cause_key is a paraphrase of a falsified one remain review judgments.

## 1. The record (schema version 1)

`buildctl diagnosis schema` prints it; `buildctl diagnosis schema --proposal` prints the proposal a diagnostic call
or `submit` takes (`{schema_version: 1, task_id, records: [...]}`, one record per finding). Closed objects: unknown
fields, non-integer levels, duplicate ids and bad statuses are errors.

| field | meaning |
|---|---|
| `schema_version` | 1. Any other value is refused as unsupported (the version is independent of the controller's). |
| `diagnosis_id` | Stable id of this record. |
| `scope` | `task_id`, `subject_id` (the finding, or the recovery episode), `failure_key`, `revision`: a 40-hex commit, or `sha256:<64 hex>` for a controller incident snapshot. Nothing else. |
| `level` | 0, 1 or 2 (below). |
| `observations` | `[{id, summary, evidence: [{path, sha256}]}]`, at least one entry each. Paths are relative to an evidence root: no `..`, no absolute path, no URL, no symlink. |
| `hypotheses` | `[{id, cause_key, statement, supports, falsifies, status}]`. A prediction is `{exit_codes: [...] (at least one), stdout_contains: [...], stderr_contains: [...]}`, all conjunctive, plain substrings (no regex, no code). A `falsifies` prediction must name output (`stdout_contains` or `stderr_contains`): an exit code alone is refused, because a test that crashed in the probe's environment exits nonzero too, and a falsified cause is excluded for good. `status` is supported / falsified / open and is only a claim. |
| `discriminating_test` | `null` or `{argv, timeout_seconds}` (1-600 s). `{python}` and `{scratch}` are the only substitutions. |
| `result` | `null` or `{exit_code, stdout, stderr}`: the author's report, never used as evidence. |
| `diagnosis` | `null` or `{hypothesis_id, summary, evidence_refs}`; `hypothesis_id` is null only at level 0. |
| `exploratory_intervention`, `intervention_reason` | A labelled experiment; the reason is required when true. |

Levels:
- **0** — the cited evidence directly shows the cause (a SyntaxError naming the line). No hypotheses, no test; the
  diagnosis cites observations. The citation is checked mechanically; its directness is a review obligation.
- **1** — 3 to 7 hypotheses with distinct cause_keys, each predicting what would support and what would falsify it,
  and one discriminating test. A confirmed diagnosis names the hypothesis it confirms.
- **2** — the same shape, required once a failure family has failed to converge (section 4).

Three outcomes, never merged: **confirmed** (a diagnosis), **exploratory** (diagnosis null, labelled with a reason:
bounded, never confirmation, never a lesson), **unresolved** (diagnosis null, not exploratory: a valid proposal that
never authorizes anything).

## 2. Two operations: validate is not the gate

`buildctl diagnosis validate FILE` is structural only. It needs no configuration, runs nothing, writes nothing:

```
$ buildctl diagnosis validate record.json
{"schema_version": 1, "valid": true, "validation_scope": "record", "errors": []}      # exit 0
{"schema_version": 1, "valid": false, "validation_scope": "record", "errors": [...]}  # exit 2 (invalid, unreadable, unsupported)
```

A structurally valid record can still cite a wrong hash or a falsified cause. Only the receipt-aware gates grant
anything, and they say so with an explicit boolean:

```
$ buildctl diagnosis evaluate record.json --repo <checkout> --evidence-root <dir> [--ledger falsified.jsonl]
        [--min-level N] [--receipt-out receipt.json]
{"schema_version": 1, "validation_scope": "authorization", "authority": "standalone",
 "patch_allowed": true|false, "decision": "diagnosed"|"exploratory"|null, "kind": "confirmed"|"exploratory"|
 "unresolved"|"invalid", "reason_codes": [...], "errors": [...], "computed_statuses": {...}, "evidence": [...],
 "probe": {...}|null, "revision": "<HEAD>", "receipt": {...}|null}
exit 0 = patch_allowed · 3 = refused · 2 = input unreadable
```

`evaluate` binds to the checkout's HEAD and refuses a dirty checkout (`dirty_baseline`): the diagnosis must precede
the edits. It runs a level 1/2 test itself on a read-only export of HEAD (section 5) and ignores the record's
`status` and `result`. With `--ledger`, causes its probe falsified are appended there and refused from then on for
the same `failure_key`. `buildctl diagnosis verify-receipt receipt.json --record record.json --repo <checkout>
--evidence-root <dir>` answers "may I keep editing": same JSON shape, `patch_allowed` true while HEAD is still the
receipt's revision and the record and cited evidence are unchanged (working-tree edits are what the receipt
authorizes).

Reason codes (stable): `invalid_record`, `unreadable_input`, `evaluation_error`, `scope_task_mismatch`,
`scope_subject_mismatch`, `stale_revision`, `level_too_low`, `evidence_path_unsafe`, `evidence_missing`,
`evidence_escape`, `evidence_symlink`, `evidence_not_indexed`, `evidence_hash_mismatch`, `falsified_cause_reopened`,
`falsified_cause_selected`, `unresolved`, `probe_unavailable`, `probe_incomplete`, `contradictory_prediction`,
`selected_not_supported`, `no_competitor_falsified`, `competitor_also_supported`, `dirty_baseline`,
`receipt_tampered`, `not_a_standalone_receipt`, `record_changed`, `coverage_or_baseline`, `nothing_to_diagnose`,
`not_submittable`.

### Consuming it from the global harness (shadow mode first)

The hook reads `patch_allowed` and `reason_codes` from the CLI; it never copies the schema and never uses
`validate`'s exit status as permission. While shadowing it logs and never blocks; gatelog writes belong to the hook.

```python
import json, subprocess, sys
proc = subprocess.run(["buildctl", "diagnosis", "evaluate", "record.json", "--repo", ".",
                       "--evidence-root", ".claude/diagnosis/evidence", "--ledger", ".claude/diagnosis/falsified.jsonl",
                       "--receipt-out", ".claude/diagnosis/receipt.json"], capture_output=True, text=True)
answer = json.loads(proc.stdout)
with open(".claude/gatelog.jsonl", "a") as log:          # the harness's own log, not this repository's
    log.write(json.dumps({"gate": "diagnosis", "mode": "shadow", "patch_allowed": answer["patch_allowed"],
                          "reason_codes": answer["reason_codes"]}) + "\n")
sys.exit(0)                                              # shadow: never block; enforcing: exit 2 unless patch_allowed
```

This build installs no hook and edits nothing under `~/.claude`; `test_harness_consumer_and_initial_compatibility`
runs exactly this pattern against a temporary repository. Standalone receipts carry `"authority": "standalone"` and
are never accepted as controller task receipts.

## 3. Inside the controller

**Subjects** are the open findings a repair addresses (the builder's own list; follow-ups excluded). A build with no
such findings (an initial build) never meets this module, and the builder report shape is unchanged.

**Diagnose, then patch.** BUILDING keeps its state name and gains a persisted subphase (`ctx.diagnosis.phase`):
- *worker builds*: before any writable builder call, one diagnostic call with the configured builder model, a fresh
  session (never a resumed writable one), the `diagnostic` permission profile (Claude: no shell or web tools; Codex:
  writes only in its own scratch cwd), the pre-fix source exported read-only and the evidence bundle readable. The
  task worktree is not given to it; if the worktree changes anyway, the change is saved to `partial.patch`, the
  baseline restored, and the proposal refused.
- *session builds*: `buildctl build-packet` shows a DIAGNOSIS section (each finding, its family, minimum level,
  falsified causes and evidence index with hashes). The chat runs `buildctl diagnosis submit TASK --file proposal.json`
  on a clean worktree (exit 0 authorized, 3 refused, 2 unreadable; same JSON as `evaluate` plus `subjects` and
  `receipts`).

The controller evaluates every record (section 5) and, only when every finding is covered and authorized, stores one
receipt per finding and moves to *patch* in the same transaction. A refused proposal is a format correction: it
consumes the existing `format_retries` allowance and then takes the existing invalid-output stop or recovery path.
There is no separate diagnosis loop, no grant and no model change.

**The pre-fix baseline** is the worktree HEAD. For a worker whose worktree still holds uncommitted work the
controller kept on purpose (the builder's unlisted new files, which the next repair classifies), the baseline is a
deterministic commit object of exactly that worktree, written without touching the worktree, index or HEAD.

**Evidence** comes from a controller-built, read-only bundle for that baseline: each finding's controller record
(`findings/<id>.json`), the failing check's result, stdout, stderr and report (`verification/<spec>/...`), and the
candidate's diff and manifest (`candidate/...`), hashed into an index. A record may cite its own finding's files and
the shared candidate files. Files a model wrote, another finding's files, other tasks' files and anything outside the
bundle are refused.

**A receipt** binds task, finding, failure family, decision (diagnosed or exploratory), level, record hash, baseline
revision, contract hash, the family's ledger version, the verified evidence and the controller's probe outcome. It is
sealed with its own hash. Delivery (worker or session, before the snapshot) re-checks every finding: a missing,
altered, other-task, stale-baseline, other-contract, too-low-level or superseded receipt refuses the candidate. A
session's edits stay in place (the error says how to set them aside, diagnose and reapply); a worker's are saved and
reset. Delivery marks each receipt `delivered` with the candidate it produced and counts one intervention in its
family. Verification and review then judge the fix as before, and every review of a repaired candidate also gets a
DIAGNOSES BEHIND THIS REPAIR section built from controller records (never the builder's report): each receipt, its
full record, the verified evidence, the controller's probe output and the family's tested and falsified causes, with
citable `diagnosis:<receipt>:record|evidence:<n>|probe_stdout|probe_stderr` references. It states what the controller
checked and what reviewers must still judge: direct level-0 causation, distinct mechanisms and relevant predictions,
paraphrased falsified causes, exploration not credited as confirmation, and uncertainty kept as unverified. Astra's
review template carries the same instruction; the routine reviewer receives it only in that packet section, because
its template is part of its certification fingerprint.

**Recovery** uses the same record (`RECOVERY_PLAN.diagnosis`, `OPERATOR_ACTION.diagnosis`). Its baseline is an
immutable incident snapshot (failure details, episode state, current check results), revision `sha256:<digest>`.
Astra's plan actions and Terra's runbooks run only on an authorized record; a plan that only asks the user, and a Terra
escalation, may carry an unresolved record, which is kept and runs nothing. Runbook authority is unchanged: an
authorized diagnosis never authorizes a runbook the policy does not. `recovery_cycles.diagnosis` keeps a readable
summary; the full record is in `recovery_cycles.diagnosis_json`. Deterministic retries and waits need no diagnosis.

## 4. Failure families, level 2 and falsified causes

A failure family is derived once from what a finding is bound to and stored with the finding
(`diagnosis_subjects`): `spec:<check>` for a failing check, `requirements:<ids>:<kind>` for a review finding (so a
reviewer's renumbering or rewording keeps its history), `recovery:<episode>` for a recovery-cycle finding,
`episode:<incident>` for recovery roles.

- **Level 2** is required once the family has had two delivered interventions without converging, or once the repair
  router's existing same-failure rule fires (written in that routing transition's own transaction). It is stored and
  never lowered: new candidates, grants, cycles, restarts, renumbered findings and the exploration flag do not reset
  it. Inside recovery, the second failed cycle of an episode requires it too.
- **Falsified causes**: a cause_key the controller's own test falsified can never again be open, supported or
  selected in that family, under any hypothesis id, level or exploration flag, and once a family has one, level 0 is
  no longer admitted there. A different family may use the same key.
- The ledger (`diagnosis_ledger`) is append-only: observations, each test's actual outcome hashes, computed statuses
  beside the reported ones, and interventions. It is in the diagnostic prompt and in the packet.

Existing bounds are untouched: builder repairs between reviews, review rounds, the one Astra diagnostic, standing and
explicit grants, recovery cycles and budgets all behave as before, and diagnostic calls are ordinary budgeted calls.

## 5. How a record is judged

1. Structure (as `validate`), then scope: task, finding and baseline must be this repair's; level at least the
   family's minimum.
2. Each cited file must resolve inside the evidence root (no traversal, symlink or escape), be in the index for this
   finding, and match its hash.
3. Falsified causes: none may reappear except as falsified.
4. Unresolved: refused. Exploratory: authorized as exploratory, no test needed.
5. Confirmed at level 1/2: the controller runs the test once, in a sandbox, on the read-only pre-fix export. The
   outcome is incomplete (never evidence) on timeout, cancellation, launch failure, any denied write or network access
   (the process is killed), output over 1 MB, or a changed export. Each hypothesis is recomputed from the actual exit
   code and output: supported, falsified, open, or contradictory (both predictions match: refused). Confirmation needs
   the selected hypothesis supported, at least one competitor falsified by the same run, and no competitor supported.
   A predicted nonzero exit can support a hypothesis; an exit of 0 without the predicted output supports nothing.

**Probe isolation** (`diagnosis_probe.py`): macOS `sandbox-exec` with a profile that kills any process writing outside
its scratch directory or touching the network; RLIMIT_FSIZE bounds any single file at 512 MiB (a disk guard; it used
to equal the 1 MB output cap, which cut a probe's own SQLite store off at 1 MB as a "disk I/O error"), and output over
1 MB makes the run incomplete; the process group is killed on timeout or cancellation; the environment is the
controller's (PATH, LANG, HOME and TMPDIR in scratch, PYTHONPATH with `<export>/src` then the export first, as for
verification). Editing a source file and
reverting it, deleting one, or writing through a symlink into the real checkout cannot happen. Limits: a child process
that attempts a denied write is killed, but its parent may still exit 0 (the write never happens); on a host without
`sandbox-exec` probes do not run at all (`isolation_unavailable`) and level 1/2 records cannot be confirmed there.

**Replay**: probe runs, ledger entries and receipts have ids derived from the diagnostic call and record. Replaying a
completed call reuses its probe outcome and writes nothing twice; a probe that started but recorded no outcome is
marked interrupted, kept, and superseded by an explicit new attempt (`rerun_of`), and is never read as an
observation.

## 6. Lessons

```
buildctl diagnosis export-lesson TASK FINDING --paths 'src/x/**' --rule "..." [--trigger "..."] [--out lesson.json]
```

Exports one object `lessons.load` accepts (id, paths, trigger, rule, example, origin) plus `diagnosis` provenance
(receipt, record hash, level, family, delivered and verified commits, evidence, probe, confirmed hypothesis) and
`falsified_causes`. Refused (exit 3) for: no receipt (an unresolved diagnosis never gets one), a repair never
delivered, an exploratory intervention, a record changed after its receipt, a finding still open, a failing-check
finding whose original failure has no controller run, or no candidate containing the fix whose verification ran every
required check (plus the finding's own check) to a pass: absent, incomplete and failed are named in the refusal. The
positive export records the original failing run and the required checks it passed. The id derives from the receipt, so exporting twice gives the same lesson.
`check_proven` is always false (no check runs here). Nothing is written to any registry; the harness's promote.py or
a person appends it.

## 7. Evidence for this build

`tests/e2e/test_diagnosis_protocol.py` materializes the frozen integration specification (twelve tests, real
repositories, the real controller and store, fake scripted agents; probe execution is only wrapped to count runs).
Each test tallies its subscenarios in `diagnosis_scenarios.jsonl` (under `$BUILDCTL_ARTIFACT_DIR` in a controller
run). On the candidate, counted in the controller's verification environment: positive (must authorize) 39/39,
negative (must refuse, each for its named reason) 84/84, crash-replay 4/4. Level 2 is exercised by routing, in both
modes: a review finding repaired twice without converging is re-raised under a new id (by the Astra diagnostic, or by
the reviewer inside an Astra-directed recovery cycle), keeps its family's level 2, tests and exclusions across a
restart, new candidates, a repair grant and the cycle, and a cause excluded there is authorized in another family. Among them: both recovery roles act on a
valid record (Terra level 0; Astra probe-confirmed and exploratory) and refuse invalid and forged ones; all-open
exploration and escalation fixtures are asserted open before use; lesson export is refused by the post-fix
verification itself (absent, failed original check, failed regression, required check never ran, interrupted). These are counts of protocol enforcement over a finite synthetic set, including sentinel-trace faults
whose expected tokens were written by the test author. They are not a measure of debugging accuracy: no model was
used, no production failures were adjudicated, and whether this protocol makes real debugging better is unknown until
a separately authorized evaluation with adjudicated failures and stated denominators exists.

## 8. Operations

- Database migration 6 is additive (new `diagnosis_*` tables and `recovery_cycles.diagnosis_json`); the previous
  release ignores them. Old text diagnoses stay readable and are never converted into records or receipts; a legacy
  repair in progress simply needs a fresh diagnosis.
- `buildctl status TASK` shows confirmed, exploratory and rejected counts; `buildctl diagnosis status TASK` shows every
  receipt and each family's minimum level and ledger; the task report has a Diagnosis section.
- The fake agent (tests only) logs diagnostic calls as `builder_diagnosis` and, when a script has no diagnosis steps,
  answers with the smallest record the subject's minimum level admits (at level 1/2 it carries the family's falsified
  causes unchanged, as falsified, beside new mechanisms); the controller verifies those like any other.
  `Harness.roles()` lists pipeline roles; `roles(diagnosis=True)` includes the diagnostic calls.
