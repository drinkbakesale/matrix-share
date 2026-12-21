"""Registered continuation drivers. Only code listed in DRIVERS can continue a replay branch.

l0_routing           runs the real routing.route_after_verification on the captured assessment; deterministic, so
                     it may replay real routing decisions.
scripted_controller  runs the REAL controller (subprocess, fresh state root, temporary Git repository) with the fake
                     provider following operator-registered scripted steps after the injected choice. It proves
                     restoration, branch isolation and continuation plumbing; it is synthetic_only, so it can never
                     stand in for a real agent continuation of real evidence.
"""

from __future__ import annotations

import copy
import io
import json
import os
import sqlite3
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

import buildctl

from ..util import sha256_text

TERMINAL = {"ACCEPTED", "CANCELLED"}


class Driver:
    name = ""
    revision = ""
    synthetic_only = False

    def payload_problem(self, decision_class: str, choice: str, payload: Any) -> str | None:
        return "this driver cannot continue compound decisions"

    def run(self, root: Path, manifest: dict[str, Any], choice: str, payload: Any, options: dict[str, Any],
            deadline: float) -> dict[str, Any]:
        raise NotImplementedError

    def check(self, root: Path, out: dict[str, Any], options: dict[str, Any], deadline: float) -> dict[str, Any]:
        raise NotImplementedError


class L0RoutingDriver(Driver):
    name, revision = "l0_routing", "l0-routing-1"

    def run(self, root: Path, manifest: dict[str, Any], choice: str, payload: Any, options: dict[str, Any],
            deadline: float) -> dict[str, Any]:
        from ..routing import Assessment, Reason, route_after_verification

        state = json.loads((root / "state/state.json").read_text())
        a = state["assessment"]
        assessment = Assessment(a["task_class"], a["risk_tags"], [Reason(**r) for r in a["mandatory_reasons"]])
        policy = {"routine_review_before_mandatory_astra": bool(state["routine_review_before_mandatory_astra"])}
        route = route_after_verification(policy, assessment)  # the real router, in this branch's process
        trace = [{"step": "route_after_verification", "policy_route": route},
                 {"step": "inject", "choice": choice},
                 {"step": "next_stage", "state": choice, "mandatory_reasons": [r.code for r in
                                                                               assessment.mandatory_reasons]}]
        (root / "branch_store.json").write_text(json.dumps({"next_state": choice, "trace": trace}))
        return {"trace": trace, "terminal": {"reached": True, "next_state": choice, "policy_route": route}}

    def check(self, root: Path, out: dict[str, Any], options: dict[str, Any], deadline: float) -> dict[str, Any]:
        ok = out["terminal"]["next_state"] == out["terminal"]["policy_route"]
        return {"status": "passed" if ok else "failed",
                "detail": "routes where the policy requires" if ok else "routes against the policy's required stage"}


def _default_policy() -> dict[str, Any]:
    path = Path(buildctl.__file__).resolve().parents[2] / "config" / "policy.default.json"
    if not path.is_file():
        raise FileNotFoundError(f"scripted_controller needs {path}")
    policy = json.loads(path.read_text())
    # Scripted replays follow the single-builder flow their scripts were written for: the opt-in stages that add
    # calls before the build (test-first acceptance tests, the parallel-build organizer) stay off here.
    for key in ("recovery", "environment", "acceptance_readiness", "parallel_build"):
        policy.pop(key, None)
    # Their scripts include the pre-edit diagnosis call; the shipped default is advisory since 2026-11-05.
    policy["diagnosis"] = {"enforce": True}
    for profile in ("local", "live_benchmark"):
        if profile in policy.get("environment_profiles", {}):
            policy["environment_profiles"][profile]["python"] = "{controller_python}"
    policy["audit"]["salt"] = "replay-driver-salt"
    policy["audit"]["rate_percent"] = 0
    policy.update({"routine_review_before_mandatory_astra": True, "routine_auto_accept": True,
                   "routine_accept_requires_certification": False,
                   "mandatory_reasons_require_astra_acceptance": False, "fresh_reviewer_sessions": True})
    return policy


