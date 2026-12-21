"""Scoped authorization decisions: which existing user authorization covers which action, with what bounds.

A blanket "you are authorized, proceed" answer used to be pasted into any Astra question, including structural ones.
Here an action runs only when an entry in the policy's `recovery.authorizations` names its capability, every target it
touches, and bounds it stays within. Each decision (granted or refused) is recorded with the action. Read-only
observation needs no authorization. Nothing here can authorize a change to what the user asked for.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from .util import glob_match

OBSERVE = "observe"
# Capabilities no standing authorization can confer: they change the user's requirements or spend new money.
NEVER_STANDING = {"requirement_change", "new_purchase", "secret_creation"}


@dataclass
class Decision:
    authorized: bool
    capability: str
    targets: list[str]
    authorization_id: str | None = None
    granted_by: str | None = None
    bounds: dict[str, Any] = field(default_factory=dict)
    reason: str = ""

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def decide(policy: Any, capability: str, targets: list[str], uses_so_far: int = 0) -> Decision:
    if capability == OBSERVE:
        return Decision(True, capability, targets, reason="read-only observation needs no authorization")
    if capability in NEVER_STANDING:
        return Decision(False, capability, targets, reason=f"{capability} is never covered by a standing authorization")
    entries = (policy.data.get("recovery") or {}).get("authorizations") or []
    for entry in entries:
        if entry["capability"] != capability:
            continue
        uncovered = [t for t in targets if not any(glob_match(t, allowed) for allowed in entry["targets"])]
        if uncovered:
            continue
        bounds = entry.get("bounds") or {}
        limit = bounds.get("max_uses_per_task")
        if limit is not None and uses_so_far >= int(limit):
            return Decision(False, capability, targets, entry["id"], entry["granted_by"], bounds,
                            f"authorization {entry['id']} allows {limit} use(s) per task; {uses_so_far} used")
        return Decision(True, capability, targets, entry["id"], entry["granted_by"], bounds,
                        f"covered by authorization {entry['id']} ({entry.get('note', '')})".strip())
    return Decision(False, capability, targets,
                    reason=f"no standing authorization covers {capability} on {targets}; the action is not executed")
