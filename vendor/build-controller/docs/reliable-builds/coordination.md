# Coordination and external effects

Tasks declare canonical resource claims (`read` or `write`) and dependencies before worker admission. Claims are
sorted by resource and duplicate claims collapse to the strongest mode. Admission takes one SQLite immediate
transaction, checks every dependency and resource, and creates an expiring lease for every claim; one conflicting
claim rejects the entire admission. Each resource has a durable monotonically increasing fencing generation. A
renewal or mutation must present the live lease and generation; expired or superseded leases are rejected.

An empty claim list preserves the existing isolated-task behavior. Shared mutations must declare a write claim. Claims
are coordination metadata and do not intercept arbitrary shell or browser writes.

Effects are recorded before the remote call by idempotency key and parameter hash. Reusing a key with different
parameters fails. After every call, the runner performs an independent readback and compares requested semantic state;
an acknowledgement alone never produces `observed`. If a process dies after mutation and before the receipt, replay
reads the remote state first and avoids a duplicate mutation. Attempts are bounded, and an ambiguous failure is
reconciled before retry. `effect_applied_unverified` and `reconciliation_required` remain distinct from `observed`; a no-op existing
state is recorded as `no_op` and is not counted as an observed effect.

`LocalFileAdapter` is an executable, revision-aware JSON adapter for CLI and tests. It is deliberately generic and
does not enroll or mutate Zap, Project Ruth, or any live external system. A separate journey verifier can be passed
to `effects.run` when semantic state needs checks beyond the adapter's readback.
