"""Prepare a fresh verification checkout's dependencies before any check runs (the PREPARE_ENVIRONMENT step).

A task whose policy has an `environment` block gets reproducible preparation from the project's own committed recipe,
through an immutable content-addressed cache (deps.py). A task frozen under an older policy keeps the behavior it was
planned with: link the repository's installed trees when the lockfiles match, install in the checkout when they differ.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .policy import Policy


@dataclass
class Prepared:
    details: dict[str, Any] = field(default_factory=dict)
    failure: str | None = None
    typed_failure: dict[str, Any] | None = None


def prepare_checkout(ctrl: Any, task: dict[str, Any], policy: Policy, contract: dict[str, Any], repo: Path,
                     checkout: Path, run_dir: Path) -> Prepared:
    if "environment" in policy.data:  # an empty block means the defaults, never the legacy behavior
        from .deps import prepare

        return prepare(ctrl, task, policy, contract, repo, checkout, run_dir)
    return _legacy(policy, contract, repo, checkout, run_dir)


def _legacy(policy: Policy, contract: dict[str, Any], repo: Path, checkout: Path, run_dir: Path) -> Prepared:
    from .verification import run_setup
    from .workspace import link_external_file_dependencies, materialize_dependencies

    dependencies = materialize_dependencies(repo, checkout, policy.data.get("verification_dependency_paths") or [],
                                            policy["dependency_files"])
    setups: dict[str, Any] = {}
    details = {"linked": dependencies, "setup": setups}
    if not dependencies["mismatched"]:
        return Prepared(details)
    # The candidate changed its own dependency files, so the repo's installed tree would verify the wrong thing.
    # Install the candidate's dependencies inside its checkout instead. A `file:` dependency outside the repository
    # resolves to nothing here, and the install refuses the lockfile as out of sync (angles-to-ads @lpl/brand-store).
    dependencies["external"] = link_external_file_dependencies(repo, checkout)
    for name in sorted({s["environment_profile"] for s in contract["verification_specs"]}):
        profile = policy.profile(name)
        if profile is not None and profile["available"]:
            setups[name] = run_setup(name, profile, checkout, run_dir)
    failed = [(n, s) for n, s in setups.items() if s.get("ran") and not s.get("ok")]
    if failed:
        # A lockfile the install command cannot satisfy is a fact about the repository, not about this controller.
        out_of_sync = [n for n, s in failed if "are in sync" in s.get("tail", "") or "EUSAGE" in s.get("tail", "")]
        detail = "; ".join(f"{n}: exit {s.get('exit_code')} "
                           + (f"first error: {s['first_error']}; tail: " if s.get("first_error") else "")
                           + s.get("tail", "")[:400] for n, s in failed)
        if out_of_sync:
            detail += (f". The lockfile in {repo} cannot satisfy this install command: regenerate it there "
                       "(npm install) and commit it, or give the environment profile a setup_argv that "
                       "matches how this project actually installs.")
        return Prepared(details, "installing the candidate's own dependencies in the verification checkout failed: "
                        + detail, {"kind": "environment_setup", "profiles": [n for n, _ in failed]})
    if not any(s.get("ran") for s in setups.values()):
        return Prepared(details, "the verification checkout has no dependencies: " + "; ".join(dependencies["mismatched"])
                        + ". Give the environment profile a setup_argv (for example npm ci), or install the "
                          "candidate's dependencies in the repository.",
                        {"kind": "environment_setup", "profiles": sorted(setups)})
    return Prepared(details)
