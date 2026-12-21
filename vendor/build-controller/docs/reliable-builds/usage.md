# Reliable build delivery usage

Quality acceptance and delivery are separate. A task can be accepted with a candidate commit while its delivery remains queued, failed, or cancelled. Acceptance records a decision; it does not turn missing or failed checks into verification evidence.

Enroll a local destination with an explicit dedicated branch and a checks JSON file:

```sh
buildctl delivery enroll \
  --repo /path/to/project \
  --destination-ref refs/heads/integrated \
  --checks-json checks.json \
  --environment local
buildctl delivery enqueue TASK_ID --enrollment-id ENROLLMENT_ID
```

The destination branch must not be checked out in a human or linked worktree. This lets the worker update the ref with compare and swap while preserving the user’s working files. The worker processes the durable queue automatically; `buildctl delivery tick` runs one bounded queue operation for diagnostics or a controlled worker loop. Use `buildctl delivery status TASK_ID` to inspect the delivery state and receipt.

Each enrolled check declares an executable command, a result parser (`junit_xml` or `json_assertions`), expected test IDs, and any required report artifacts. The controller also runs the required executable checks from the frozen task contract against the exact combined candidate and destination result. A zero exit code without a declared report is not sufficient evidence. Checks that mutate the prepared artifact, alter its environment, or fail to produce their report fail delivery before the destination ref changes.

The quality report distinguishes verified evidence, owner or automated exceptions, and unverified work. Delivery separately reports candidate, integrated, deployed, and observed states. Local Git integration currently reaches `integrated`; it does not imply deployed or observed behavior.

The normal `land` command requires an enrolled delivery. `land --by-user` is the explicit manual compatibility exception and keeps the existing dirty-file safety checks; it records that the queue was bypassed. `delivery revoke ENROLLMENT_ID` prevents queued work from applying, and `delivery cancel DELIVERY_ID` cancels pending delivery.

The controller coordinates its own recorded mutations. Existing hooks remain advisory and do not intercept arbitrary shell, browser, or editor writes. There is no live Zap adapter or Project Ruth integration in this release. External destinations require their own explicit enrollment, idempotency key, expected revision, and readback receipt before they can be supported.

Inspect outcomes with `buildctl outcomes status TASK_ID`. Preserve follow-up links with
`buildctl outcomes link-finding SOURCE_TASK SOURCE_FINDING TARGET_TASK TARGET_FINDING --reason "why"`.
Both findings must exist; cycles are rejected. Linking never closes or waives the source finding.

Provider failures share a durable cooldown across roles/models using the same provider account.
Waiting work spends no model call and wakes through the existing worker scheduler. The current
installation uses one account identity per provider; separate account configurations need separate
identity routing before they can have independent cooldowns. AI token counts distinguish missing usage
from zero; external operation attempts are separate and do not estimate storage/billing units.
