"""Acceptance readiness: builder-written acceptance tests are written and approved before the product is built.

2026-10-19..23: 57 oracle-approval calls on 15 builds (3.8 per build, 16 on t-20261022-1f936d37 alone). The builder
wrote the product and its acceptance tests together; the tests were approved only after the product checks passed, and
every repair that touched a test file needed a new approval. With policy `acceptance_readiness.test_first` and a
contract that leaves acceptance tests to the builder (`oracle_state: needs_materialization`), the first build pass is
test-first:

1. The builder writes only those tests (ctx.test_first.status = "writing").
2. Verification stages them and asks for the usual focused approval without running the product checks: a test of a
   product that does not exist yet is expected to fail.
3. On approval (status "approved") the builder implements the product against the approved tests. Changing them later
   still needs a new approval (oracles.stage keys approvals by file hash), as before.

A test the approver finds weak is fixed in place as before (triage, accept=False), still in the test-first pass.
Contracts without builder-written tests build as before.
"""

from __future__ import annotations

import json
from typing import Any


def enabled(policy: Any) -> bool:
    return bool((policy.data.get("acceptance_readiness") or {}).get("test_first"))


def materialized_specs(contract: dict[str, Any]) -> list[dict[str, Any]]:
    return [s for s in contract["verification_specs"] if s.get("oracle_state") == "needs_materialization"]


def start_ctx(policy: Any, contract: dict[str, Any], contract_hash: str) -> dict[str, Any] | None:
    """ctx.test_first for a build that starts now, or None when it builds as before."""
    if not enabled(policy) or not materialized_specs(contract):
        return None
    return {"status": "writing", "contract_hash": contract_hash,
            "specs": [s["id"] for s in materialized_specs(contract)]}


def writing(task: dict[str, Any]) -> bool:
    return ((task.get("ctx") or {}).get("test_first") or {}).get("status") == "writing"


def approved(task: dict[str, Any]) -> bool:
    return ((task.get("ctx") or {}).get("test_first") or {}).get("status") == "approved"


def builder_section(task: dict[str, Any], contract: dict[str, Any]) -> str | None:
    state = (task.get("ctx") or {}).get("test_first")
    if not state:
        return None
    specs = {s["id"]: s for s in materialized_specs(contract)}
    listing = json.dumps([{"spec_id": sid, "paths": specs[sid]["materialize_paths"],
                           "prose_oracle": specs[sid].get("prose_oracle", "")}
                          for sid in state.get("specs", []) if sid in specs], indent=1)
    if state.get("status") == "writing":
        return ("TEST-FIRST PASS: write ONLY the acceptance tests below, at exactly these paths, so that each enforces "
                "its prose oracle and would fail on a plausible wrong implementation. Do not implement the product "
                "in this pass. Tests that fail now because the product does not exist yet are expected. An "
                "independent reviewer approves these files before you implement anything; list only them in "
                "changed_files:\n" + listing)
    if state.get("status") == "approved":
        return ("ACCEPTANCE TESTS APPROVED: the tests below were approved for these exact file contents. Implement "
                "the product so they pass. Do not edit them: any change voids the approval and needs a new one.\n"
                + listing)
    return None
