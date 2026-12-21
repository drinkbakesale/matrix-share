
## Reliable architecture: evidence, coordination and delivery

For every new frozen contract, declare `resource_claims` (`resource`, `mode: read|write`) and `depends_on` task IDs when shared resources or predecessor results are involved. Use stable remote IDs, not session names. File claims use canonical absolute `file:` paths. A private worktree is isolated; a shared Zap draft, database schema, deployment service, or manifest needs an explicit claim. The controller enforces declared worker claims. Arbitrary shell/browser writes outside enrolled adapters are not intercepted by advisory hooks.

Define actual desired behavior and executable positive and negative cases. Required checks need result parsers and expected test IDs. Include packaged-artifact coverage where packaging can omit runtime code. A save/publish acknowledgement does not prove a remote effect: require independent revision-bound readback and the relevant user journey. Missing evidence remains unverified.

Read the `outcome` fields from `buildctl status --json` or `buildctl inbox --json`. State ACCEPTED is an acceptance decision. Quality, delivery and disposition are separate. Owner or automated exceptions never mean that tests passed. Do not say "done", "working", "deployed" or "verified" beyond the recorded evidence.

Use `buildctl delivery enroll` with an explicit repository, dedicated unchecked-out destination branch, environment and check specification; then `delivery enqueue`. The worker serializes integration, checks the exact combined commit and applies that exact commit by compare-and-swap. No default auto-enrollment or inferred deployment authorization. `land --by-user` is an explicitly requested manual exception and bypasses combined checks; never select that option on behalf of the owner.

After two repeated repair causes, carry expected/observed behavior, prior failed approaches and the next distinguishing experiment in the bounded repair packet. Consult the existing diagnosis ledger. Do not reset history, relabel a product defect as an oracle defect, or repeatedly send the same attempt without new evidence. Retrieve large artifacts only as needed; no model-driven status polling.

Remote effects currently have a locally tested revision-aware file adapter. Live services require their own reviewed adapters and enrollment; do not claim this installation verified existing Zapier automations. Project Ruth was excluded from this rollout.
