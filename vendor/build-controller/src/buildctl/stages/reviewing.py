"""REVIEWING and ASTRA_REVIEWING: compact evidence packet, read-only snapshot, validated review."""

from __future__ import annotations

import json
import os
import shlex
import shutil
import sys
import threading
from pathlib import Path
from typing import Any

from .. import cite
from ..calls import Prepared, run_agent
from ..evidence import build_index, build_packet, requirement_status_map
from ..identity import stamp
from ..prompts import CITATION_RULES, render
from ..review import apply_materiality, late_discoveries, location_file, validate_review
from ..schemas import review_request_schema
from ..shadow.capture import exclude as shadow_exclude
from ..shadow.capture import observe as shadow_observe
from ..store import add_event
from ..util import BuildctlError, atomic_write_json, atomic_write_text, read_json, tree_hash, utc_now
from ..workspace import export_commit, git_text, remove_tree, set_read_only, worktree_matches
from .. import triage
from ..controller import DELETE
from .amendments import bundle_errors
from .assess import verification_results
from .common import check_call, format_retry
from .review_outcomes import apply_astra, apply_oracle_review, apply_routine


def handle_reviewing(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    _review(ctrl, task, cancel_event, "routine_reviewer")


def handle_astra_reviewing(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event) -> None:
    _review(ctrl, task, cancel_event, "astra_reviewer")


def expected_review_evidence(contract: dict[str, Any], role: str, results: dict[str, dict[str, Any]]) -> set[str]:
    """Review evidence this reviewer produces: its own assignments; Astra also covers routine assignments not yet
    satisfied on this binding (it reviews after the routine reviewer, never before)."""
    expected = set()
    for spec in contract["verification_specs"]:
        if spec["kind"] != "review_evidence":
            continue
        if spec["reviewer_role"] == role or (role == "astra_reviewer"
                                             and results.get(spec["id"], {}).get("status") != "passed"):
            expected.add(spec["id"])
    return expected


def evidence_request_text(contract: dict[str, Any], expected: set[str], results: dict[str, dict[str, Any]],
                          oracles: dict[str, dict[str, Any]], oracle_approval: bool = False) -> str:
    specs = {s["id"]: s for s in contract["verification_specs"]}
    lines = ["EVIDENCE YOU PRODUCE IN THIS REVIEW (one evidence_assessments entry each; leave the list empty when "
             "nothing is listed):"]
    for sid in sorted(expected):
        spec = specs[sid]
        deps = {d: results.get(d, {}).get("status", "not_run") for d in spec.get("depends_on", [])}
        lines.append(f"- review_evidence {sid} (requirements {spec['requirement_ids']}; prerequisite evidence {deps})."
                     f" This is a judgement you write in this answer, not a check anyone runs. Rubric:\n"
                     f"{spec['review_rubric']}")
    for sid, pending in sorted(oracles.items()):
        spec = specs[sid]
        lines.append(f"- oracle {sid}: files_hash {pending['files_hash']}; files {spec['materialize_paths']} (evidence "
                     f"refs oracle:{sid}:<path>). Approve (satisfied) only if these tests would fail for an "
                     f"implementation violating this prose oracle:\n{spec['prose_oracle']}")
    if len(lines) == 1:
        lines.append("- none")
    elsewhere = sorted((s["id"], s["reviewer_role"]) for s in contract["verification_specs"]
                       if s["kind"] == "review_evidence" and s["id"] not in expected
                       and results.get(s["id"], {}).get("status") != "passed")  # only judgements still to come
    if elsewhere and not oracle_approval:
        # Review evidence is one reviewer's written judgement, and each reviewer saw only its own. On
        # t-20261005-36c5d106 Astra asked the builder to "run the required V-integrity verification through the
        # controller" (finding A1-3) and the routine reviewer then held two requirements at defect because "the
        # contract-required controller V-integrity evidence remains absent": a judgement Astra itself was to write,
        # which no build, repair or controller run can produce.
        named = ", ".join(f"{sid} ({role.replace('_', ' ')})" for sid, role in elsewhere)
        lines.append(f"ASSESSED BY ANOTHER REVIEWER, NOT IN THIS REVIEW: {named}. Each is a judgement that reviewer "
                     "writes in its own review; the controller routes the build to it. It is not a check the builder "
                     "or the controller can run, so its absence here is not a defect: do not mark a requirement "
                     "defect for it, do not keep or raise a finding that asks for it, and do not tell the builder to "
                     "\"run\" or \"attach\" it (wrong: \"Run the required V-integrity verification through the "
                     "controller\"). Judge each requirement on the evidence you do have.")
    unstaged = sorted(s["id"] for s in contract["verification_specs"]
                      if s["oracle_state"] == "needs_materialization" and s["id"] not in oracles)
    if unstaged:
        # The routing reasons in the packet say "<spec> oracle not yet approved" for every such spec, and nothing said
        # that is not a request: on t-20261013-7fcd39c6 Astra returned an oracle entry for V-routes and V-live in both
        # fresh design_question answers, and each review was refused for it.
        lines.append(f"NOT REQUESTED: an oracle entry for {', '.join(unstaged)}. No test files for "
                     f"{'it' if len(unstaged) == 1 else 'them'} are staged for approval in this review, so an entry "
                     "with subject \"oracle\" naming one is refused. A routing reason reading \"oracle not yet "
                     "approved\" describes the build; it does not ask you to approve anything. What you observe about "
                     "an unfinished or unapproved test goes in findings or unverified_items.")
    return "\n".join(lines)


def carried_files(root: Path) -> tuple[list[str], list[str]]:
    """(regular files, symbolic links) under a rejected answer's output directory, as sorted relative paths. Nothing
    is reached through a link: a linked directory is named once and not entered."""
    files, links = [], []
    for current, dirs, names in os.walk(root):  # os.walk does not enter linked directories
        here = Path(current)
        for name in [*dirs, *names]:
            path = here / name
            if path.is_symlink():
                links.append(str(path.relative_to(root)))
            elif path.is_file():
                files.append(str(path.relative_to(root)))
    return sorted(files), sorted(links)


def settled_requirements(ctrl: Any, task: dict[str, Any], role: str, contract_hash: str,
                         commit: str) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Requirements whose latest verdict by this role, under this contract, is `verified`, each with the files changed
    between that candidate and this one. A later verdict (defect, unverified) un-settles the requirement.

    Returns (settled, problems). When the diff cannot be computed (a candidate commit no longer reachable), the
    requirement is left unsettled - the ratchet is off for it, never the review - and the problem is reported."""
    latest: dict[str, dict[str, Any]] = {}
    for row in ctrl.store.query("SELECT requirement_id, status, candidate_commit FROM requirement_verdicts "
                                "WHERE task_id=? AND role=? AND contract_hash=? ORDER BY created_at, rowid",
                                (task["task_id"], role, contract_hash)):
        latest[row["requirement_id"]] = row
    changed_since: dict[str, set[str] | None] = {}
    settled, problems = {}, []
    for rid, row in latest.items():
        if row["status"] != "verified":
            continue
        since = row["candidate_commit"]
        if since not in changed_since:
            if since == commit:
                changed_since[since] = set()
            else:
                try:
                    changed_since[since] = set(git_text(["diff", "--name-only", since, commit],
                                                        Path(task["repo_path"])).splitlines())
                except BuildctlError as exc:
                    changed_since[since] = None
                    problems.append(f"cannot diff {since[:12]}..{commit[:12]}: {str(exc)[:300]}")
        if changed_since[since] is not None:
            settled[rid] = {"commit": since, "changed": changed_since[since]}
    return settled, problems


def adjudicated_findings(ctrl: Any, task: dict[str, Any], role: str, commit: str) -> dict[str, dict[str, Any]]:
    """Findings this role itself declared resolved and that are still resolved: id -> requirements, cited files, the
    candidate it was resolved at, and whether any of those files changed since. Another role's resolution is not this
    role's decision, so it never limits what this role may report."""
    mine: set[str] = set()
    for row in ctrl.store.query("SELECT result_path FROM reviews WHERE task_id=? AND role=? AND valid=1 "
                                "ORDER BY created_at, rowid", (task["task_id"], role)):
        path = Path(row["result_path"] or "")
        if path.is_file():
            parsed = json.loads(path.read_text(encoding="utf-8")).get("parsed") or {}
            mine.update(parsed.get("resolved_finding_ids") or [])
    out: dict[str, dict[str, Any]] = {}
    for row in ctrl.store.query("SELECT finding_id, body_json, last_candidate FROM findings WHERE task_id=? "
                                "AND status='resolved' ORDER BY finding_id", (task["task_id"],)):
        if row["finding_id"] not in mine or not row["last_candidate"]:
            continue
        body = json.loads(row["body_json"])
        files = sorted({location_file(loc) for loc in body.get("source_locations") or []})
        try:
            changed = bool(files) and row["last_candidate"] != commit and bool(set(files) & set(git_text(
                ["diff", "--name-only", row["last_candidate"], commit], Path(task["repo_path"])).splitlines()))
        except BuildctlError:
            continue  # cannot tell what changed since: this finding limits nothing
        out[row["finding_id"]] = {"requirement_ids": body.get("requirement_ids") or [], "files": files,
                                  "commit": row["last_candidate"], "changed": changed}
    return out


def ledger_text(settled: dict[str, dict[str, Any]], adjudicated: dict[str, dict[str, Any]], role: str) -> str:
    """What this reviewer role already decided on this task, for a session that remembers nothing. The convergence
    rule used to be applied only after the reviewer answered, against history it had never been shown."""
    lines = [f"REVIEW LEDGER (controller records of earlier {role} reviews under this contract; you have no memory of "
             "them). A verified requirement whose files have not changed needs no new investigation unless you find "
             "evidence of a critical or major defect: report only those, with evidence, on unchanged code. Do not "
             "raise again a finding you resolved unless something it cites changed or you have evidence it did not "
             "cover."]
    for rid, row in sorted(settled.items()):
        changed = sorted(row["changed"])
        lines.append(f"- {rid}: verified at {row['commit'][:12]}; changed since: "
                     + (", ".join(changed[:30]) + (f" (+{len(changed) - 30} more)" if len(changed) > 30 else "")
                        if changed else "nothing"))
    for fid, row in sorted(adjudicated.items()):
        lines.append(f"- finding {fid} ({', '.join(row['requirement_ids']) or 'no requirement'}; "
                     f"{', '.join(row['files'][:10]) or 'no location'}): you resolved it at {row['commit'][:12]}; "
                     + ("its files changed since" if row["changed"] else "nothing it cites changed since"))
    if len(lines) == 1:
        lines.append("- no earlier decisions: this is your first valid review of this task under this contract")
    return "\n".join(lines)


def correction_context(ctrl: Any, task: dict[str, Any], role: str, purpose: str, commit: str) -> dict[str, Any]:
    """The rejected review this call corrects, only when it is the same request: same role, purpose, candidate and
    binding. `correction_of` is task-wide state, and it outlived the request it belonged to: on t-20261002-d6088c73 a
    routine review (call-b26fd06a0b2e) was handed Astra's rejected oracle review of another candidate as "your
    previous review", answered that one, and failed on 8 missing rows and 2 unknown finding ids.

    Returns {"previous", "errors"} to show, or {"discarded": reason} when a correction was pending for another request,
    or {} when none is pending. The rejection reasons come from that review's own record, never from a separate key
    that can be cleared independently."""
    prior = task["ctx"].get("correction_of")
    if not prior:
        return {}
    row = ctrl.store.one("SELECT role, purpose, candidate_commit, binding_hash, valid, invalid_reasons_json FROM "
                         "reviews WHERE task_id=? AND result_path=?", (task["task_id"], str(prior)))
    if row is None or not Path(prior).is_file():
        return {"discarded": "no review record for the pending correction"}
    mismatched = [name for name, had, now in (
        ("role", row["role"], role), ("purpose", row["purpose"], purpose),
        ("candidate", row["candidate_commit"], commit),
        ("binding", row["binding_hash"], task["ctx"].get("binding_hash"))) if had != now]
    if mismatched or row["valid"]:
        return {"discarded": "the rejected review was for another request (" + ", ".join(
            mismatched or ["already valid"]) + ")"}
    return {"previous": json.loads(Path(prior).read_text(encoding="utf-8")).get("parsed"),
            "errors": json.loads(row["invalid_reasons_json"])}


def recovery_direction(ctrl: Any, task: dict[str, Any], kinds: set[str]) -> dict[str, Any] | None:
    """Astra's instructions for the recovery cycle now executing, when they include an action for this stage.
    `recovery_plan.execute` stored them, but only planning read them: on t-20261002-d6088c73 the director twice told
    the reviewer how to cite a 111-line file and neither review call was shown it. Guidance from a cycle that has
    closed is not delivered."""
    guidance = task["ctx"].get("recovery_guidance")
    if not guidance:
        return None
    from .. import episodes as eps

    cycle = eps.live_cycle(ctrl.store.conn(), guidance["episode_id"])
    if cycle is None or cycle["ordinal"] != guidance["cycle"] or cycle["status"] != eps.EXECUTING:
        return None
    actions = [a for a in guidance["actions"] if a["kind"] in kinds]
    return {**guidance, "actions": actions} if actions else None


def direction_text(guidance: dict[str, Any]) -> str:
    return (f"RECOVERY DIRECTION (Astra, recovery cycle {guidance['cycle']}; follow it): {guidance['approach']}\n"
            + "\n".join(f"- {a['kind']}: {a['instruction']}" for a in guidance["actions"]))


def review_brief_facts(task: dict[str, Any], role: str, purpose: str, contract: dict[str, Any],
                       results: dict[str, dict[str, Any]], cdir: Path, builder_report: dict[str, Any] | None,
                       open_finding_rows: list[dict[str, Any]], routine_output: str | None,
                       request_record: dict[str, Any], correction: dict[str, Any]) -> dict[str, Any]:
    """Structured pre-decision facts for the shadow brief (shadow/briefs.py), computed when this call is prepared
    from what the reviewer is given. Frozen with the first capture of the call: a replay after a crash reuses that
    capture and never recomputes the round or anything else from later database state (lesson L-003). Telemetry
    only; nothing here feeds the production review.

    Version 2 (shadow v3) adds, per verification spec of the contract, its kind, prerequisites and reviewer role; the
    checks THIS review is asked to assess (production's own `expected_review_evidence`) and those waiting only on them
    (`briefs.review_deferrals`); bounded, redacted failure excerpts from the verification results the reviewer is given;
    and the changed files with their hunk headers from the candidate's diff."""
    from ..shadow.briefs import diff_stat, diff_summary, failure_excerpts, review_deferrals

    diff_path = cdir / "diff.patch"
    routine = None
    if routine_output:
        try:
            parsed = json.loads(routine_output)
            routine = parsed.get("recommendation") if isinstance(parsed, dict) else None
        except ValueError:
            routine = None
    direction = request_record.get("recovery_direction")
    specs = [s for s in contract.get("verification_specs") or [] if isinstance(s, dict) and "id" in s]
    own = expected_review_evidence(contract, role, results)
    awaiting, deferred = review_deferrals(specs, own, results)
    checks = []
    for spec in sorted(specs, key=lambda s: s["id"]):
        r = results.get(spec["id"])
        checks.append({"id": spec["id"], "status": r["status"] if r else "not_run",
                       "failure_class": r.get("failure_class") if r else None,
                       "detail": str(r.get("detail"))[:500] if r else None,
                       "failed": list(r.get("failed_test_ids") or [])[:20] if r else [],
                       "kind": spec.get("kind"), "depends_on": list(spec.get("depends_on") or []),
                       "reviewer_role": spec.get("reviewer_role"), **failure_excerpts(r)})
    for vid, r in sorted(results.items()):  # a result without a spec in this contract: shown as recorded
        if vid not in {s["id"] for s in specs}:
            checks.append({"id": vid, "status": r["status"], "failure_class": r.get("failure_class"),
                           "detail": str(r.get("detail"))[:500], "failed": list(r.get("failed_test_ids") or [])[:20],
                           "kind": None, "depends_on": None, "reviewer_role": None, **failure_excerpts(r)})
    patch = diff_path.read_text(encoding="utf-8", errors="replace") if diff_path.is_file() else None
    return {"version": 2, "source": "capture", "role": role, "purpose": purpose,
            "requirements": [{k: r[k] for k in ("id", "criticality", "behavior", "verification_status")}
                             for r in requirement_status_map(contract, results)],
            "checks": checks,
            "awaiting_this_review": sorted(awaiting), "deferred_to_this_review": sorted(deferred),
            "diff": diff_stat(patch) if patch is not None else None,
            "diff_files": diff_summary(patch) if patch is not None else None,
            "findings": [{"id": r["finding_id"], "severity": r["severity"], "kind": r["kind"],
                          "corrective_action": (r.get("body") or {}).get("corrective_action")}
                         for r in open_finding_rows],
            "repair_round": task.get("review_repair_rounds") if isinstance(task.get("review_repair_rounds"), int)
            else None,
            "builder_status": (builder_report or {}).get("status"), "routine_recommendation": routine,
            "recovery_direction": direction.get("approach") if isinstance(direction, dict) else None,
            "correction": "previous" in correction}


def review_shadow_spec(task: dict[str, Any], role: str, purpose: str, binding: dict[str, Any], vrow: dict[str, Any],
                       request_text: str, packet: str, extra: list[str], snapshot_hash: str, cdir: Path,
                       report_file: Path | None, index_rows: list[dict[str, Any]], outstanding: list[str],
                       request_record: dict[str, Any], correction: dict[str, Any],
                       brief_facts: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """The review_recommendation node's pre-decision input: exactly the bounded request this call is given (packet,
    carry-over including the ledger, a same-request correction and live recovery direction), copied at capture time,
    plus the structured facts its shadow brief is rendered from. Earlier reviews' outputs are permitted input; this
    call's answer never is. Oracle-approval reviews decide a different question and are not instrumented."""
    if purpose == "oracle_approval":
        return None
    files = {"diff.patch": cdir / "diff.patch", "manifest.json": cdir / "manifest.json"}
    if report_file is not None:
        files["builder_report.json"] = report_file
    for row in index_rows:
        if row.get("result_path"):
            files[f"verification/{row['verification_id']}.json"] = Path(row["result_path"])
    view = {"role": role, "purpose": purpose, "task_id": task["task_id"], "binding": binding,
            "contract_hash": vrow["contract_hash"], "candidate_tree_hash": snapshot_hash,
            "outstanding_finding_ids": outstanding, "request": request_text, "evidence_packet": packet,
            "carry_over": extra, "review_request": request_record}
    if brief_facts is not None:
        view["brief_facts"] = brief_facts
    return {"nodes": ["review_recommendation"], "view": view, "files": files,
            "binding_hash": task["ctx"].get("binding_hash"), "contract_hash": vrow["contract_hash"],
            "asymmetry": "the production reviewer can also read the full read-only candidate snapshot; the shadow "
                         "sees the packet and the listed artifacts only",
            # True only when this call is actually handed its own rejected review (main's scoped correction), never
            # because a stale task-wide pointer exists.
            "extra": {"review_role": role, "format_correction": "previous" in correction,
                      "correction_discarded": correction.get("discarded"),
                      "recovery_direction_cycle": (request_record.get("recovery_direction") or {}).get("cycle"),
                      "candidate_tree_hash": snapshot_hash}}


def renumber_findings(review: dict[str, Any], known: set[str], role: str,
                      round_no: int) -> tuple[dict[str, Any], dict[str, str]]:
    """Give each NEW finding a controller id (<L|A><round>-<n>). Reviewers reuse F1, F2 across roles and rounds, and
    findings are stored by (task, id), so two reviewers' F1 overwrote each other and a reworded re-raise looked new.
    Existing ids (re-reported or resolved) are kept."""
    prefix = "A" if role == "astra_reviewer" else "L"
    mapping: dict[str, str] = {}
    for f in review["findings"]:
        if f["id"] not in known:
            mapping[f["id"]] = f"{prefix}{round_no}-{len(mapping) + 1}"
    mapping = {old: new for old, new in mapping.items() if old != new}  # a replay re-derives the same ids
    if not mapping:
        return review, {}
    renamed = dict(review, findings=[dict(f, id=mapping.get(f["id"], f["id"])) for f in review["findings"]])
    return renamed, mapping


def review_snapshot(ctrl: Any, task: dict[str, Any], commit: str) -> tuple[Path, str]:
    cdir = ctrl.paths(task["task_id"]).candidate(commit)
    snapshot, marker = cdir / "review_snapshot", cdir / "review_snapshot.hash"
    if snapshot.exists() and marker.is_file() and tree_hash(snapshot) == marker.read_text().strip():
        return snapshot, marker.read_text().strip()
    remove_tree(snapshot)
    export_commit(Path(task["repo_path"]), commit, snapshot)
    digest = tree_hash(snapshot)
    set_read_only(snapshot)
    atomic_write_text(marker, digest)
    return snapshot, digest


# What a fresh review call may carry over from earlier calls, each capped: open findings (bounded by the contract),
# the routine reviewer's output for Astra, a reviewer's own rejected output for a format correction, the user's
# answers. Never a session, transcript or event log (calls.run_agent refuses any Codex resume).
CARRY_OVER_CHARS = 20000
ANSWER_CHARS = 4000


def _review(ctrl: Any, task: dict[str, Any], cancel_event: threading.Event, role: str) -> None:
    policy = ctrl.policy(task)
    contract, vrow, architecture = ctrl.contract(task)
    task_id, commit = task["task_id"], task["candidate_commit"]
    binding = task["ctx"].get("binding")
    if (not binding or binding["candidate_commit"] != commit or binding["contract_hash"] != vrow["contract_hash"]
            or binding["policy_hash"] != task["policy_hash"]):
        ctrl.transition(task, "VERIFYING", "review_binding_stale", {"role": role})
        return
    worktree, excluded = Path(task["worktree_path"]), policy["candidate_files"]["exclude_globs"]
    matches, detail = worktree_matches(worktree, commit, excluded)
    if not matches:
        ctrl.transition(task, "VERIFYING", "candidate_changed_before_review", {"detail": detail})
        return
    snapshot_dir, snapshot_hash = review_snapshot(ctrl, task, commit)
    # The severity auditor's two calls run in the review stage, on the same read-only snapshot (triage.py).
    if task["ctx"].get("triage"):
        if task["ctx"]["triage"]["candidate"] != commit:
            ctrl.transition(task, task["state"], "severity_triage_stale",
                            {"requested_on": task["ctx"]["triage"]["candidate"], "candidate": commit},
                            ctx={"triage": DELETE})
            return
        triage.run_triage(ctrl, task, cancel_event, snapshot_dir)
        return
    if task["ctx"].get("review_purpose") == "fix_confirmation" and task["ctx"].get("fix_in_place"):
        triage.run_confirm(ctrl, task, cancel_event, snapshot_dir)
        return
    results, index_rows = verification_results(ctrl, task_id, task["ctx"]["binding_hash"])
    paths = ctrl.paths(task_id)
    cdir = paths.candidate(commit)
    report_path = task["ctx"].get("builder_report_path")
    report_file = Path(report_path) if report_path and Path(report_path).is_file() else None
    index = build_index(snapshot_dir=snapshot_dir, verification_rows=index_rows, manifest_path=cdir / "manifest.json",
                        diff_path=cdir / "diff.patch", builder_report_path=report_file)
    from ..diagnosis_report import review_section

    diagnosis_text, diagnosis_refs = review_section(ctrl, task, commit)
    index.refs.update(diagnosis_refs)
    outstanding_rows = ctrl.open_findings(task_id, blocking_only=True)
    outstanding = {r["finding_id"] for r in outstanding_rows}
    known = ctrl.finding_ids(task_id)
    astra = role == "astra_reviewer"
    purpose = task["ctx"].get("review_purpose", "mandatory_review" if astra else "routine_review")
    reasons = task["ctx"].get("astra_reasons", []) if astra else []
    # The reader is run by its file path, not `-m buildctl.cite`: a reviewer's shell does not inherit the worker's
    # import path, and the file is this release's own copy.
    cite_command = f"{shlex.quote(sys.executable)} -B {shlex.quote(cite.__file__)} {shlex.quote(str(snapshot_dir))}"
    packet, packet_index = build_packet(
        purpose=purpose, task=task, contract=contract, architecture_text=architecture, binding=binding,
        reasons=reasons, results=results, changed=read_json(cdir / "manifest.json")["changed_files_vs_base"],
        builder_report=read_json(report_file) if report_file else None,
        outstanding=[r["body"] for r in outstanding_rows], index=index,
        excerpt_chars=policy["evidence"]["architecture_excerpt_chars"], snapshot_dir=snapshot_dir,
        cite_command=cite_command)
    # The request this call answers: what this role already decided, the correction it owes (if any) and the recovery
    # direction for it. Computed now, written with the call (prepare) and read back from there for validation, so a
    # replay after a crash validates against what the reviewer was actually shown (lesson L-003).
    settled, ratchet_gaps = ({}, []) if purpose == "oracle_approval" else settled_requirements(
        ctrl, task, role, vrow["contract_hash"], commit)
    adjudicated = {} if purpose == "oracle_approval" else adjudicated_findings(ctrl, task, role, commit)
    correction = correction_context(ctrl, task, role, purpose, commit)
    direction = recovery_direction(ctrl, task, {"review", "rerun_verification"})
    request_record = {
        "role": role, "purpose": purpose, "candidate_commit": commit, "contract_hash": vrow["contract_hash"],
        "binding_hash": task["ctx"]["binding_hash"], "outstanding_blocking": sorted(outstanding),
        "known_findings": sorted(known),
        "settled": {rid: {"commit": s["commit"], "changed": sorted(s["changed"])} for rid, s in settled.items()},
        "adjudicated": adjudicated, "ratchet_gaps": ratchet_gaps,
        "correction": {k: v for k, v in correction.items() if k != "previous"},
        "recovery_direction": direction}
    evidence_expected = set() if purpose == "oracle_approval" else expected_review_evidence(contract, role, results)
    oracles_pending = {o["spec_id"]: o for o in task["ctx"].get("oracle_pending") or []} \
        if purpose == "oracle_approval" else {}
    for sid, pending in oracles_pending.items():
        for rel in next(s for s in contract["verification_specs"] if s["id"] == sid)["materialize_paths"]:
            index.refs[f"oracle:{sid}:{rel}"] = str(Path(pending["staged_dir"]) / "files" / rel)
    extra = [evidence_request_text(contract, evidence_expected, results, oracles_pending,
                                   oracle_approval=purpose == "oracle_approval")]
    if diagnosis_text and purpose != "oracle_approval":
        extra.append(diagnosis_text)
    routine_output = None
    if astra and task["ctx"].get("routine_review_id"):
        row = ctrl.store.one("SELECT result_path FROM reviews WHERE id=?", (task["ctx"]["routine_review_id"],))
        if row and row["result_path"] and Path(row["result_path"]).is_file():
            routine_output = Path(row["result_path"]).read_text(encoding="utf-8")
            extra.append("ROUTINE REVIEWER OUTPUT (claims, not ground truth):\n" + routine_output[:CARRY_OVER_CHARS])
    extra += [f"USER ANSWER:\n{str(a)[:ANSWER_CHARS]}" for a in (task["ctx"].get("user_answers", []) if astra else [])]
    if purpose != "oracle_approval":
        extra.append(ledger_text(settled, adjudicated, role))
    from ..finding_history import reviewer_text

    # Every purpose, oracle approval included: t-20261130-0cba19cc looped five oracle approvals on one finding.
    repair_history = reviewer_text(ctrl, task_id)  # so a reopened finding gets new direction, not the same one
    if repair_history:
        extra.append(repair_history)
    if direction:
        extra.append(direction_text(direction))
    # A correction runs in a new attempt directory. The files the rejected answer wrote (an amendment bundle, review
    # evidence) come with it: on t-20261013-7fcd39c6 the correction call (call-ab19fb97d0e5) was told not to start
    # over, kept its statement that amendment/ was written, and was refused for the files missing from an empty
    # astra_out.
    prior_out = Path(task["ctx"]["correction_of"]).parent / "astra_out" if astra and "previous" in correction else None
    # Regular files only, copied one by one: a symbolic link a model left there is never followed out of the attempt.
    carried, links = carried_files(prior_out) if prior_out is not None and prior_out.is_dir() else ([], [])
    if "previous" in correction:
        extra.append("YOUR PREVIOUS REVIEW (this same request: correct only what validation rejected; do not start "
                     "over, and add a row only for a requirement you actually assessed):\n"
                     + json.dumps(correction["previous"], indent=1)[:CARRY_OVER_CHARS])
        if carried:
            shown = ", ".join(carried[:40]) + (f" and {len(carried) - 40} more" if len(carried) > 40 else "")
            extra.append(f"FILES YOUR PREVIOUS REVIEW WROTE: copied unchanged into this call's output directory "
                         f"({shown}). They are already there: keep them, and edit one only if the rejection below "
                         "names it.")
        elif astra:
            extra.append("FILES YOUR PREVIOUS REVIEW WROTE: none. This call's output directory is empty: a contract "
                         "amendment you still propose must be written into it in full.")
        if links:
            extra.append("NOT COPIED (symbolic links are never carried over; write a real file if it is needed): "
                         + ", ".join(links[:40]))
        extra.append("YOUR PREVIOUS REVIEW WAS REJECTED BY CONTROLLER VALIDATION:\n" + "\n".join(correction["errors"]))
    requirement_evidence = {r["id"]: [f"verification:{v}" for v in r["verification_ids"]
                                      if f"verification:{v}" in index.refs] for r in contract["requirements"]}
    request_text = paths.request.read_text(encoding="utf-8")
    try:  # telemetry only: a failure here leaves the brief to parse the packet, never affects the review
        facts = None if purpose == "oracle_approval" else review_brief_facts(
            task, role, purpose, contract, results, cdir, read_json(report_file) if report_file else None,
            # every open finding, blocking and nonblocking (the production request's outstanding set stays
            # blocking-only, unchanged)
            ctrl.open_findings(task_id), routine_output, request_record, correction)
    except Exception:  # noqa: BLE001
        facts = None
    shadow = review_shadow_spec(task, role, purpose, binding, vrow, request_text, packet, extra, snapshot_hash, cdir,
                                report_file, index_rows, sorted(outstanding), request_record, correction, facts)
    if shadow is None:
        shadow_exclude(ctrl, f"review:{task_id}:{task['ctx'].get('binding_hash')}:{purpose}", "review_recommendation",
                       "oracle_approval review: approves a materialized oracle, not a candidate recommendation")

    def prepare(attempt_dir: Path) -> Prepared:
        atomic_write_text(attempt_dir / "packet.md", packet)
        atomic_write_json(attempt_dir / "packet_index.json", packet_index)
        atomic_write_json(attempt_dir / "review_request.json", request_record)
        values = {"task_id": task_id, "candidate_commit": commit, "contract_hash": vrow["contract_hash"],
                  "snapshot_dir": str(snapshot_dir), "binding_json": json.dumps(binding, sort_keys=True),
                  "citation_rules": CITATION_RULES.replace("{cite_command}", cite_command)}
        out_dir = attempt_dir / "astra_out"
        if astra:
            out_dir.mkdir()
            for rel in carried:
                (out_dir / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(prior_out / rel, out_dir / rel, follow_symlinks=False)
            authorized = policy.data.get("standing_authorizations") or []
            values.update(escalation_reasons=json.dumps(reasons)[:4000], output_dir=str(out_dir),
                          next_contract_version=str(vrow["version"] + 1), purpose=purpose,
                          standing_authorizations="\n".join(f"- {a}" for a in authorized)
                          or "- (none recorded; ask about anything that needs the user)")
        data = f"ORIGINAL REQUEST:\n{request_text}\n\nEVIDENCE PACKET:\n{packet}"
        migration = task["ctx"].get("gpt_migration")
        if migration:
            data += "\n\nRUTH GPT HANDOVER CONSTRAINTS:\n" + str(migration.get("handover_note", ""))
        if extra:
            data += "\n\n" + "\n\n".join(extra)
        context = {"task_id": task_id, "contract_hash": vrow["contract_hash"], "candidate_commit": commit,
                   "binding": binding, "requirement_evidence": requirement_evidence,
                   "evidence_expected": sorted(evidence_expected),
                   **{f"oracle_hash:{sid}": o["files_hash"] for sid, o in oracles_pending.items()},
                   "outstanding_finding_ids": sorted(outstanding), "snapshot_dir": str(snapshot_dir),
                   "state_root": str(ctrl.config.state_root), "contract_dir": vrow["dir_path"], "purpose": purpose,
                   "worktree": str(worktree), "base_commit": task["base_commit"],
                   "request_hash": task["request_hash"], "next_contract_version": vrow["version"] + 1}
        schema = review_request_schema(evidence_expected, set(oracles_pending))
        if astra:
            return Prepared(render(role, values, data), out_dir, readable=[snapshot_dir], writable=[out_dir],
                            context=context, shadow=shadow, schema=schema)
        return Prepared(render(role, values, data), snapshot_dir, readable=[snapshot_dir], context=context,
                        shadow=shadow, schema=schema)

    outcome = run_agent(ctrl, task, policy, role=role, purpose=purpose,
                        profile="astra_review" if astra else "routine_review", prepare=prepare,
                        cancel_event=cancel_event)
    result = check_call(ctrl, task, outcome)
    if result is None:
        return
    integrity = []
    if tree_hash(snapshot_dir) != snapshot_hash:
        integrity.append("reviewer modified the read-only candidate snapshot")
        remove_tree(snapshot_dir)
    still_matches, drift = worktree_matches(worktree, commit, excluded)
    if not still_matches:
        integrity.append(f"candidate worktree changed during review: {drift}")
    review = result.parsed
    review_id = f"rev-{outcome.call_id}"
    # A replay of this same call (the worker died after the review was recorded, before its outcome) must reach the
    # same result: apply the ids the first run assigned before validating, and keep its round.
    sidecar = outcome.attempt_dir / "review.json"
    first_run = read_json(sidecar) if sidecar.is_file() else None
    if first_run and isinstance(review, dict) and isinstance(review.get("findings"), list):
        earlier = first_run["finding_ids_renumbered"]
        review = dict(review, findings=[dict(f, id=earlier.get(f.get("id"), f.get("id"))) if isinstance(f, dict)
                                        else f for f in review["findings"]])
    if isinstance(review, dict):
        review = dict(review)
    # The controller, not the reviewer, is the authority for the binding it handed out (see identity.py), and for the
    # hash of the oracle files it staged: an oracle assessment says which spec it judged, never which bytes.
    stamped = stamp(review, {"task_id": task_id, "binding": binding})
    if isinstance(review, dict) and isinstance(review.get("evidence_assessments"), list):
        for n, item in enumerate(review["evidence_assessments"]):
            if isinstance(item, dict) and item.get("subject") == "oracle" and item.get("spec_id") in oracles_pending:
                stamped += [f"evidence_assessments.{n}.{f}" for f in stamp(
                    item, {"files_hash": oracles_pending[item["spec_id"]]["files_hash"]})]
            elif isinstance(item, dict) and "files_hash" not in item:
                item["files_hash"] = ""  # not an oracle: the field carries nothing
    if stamped:
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "identity_stamped", {"call_id": outcome.call_id, "role": role,
                                                          "fields": stamped[:20]}, key=f"stamp:{outcome.call_id}")
    # Only critical and major findings block (deterministic, so a replay reaches the same review).
    review, material = apply_materiality(review)
    if material:
        stamped = [*stamped, *(f"materiality: {m}" for m in material)]  # the stored copy must carry the change
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "findings_not_material", {"call_id": outcome.call_id, "role": role,
                                                               "changes": material[:20]},
                      key=f"material:{outcome.call_id}")
    # Validate against the request as it was prepared for this call (identical on a replay; see request_record).
    asked_path = outcome.attempt_dir / "review_request.json"
    if not asked_path.is_file():  # a call prepared by a release that did not record requests: record it once, now
        atomic_write_json(asked_path, request_record)
    asked = read_json(asked_path)
    outstanding, known = set(asked["outstanding_blocking"]), set(asked["known_findings"])
    settled = {rid: {"commit": s["commit"], "changed": set(s["changed"])} for rid, s in asked["settled"].items()}
    adjudicated, ratchet_gaps = asked["adjudicated"], asked["ratchet_gaps"]
    if asked["correction"].get("discarded") or asked["recovery_direction"]:
        with ctrl.store.tx() as conn:
            if asked["correction"].get("discarded"):
                add_event(conn, task_id, "correction_context_discarded",
                          {"call_id": outcome.call_id, "role": role, "purpose": purpose,
                           "reason": asked["correction"]["discarded"]}, key=f"corr:{outcome.call_id}")
            if asked["recovery_direction"]:
                add_event(conn, task_id, "recovery_guidance_delivered",
                          {"call_id": outcome.call_id, "role": role, "cycle": asked["recovery_direction"]["cycle"],
                           "episode_id": asked["recovery_direction"]["episode_id"]}, key=f"guide:{outcome.call_id}")
    errors = [result.parse_error] if result.parse_error else validate_review(
        review, role=role, task_id=task_id, binding=binding, contract=contract, index=index,
        outstanding_blocking=set() if purpose == "oracle_approval" else outstanding, known_findings=known,
        purpose=purpose, evidence_expected=evidence_expected,
        oracles_expected={sid: o["files_hash"] for sid, o in oracles_pending.items()}, settled=settled,
        adjudicated=adjudicated)
    if not errors and astra and purpose != "oracle_approval" and review["contract_amendment"] is not None:
        # The bundle is part of the answer: judged here, before the review is recorded, from the files of this call
        # (the same files on a replay, so the same verdict: lesson L-003).
        errors = bundle_errors(task, policy=policy, contract=contract, vrow=vrow,
                               amendment_dir=outcome.attempt_dir / "astra_out" / "amendment")
    late = [] if errors or purpose == "oracle_approval" else late_discoveries(review, outstanding, settled)
    errors = [*errors, *integrity]
    recommendation = review.get("recommendation") if isinstance(review, dict) else None
    # Telemetry only, after stamping and validation against the recorded request: an invalid review is recorded as
    # invalid, never as a label (fails open).
    shadow_observe(ctrl, source_key=f"call:{outcome.call_id}", decision_class="review_recommendation",
                   choice=recommendation, valid=not errors, model=result.reported_model,
                   detail="; ".join(errors)[:500], binding_hash=task["ctx"].get("binding_hash"))
    renamed: dict[str, str] = dict(first_run["finding_ids_renumbered"]) if first_run else {}
    review_path = sidecar if first_run else outcome.attempt_dir / "result.json"
    if not errors:
        round_no = first_run["round"] if first_run else 1 + len(ctrl.store.query(
            "SELECT 1 FROM reviews WHERE task_id=? AND role=? AND valid=1 AND id<>?", (task_id, role, review_id)))
        review, fresh = renumber_findings(review, known, role, round_no)
        if fresh or first_run or stamped:
            # result.json is the call's hashed record and stays as returned. Later rounds, Astra's carry-over and the
            # report read the review through reviews.result_path, so point it at a copy using the stored ids.
            renamed.update(fresh)
            review_path = sidecar
            atomic_write_json(sidecar, {"parsed": review, "finding_ids_renumbered": renamed, "round": round_no,
                                        "as_returned": str(outcome.attempt_dir / "result.json")})
    if ratchet_gaps:
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "ratchet_unavailable", {"review_id": review_id, "problems": ratchet_gaps[:20]})

    def record_review(conn: Any, valid: bool) -> None:
        conn.execute(
            "INSERT OR IGNORE INTO reviews(id, task_id, call_id, role, purpose, candidate_commit, binding_hash, "
            "recommendation, valid, invalid_reasons_json, result_path, audit_selected, created_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (review_id, task_id, outcome.call_id, role, purpose, commit, task["ctx"]["binding_hash"],
             recommendation if isinstance(recommendation, str) else None, 1 if valid else 0,
             json.dumps(errors[:100]), str(review_path), 1 if purpose == "audit" else 0,
             utc_now()))
        if valid:
            from ..util import sha256_file
            conn.execute("INSERT OR IGNORE INTO review_artifact_hashes(review_id,artifact_hash,created_at) VALUES (?,?,?)",
                         (review_id, sha256_file(review_path), utc_now()))
        if integrity:
            add_event(conn, task_id, "review_integrity_violation", {"review_id": review_id, "errors": integrity})
        if valid and renamed:
            add_event(conn, task_id, "findings_renumbered", {"review_id": review_id, "mapping": renamed})
        if valid and late:
            add_event(conn, task_id, "late_discovery", {"review_id": review_id, "role": role,
                                                        "findings": [renamed.get(f, f) for f in late]},
                      key=f"late_discovery:{review_id}")

    if errors:
        if not still_matches:
            ctrl.transition(task, "VERIFYING", "candidate_changed_during_review", {"errors": integrity},
                            consume_call=outcome.call_id, before=lambda conn: record_review(conn, False))
            return
        format_retry(ctrl, task, outcome.call_id, errors, before=lambda conn: record_review(conn, False),
                     prior=outcome.attempt_dir / "result.json")
        return
    sessions = task["ctx"].get("sessions", {})
    if result.session_id:
        sessions = {**sessions, role: result.session_id}
    args = dict(policy=policy, contract=contract, vrow=vrow, review=review, call_id=outcome.call_id,
                review_id=review_id, record_review=record_review, results=results, snapshot_dir=snapshot_dir,
                sessions=sessions)
    if purpose == "oracle_approval":
        apply_oracle_review(ctrl, task, role=role, oracles=oracles_pending, **args)
    elif astra:
        apply_astra(ctrl, task, attempt_dir=outcome.attempt_dir, **args)
    else:
        apply_routine(ctrl, task, **args)
