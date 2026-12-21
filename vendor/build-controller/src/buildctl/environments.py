"""Audited operator restoration of existing verification environments."""

from __future__ import annotations

import copy
from typing import Any

from .controller import DELETE
from .policy import Policy
from .util import BuildctlError, utc_now


def restore(ctrl: Any, task_id: str, profile: str, note: str) -> None:
    task = ctrl.task(task_id)
    if task["state"] != "BLOCKED":
        raise BuildctlError("environment restoration requires a blocked task")
    if not note.strip():
        raise BuildctlError("an operator authorization note is required")
    policy = ctrl.policy(task)
    contract, _, _ = ctrl.contract(task)
    if policy.profile(profile) is None or profile not in {
        spec["environment_profile"] for spec in contract["verification_specs"]
    }:
        raise BuildctlError("profile must already exist in the frozen policy and contract")
    restorations = dict(task["ctx"].get("restored_environments", {}))
    restorations[profile] = {"note": note, "restored_at": utc_now()}
    if not ctrl.transition(task, "BLOCKED", "environment_restored",
                           {"profile": profile, **restorations[profile]},
                           ctx={"restored_environments": restorations,
                                "binding": DELETE, "binding_hash": DELETE}):
        raise BuildctlError("task changed while restoring environment")


def verification_policy(policy: Policy, task: dict[str, Any]) -> Policy:
    """Only runtime availability changes; frozen policy and suite hashes stay intact."""
    data = copy.deepcopy(policy.data)
    for name in task["ctx"].get("restored_environments", {}):
        if name not in data["environment_profiles"]:
            raise BuildctlError(f"restored environment missing from frozen policy: {name}")
        data["environment_profiles"][name]["available"] = True
    return Policy(data)
