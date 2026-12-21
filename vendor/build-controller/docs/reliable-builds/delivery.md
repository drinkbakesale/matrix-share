# Reliable delivery

Delivery is a separate durable lifecycle from quality acceptance. A task must have an accepted candidate commit and an active enrollment before it can enter the serial queue. Enrollment names the repository, destination ref, destination kind, environment identity, and every executable check. An empty or missing check list fails closed.

The queue records the candidate, frozen contract hash, destination identity, environment identity, and plan hash. A worker tick claims at most one record, creates a controller owned detached worktree, merges the pinned candidate once, and runs the enrolled checks against that exact combined commit. The resulting integration SHA is written to the operation journal before application. Application holds an OS lock and uses `git update-ref <ref> <new> <expected-old>`; it never reconstructs a merge after checks.

The operation and receipt make restart reconciliation possible. A destination that moved causes a durable failure. Cancellation, revocation, stale candidates, missing candidates, failed checks, merge conflicts, and missing frozen contracts are durable failures and do not retry forever. Dirty human worktrees are preserved because delivery only uses detached controller worktrees and ref updates; no checkout reset, stash, or cleanup is performed.

The local branch adapter is intentionally narrow. Remote pull requests, deployments, and external publish systems need separate enrolled adapters with their own idempotency and readback receipts. The legacy `land` path remains available while migration is wired by the controller; it should report that it is a manual compatibility path when used.
