# Reliable build architecture — 7 December 2026

User request: build the recommended controller architecture in this session, excluding Project Ruth, using cheaper builders/testers and preserving rollback. Base edf2820a31da5ec4db3ec5ffe8f36339cad26a1e. Existing lesson drafts and notes in the original checkout are preserved. This isolated branch is the implementation.

## Required outcomes
1. Truth: quality (verified / exception / unverified), delivery (candidate / integrated / deployed / observed), disposition (active / superseded / cancelled) are separate. Owner acceptance never manufactures verification; missing candidates cannot be delivered. Evidence binds exact source, contract, environment, checks and destination. Deferred findings require durable successor references.
2. Coordination: canonical resource read/write claims, dependencies, atomic acquisition, expiring leases and monotonically increasing fencing generations. Independent work can progress. All new shared mutations validate claims/revisions immediately before effects. Existing hooks remain advisory; no claim of interception of arbitrary external shell/browser writes.
3. Integration: explicit destination enrollment, serial durable queue, exact combined candidate tested in isolated worktree, destination compare-and-swap, no reconstruction after checks. Worker invokes queue. Missing required checks fail closed. Interrupted operations reconcile actual Git state; no duplicate merge or silently stranded APPLYING state. Revocation/cancellation/staleness prevents mutation.
4. Effects: durable idempotency keys, bounded attempts, expected revision, independent readback and optional journey result; ambiguous writes reconcile before retry; no-op saves/publishes never count as observed. Generic local/file adapter for executable coverage; no Project Ruth or live Zap mutations. External adapters are explicitly enrolled, never implied by a successful click.
5. Repair/efficiency: bounded task capsules and repair history, repeat-cause diagnostic requirement, classified failures, shared provider cooldown/admission, no LLM polling; metrics distinguish known/unknown AI tokens and external operations and report verified delivery yield. Existing configured models remain stable; session implementation uses Luna.
6. Evaluation: local known-good/known-bad historical incident cases including concurrency, real process death around effects/receipts, stale evidence, absent candidate, no-op publish, duplicate writes, combined artifact regression, shared capacity, repeat repair. Tests must exercise public/runtime paths, not just helpers. No production benchmark scans.
7. Rollback: immutable release with current release retained, SQLite-consistent backup, additive schema, transactional release switch with draining, command to restore previous executable/config without restoring stale DB by default; pending work retained and new queue paused on rollback. Document exact scope and limits.

## Implementation and review boundaries
Three disjoint builder lanes, integrated by Astra. Code must use existing Store transactions and BuildctlError conventions. Independent review and full offline tests before activation. No paid plans/quotas/grants altered. No Temporal/API migration; implement durable patterns in existing Python/SQLite runtime. Matrix consumes controller JSON as truth; do not duplicate scheduling in UI.

## Lessons
L-004: resolve Git internals with git rev-parse --git-common-dir / --git-path, never construct repo/.git internals.
L-009: no build wall-clock deadline introduced; only call timeouts / lease expiry / bounded retries; retain existing no_time_limit regression.