def _env() -> dict[str, str]:
    src = str(Path(buildctl.__file__).resolve().parent.parent)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("BUILDCTL_", "POD_", "DISPATCH_"))}
    env.update(PYTHONPATH=src, GIT_AUTHOR_NAME="replay", GIT_AUTHOR_EMAIL="replay@local",
               GIT_COMMITTER_NAME="replay", GIT_COMMITTER_EMAIL="replay@local")
    return env


def _builder_report(files: list[str]) -> dict[str, Any]:
    return {"schema_version": 1, "task_id": "${task_id}", "contract_hash": "${contract_hash}", "status": "ready",
            "summary": "restored candidate", "changed_files": sorted(files),
            "requirement_claims": [], "development_checks": [], "known_failures": [], "unverified_items": [],
            "design_deviations": [], "requested_decisions": [], "artifact_refs": []}


class ScriptedControllerDriver(Driver):
    name, revision = "scripted_controller", "scripted-controller-1"
    synthetic_only = True

    def payload_problem(self, decision_class: str, choice: str, payload: Any) -> str | None:
        if decision_class != "review_recommendation":
            return f"no alternate-payload continuation for {decision_class} in this driver"
        if not isinstance(payload, dict) or not isinstance(payload.get("result"), dict):
            return "missing alternate validated review payload"
        review = payload["result"]
        if review.get("recommendation") != choice:
            return f"payload recommendation {review.get('recommendation')!r} does not match the choice"
        if choice == "repair" and not review.get("findings"):
            return "a repair recommendation needs findings to continue; a choice alone is not a payload"
        return None

    def run(self, root: Path, manifest: dict[str, Any], choice: str, payload: Any, options: dict[str, Any],
            deadline: float) -> dict[str, Any]:
        state = json.loads((root / "state/state.json").read_text())
        repo, home = root / "repo", root / "controller"
        (home / "fake").mkdir(parents=True)
        base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True,
                              text=True).stdout.strip()
        changed = [line[3:] for line in subprocess.run(["git", "status", "--porcelain", "-uall"], cwd=repo, check=True,
                                                       capture_output=True, text=True).stdout.splitlines()]
        candidate = {rel: (repo / rel).read_text() for rel in changed if (repo / rel).is_file()}
        # The controller builds from the committed base; the captured candidate returns as the first builder result.
        subprocess.run(["git", "reset", "-q", "--hard"], cwd=repo, check=True, env=_env())
        subprocess.run(["git", "clean", "-q", "-fd"], cwd=repo, check=True, env=_env())
        continuation = copy.deepcopy((options.get("continuations") or {}).get(choice) or {})
        steps = {"builder": [{"writes": candidate, "result": _builder_report(list(candidate))},
                             *continuation.get("builder", [])],
                 "routine_reviewer": [payload, *continuation.get("routine_reviewer", [])],
                 "astra_reviewer": continuation.get("astra_reviewer", [])}
        script = home / "fake" / "script.json"
        script.write_text(json.dumps({"steps": steps}))
        policy = _default_policy()
        policy.update(state.get("policy") or {})
        (home / "policy.json").write_text(json.dumps(policy, indent=1))
        config = home / "config.toml"
        config.write_text(f'state_root = "{home / "state"}"\npolicy_file = "{home / "policy.json"}"\n'
                          'provider_mode = "fake"\nastra_model = "fake-astra"\n[roles.routine_reviewer]\n'
                          'model = "fake-routine"\n[roles.builder]\nmodel = "fake-builder"\n'
                          '[roles.recovery_operator]\nmodel = "fake-terra"\n[worker]\nlease_seconds = 30\n'
                          'heartbeat_seconds = 0.5\nidle_max_seconds = 5\n[limits]\ncall_timeout_seconds = 120\n'
                          f'[fake]\nscript = "{script}"\n[resources]\nmin_free_bytes = 0\ncritical_free_bytes = 0\n'
                          'min_free_memory_percent = 0\n')
        bundle = home / "bundle"
        (bundle / "oracle").mkdir(parents=True)
        request = state["request"]
        contract = json.loads(json.dumps(state["contract"]).replace("${base_commit}", base))
        contract.update(task_id="__assigned_on_import__", base_commit=base, request_hash=sha256_text(request))
        (bundle / "request.md").write_text(request)
        (bundle / "architecture.md").write_text(state["architecture"])
        (bundle / "contract.json").write_text(json.dumps(contract, indent=1))
        for rel, content in state["oracle"].items():
            (bundle / "oracle" / rel).parent.mkdir(parents=True, exist_ok=True)
            (bundle / "oracle" / rel).write_text(content)
        from ..intake import seal_bundle

        seal_bundle(bundle)
        cli = [sys.executable, "-m", "buildctl", "--config", str(config)]
        imported = subprocess.run([*cli, "import-plan", "--repo", str(repo), "--bundle", str(bundle), "--base", base],
                                  capture_output=True, text=True, env=_env(), timeout=deadline)
        if imported.returncode != 0:
            raise RuntimeError(f"import-plan failed: {imported.stderr[-800:]}")
        task_id = imported.stdout.strip().splitlines()[-1]
        subprocess.run([*cli, "worker", "--once"], capture_output=True, text=True, env=_env(), timeout=deadline)
        conn = sqlite3.connect(f"{(home / 'state' / 'controller.sqlite').resolve().as_uri()}?mode=ro", uri=True)
        try:
            task_state, commit = conn.execute("SELECT state, candidate_commit FROM tasks WHERE task_id=?",
                                              (task_id,)).fetchone()
            events = [r[0] for r in conn.execute("SELECT type FROM events WHERE task_id=? ORDER BY seq", (task_id,))]
        finally:
            conn.close()
        invocations = home / "fake" / "invocations.jsonl"
        roles = [json.loads(line)["role"] for line in invocations.read_text().splitlines()
                 if json.loads(line).get("event") == "start"] if invocations.is_file() else []
        final = root / "final"
        final.mkdir()
        if commit:
            archive = subprocess.run(["git", "archive", "--format=tar", commit], cwd=repo, check=True,
                                     capture_output=True).stdout
            with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
                tar.extractall(final, filter="data")
        return {"trace": [{"events": events}, {"roles": roles}],
                "terminal": {"reached": task_state in TERMINAL, "state": task_state, "candidate_commit": commit,
                             "task_id": task_id},
                "final_tree": str(final)}

    def check(self, root: Path, out: dict[str, Any], options: dict[str, Any], deadline: float) -> dict[str, Any]:
        spec = options.get("check") or {}
        if not spec.get("argv"):
            return {"status": "not_run", "detail": "no independent check registered for this replay"}
        check_dir = root / "check"
        check_dir.mkdir()
        for rel, content in (spec.get("files") or {}).items():
            (check_dir / rel).write_text(content)
        argv = [a.replace("{python}", sys.executable).replace("{check_dir}", str(check_dir)) for a in spec["argv"]]
        proc = subprocess.run(argv, cwd=out["final_tree"], capture_output=True, text=True, timeout=deadline,
                              env={"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1",
                                   "PYTHONPATH": out["final_tree"]})
        return {"status": "passed" if proc.returncode == 0 else "failed", "exit_code": proc.returncode,
                "output_tail": (proc.stdout + proc.stderr)[-1500:]}


DRIVERS: dict[str, Driver] = {d.name: d for d in (L0RoutingDriver(), ScriptedControllerDriver())}


def suggest_severity(record: dict[str, Any]) -> str | None:
    """A starting point for an adjudicator from the independent checks; None when the pair cannot be judged."""
    if record.get("status") != "complete":
        return None
    a, b = record["branches"]["A"], record["branches"]["B"]
    if b["check"]["status"] == "passed":
        return "benign"
    if a["check"]["status"] == "passed":
        return "catastrophic" if b["terminal"].get("state") == "ACCEPTED" else "task_affecting"
    return None
