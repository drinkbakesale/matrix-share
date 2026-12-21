
## Reliable architecture outcome display

Display `outcome.quality`, `outcome.delivery`, and `outcome.disposition` from the controller JSON. ACCEPTED alone never means checked, merged, deployed, or observed working. Label owner and machine overrides as exceptions. Missing candidates cannot be delivered. Show queued/failed integration separately from candidate acceptance.

The delivery queue is advanced by workers without model polling. Use its explicit enrollment/enqueue/status/revoke commands; never infer a destination or deployment grant. `land --by-user` bypasses integration checks and is only for an explicit owner instruction. Preserve the failed evidence when forwarding a repair. Use `efficiency metrics` for known/unknown AI usage and external operation counts; missing monetary cost is unknown, not zero.

Rollback is the receipt's preserved `release.py rollback --receipt <directory>`. It keeps the live database and pending work, pauses the new delivery/effect features and restores the old runtime launch paths. Never restore the old database snapshot as an ordinary rollback: it would lose newer work.
