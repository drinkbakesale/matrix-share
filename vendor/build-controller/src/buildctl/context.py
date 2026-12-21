"""Intake context: what a short request refers to, preserved before any architecture call is spent.

"continue" plus a project path cannot be planned: the planner asks what to continue, and another fresh planner cannot
recover a proposal nobody saved. A request therefore travels with a context manifest (the referenced proposal, the
parent task and its branch, the selected base, decisions already made, standing assumptions). A request too thin to
plan and without context is refused at submit, where the operator can still supply it. Named commits must agree with
the base actually built from; HEAD is never used silently when the request names a different commit.
"""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

from .util import BuildctlError, atomic_write_json, read_json, sha256_file

_REFERENTIAL = re.compile(r"(?i)\b(continue|proceed|resume|go ahead|carry on|same as|as discussed|as planned|"
                          r"the plan|the proposal|do it|keep going)\b")
_BOILERPLATE = re.compile(r"(?i)^\s*(you are authori[sz]ed|authori[sz]ation|project:|repo:|path:|/\S+$)")
_COMMIT = re.compile(r"\b[0-9a-f]{7,40}\b")
MANIFEST_KEYS = {"referenced_proposals", "selected_base", "parent_task", "decisions", "assumptions", "source_links"}


def thin(request: str) -> bool:
    """A request whose only substance is a reference to earlier work."""
    body = [line for line in request.splitlines() if line.strip() and not _BOILERPLATE.match(line)]
    words = re.findall(r"[A-Za-z0-9_'-]+", " ".join(body))
    return bool(_REFERENTIAL.search(" ".join(body))) and len(words) <= 8


def load_manifest(path: str | None) -> dict[str, Any]:
    if not path:
        return {}
    try:
        data = read_json(path)
    except (OSError, ValueError) as exc:
        raise BuildctlError(f"cannot read context file {path}: {exc}") from exc
    if not isinstance(data, dict) or set(data) - MANIFEST_KEYS:
        raise BuildctlError(f"context file must be a JSON object with keys from {sorted(MANIFEST_KEYS)}")
    for proposal in data.get("referenced_proposals") or []:
        if not Path(str(proposal)).expanduser().is_file():
            raise BuildctlError(f"referenced proposal {proposal} does not exist")
    return data


def resolve(ctrl: Any, repo: Path, request: str, base: str | None, manifest: dict[str, Any],
            parent_id: str | None) -> tuple[str | None, dict[str, Any]]:
    """Validate the request's context and choose the base ref. Returns (base ref or None for HEAD, context)."""
    from .workspace import resolve_commit

    parent_id = parent_id or manifest.get("parent_task")
    parent = ctrl.task(parent_id) if parent_id else None
    if parent is not None and Path(parent["repo_path"]) != repo:
        raise BuildctlError(f"parent task {parent_id} built {parent['repo_path']}, not {repo}")
    if thin(request) and not (manifest.get("referenced_proposals") or parent):
        raise BuildctlError("the request only refers to earlier work ('" + request.strip()[:80] + "'). Pass --parent "
                            "TASK or --context-file naming the proposal it continues, so the planner is not left to "
                            "guess.")
    selected = (manifest.get("selected_base") or {}).get("ref")
    if base and selected and resolve_commit(repo, base) != resolve_commit(repo, selected):
        raise BuildctlError(f"--base {base} and the context's selected base {selected} are different commits")
    chosen = base or selected or (parent["candidate_commit"] if parent and parent["candidate_commit"] else None)
    named = []
    for token in sorted(set(_COMMIT.findall(request))):
        try:
            named.append(resolve_commit(repo, token))
        except BuildctlError:
            continue
    if named and resolve_commit(repo, chosen or "HEAD") not in named:
        raise BuildctlError(f"the request names commit(s) {sorted(named)} but the build would start from "
                            f"{chosen or 'HEAD'}; pass --base naming the commit to build from")
    context = {**manifest, "parent_task": parent_id,
               "parent": {"branch": parent["branch"], "candidate_commit": parent["candidate_commit"],
                          "state": parent["state"], "base_commit": parent["base_commit"]} if parent else None}
    return chosen, context


def persist(ctrl: Any, task_root: Path, context: dict[str, Any]) -> None:
    """Copy referenced proposals into the task (with hashes) and record the manifest beside request.md."""
    if not any(context.get(k) for k in MANIFEST_KEYS):
        return
    copies = []
    for index, proposal in enumerate(context.get("referenced_proposals") or []):
        source = Path(str(proposal)).expanduser()
        target = task_root / "context" / f"{index:02d}-{source.name}"
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        copies.append({"source": str(source), "copy": str(target), "sha256": sha256_file(target)})
    atomic_write_json(task_root / "context.json", {**context, "proposal_copies": copies})


def planner_text(ctrl: Any, task_root: Path) -> str | None:
    path = task_root / "context.json"
    if not path.is_file():
        return None
    context = json.loads(path.read_text(encoding="utf-8"))
    parts = ["CONTEXT MANIFEST (preserved at submit; the request refers to this work):",
             json.dumps({k: v for k, v in context.items() if k != "proposal_copies"}, indent=1)]
    parent_id = context.get("parent_task")
    if parent_id:
        parent_root = ctrl.paths(parent_id).root
        request = parent_root / "request.md"
        if request.is_file():
            parts.append(f"PARENT TASK {parent_id} REQUEST:\n" + request.read_text(encoding="utf-8")[:6000])
    for copy in context.get("proposal_copies") or []:
        parts.append(f"REFERENCED PROPOSAL {copy['source']} ({copy['sha256']}):\n"
                     + Path(copy["copy"]).read_text(encoding="utf-8", errors="replace")[:20000])
    return "\n\n".join(parts)
