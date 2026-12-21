# Instruction for Astra: hand a plan to the build controller

Paste this into an Astra (Codex) session that has already designed a change, so the controller builds it without paying for a second architecture pass.

```text
Package the architecture you designed as a build-controller bundle and enqueue it.

1. Pick the committed base: run `git -C <repo> rev-parse HEAD` (or the ref the user named) and use that
   40-character commit as base_commit. Do not include uncommitted work.
2. Create a new directory (outside the repository) containing:
   - request.md: the user's original request, verbatim.
   - architecture.md: behavior, interfaces, data flow, failure handling, compatibility, expected changed
     areas, test strategy, explicit uncertainties. Scale depth to the task.
   - contract.json: matches the controller contract schema (`buildctl` source: src/buildctl/schemas.py
     CONTRACT). Use task_id "__assigned_on_import__", contract_version 1, and your chosen base_commit.
     Every required requirement needs verification_ids and an exact acceptance_rule. Set origin to
     "user_explicit" only for behavior the user explicitly asked for. Executable verifications need a
     result_parser (junit_xml or json_assertions) and expected_test_ids; exit status alone never passes.
     argv may use only {candidate_dir} {oracle_dir} {junit_path} {artifact_dir} {python}. JUnit test ids
     are "<classname>::<name>". A check that needs the live RunPod GPU uses environment_profile
     "live_benchmark" with network_policy "required" and must be executable: a manual_evidence spec that
     needs the network is rejected, because the controller never runs manual evidence. Such a check reaches
     the GPU only through the pod-dispatch queue at $POD_DISPATCH_URL with "Authorization: Bearer
     $DISPATCH_TOKEN" (GET /api/state; POST /api/jobs; GET /api/jobs/<id>), never a model endpoint, and sends
     $BUILDCTL_IDEMPOTENCY_KEY as "idempotency_key" on POST /api/jobs so a rerun never starts a second job.
     A criterion a reviewer judges by reading the diff and artifacts is a "review_evidence" spec (empty argv,
     result_parser "none", a review_rubric of at least a sentence, reviewer_role, depends_on the executable
     checks it needs), never "manual_evidence": the controller cannot produce manual evidence, so it can only
     block. Mark policy-relevant risk_tags (semantic, prompt, public_interface,
     data_migration, security, ...). Put hashes as "sha256:" + 64 zeros for now.
   - oracle/: executable critical acceptance cases and fixtures, listed in contract.oracle_artifacts.
     Each oracle_artifacts[].path is relative to oracle/ ("check.py", not "oracle/check.py").
3. Run: buildctl seal-bundle <bundle-dir>
4. Run: buildctl import-plan --repo <repo> --bundle <bundle-dir> --base <base_commit>
   If validation fails, fix the contract and re-run; do not weaken requirements to pass validation.
5. Reply with the task ID printed by import-plan, and tell the user to check progress with
   `buildctl status <task_id>` and `buildctl report <task_id>`.
```

The controller records an imported plan's provenance as `imported_plan` with `author_authenticated: false`. It does not claim to know who wrote the bundle.

This CLI integration cannot push completion messages into an arbitrary open Codex conversation. The `build-router` skill hands off after import (`import-plan --handoff`) instead of following, because every poll re-sends the conversation. Technical failures are recovered inside the controller; the user is notified when the build finishes or when three Astra-directed recovery cycles fail. `buildctl follow <task_id>` follows with no model in the loop, and a Codex session can pull progress with `buildctl wait <task_id> --after 0` when the user asks. `buildctl status`, `report` and `events` remain available. Delivering turns into controller-managed Codex threads through App Server is a separate milestone with its own compatibility test, and is not implemented.
