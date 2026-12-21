"""The controller side of diagnosis: who must be diagnosed, on what evidence, and whether a repair may count.

Subjects are the open actionable findings a repair addresses (follow-ups excluded, exactly the builder's list). The
pre-fix baseline is the task worktree's HEAD, which must be clean. The evidence root is a controller-built,
read-only bundle for that baseline: each finding's controller record, the failing check's result and logs, and the
candidate's diff and manifest, each hashed into an index. A record may cite only its own subject's files plus the
shared candidate files; anything a model wrote (its staging directory, attempt artifacts) is not in the index.

Two gates use the same evaluation (diagnosis.evaluate):
- before a writable repair: a worker's diagnostic call, or a session's `buildctl diagnosis submit`, must produce a
  receipt for every subject, each bound to the baseline revision, contract and family ledger version;
- at candidate delivery (both builders, before the snapshot): every subject still has such a receipt. A repair made
  without one never becomes a candidate. A session's own edits are left in place; a worker's are saved and reset.
"""

from __future__ import annotations

import json
import shutil
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import diagnosis as dx
from . import diagnosis_ledger as ledger
from . import diagnosis_probe
from .faults import maybe_crash
from .util import atomic_write_json, atomic_write_text, sha256_file, sha256_json, tree_hash, utc_now
from .workspace import export_commit, head, remove_tree, set_read_only, user_changes, worktree_revision


@dataclass
class Subject:
    id: str
    body: dict[str, Any]
    family: str
    min_level: int
    excluded: frozenset[str]
    evidence: dict[str, str]  # path -> sha256 this subject may cite (its own files and the shared ones)
    authorized: bool = False  # already holds a valid receipt for this baseline


@dataclass
class Baseline:
    revision: str
    head: str
    contract_hash: str | None
    evidence_root: Path
    subjects: list[Subject] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)

    def by_id(self) -> dict[str, Subject]:
        return {s.id: s for s in self.subjects}


def actionable(ctrl: Any, task: dict[str, Any]) -> list[dict[str, Any]]:
    """The findings a repair must address, so must diagnose: every open finding except follow-ups and the findings an
    audit found non-structural, which the builder fixes in place as their corrective action says (triage.py)."""
    from .readiness import approved
    from .triage import fix_in_place_ids

    if approved(task) and task["ctx"].get("builder_mode", "initial") == "initial":
        # The first product build after test-first approval (readiness.py): findings the approver raised against a
        # tests-only candidate are work for this build, listed in its FINDINGS, not a failed repair to diagnose.
        return []
    in_place = fix_in_place_ids(task)
    return [f for f in ctrl.open_findings(task["task_id"])
            if f["body"].get("origin") != "follow_up" and f["finding_id"] not in in_place]


def _dirty(ctrl: Any, task: dict[str, Any], worktree: Path) -> list[str]:
    excluded = ctrl.policy(task)["candidate_files"]["exclude_globs"]
    from .util import any_glob

    return [f"{e.code} {e.path}" for e in user_changes(worktree)
            if not (e.code == "??" and any_glob(e.path, excluded))]


def current_revision(task: dict[str, Any]) -> str:
    """The baseline a repair in progress is bound to: the revision recorded when its diagnosis was authorized, while
    HEAD is still where it was then; otherwise HEAD (so a moved HEAD never matches an older receipt)."""
    now = head(Path(task["worktree_path"]))
    recorded = task["ctx"].get("diagnosis") or {}
    return recorded["revision"] if recorded.get("head") == now and recorded.get("revision") else now


def baseline(ctrl: Any, task: dict[str, Any], *, mode: str = "current") -> Baseline:
    """mode "clean": HEAD, and a dirty worktree is a problem (a session must diagnose before editing).
    mode "snapshot": a worker's worktree as it is, captured as a deterministic revision when uncommitted (a builder's
    unlisted new files survive into the repair that classifies them). mode "current": what receipts are checked
    against now (current_revision)."""
    worktree = Path(task["worktree_path"])
    head_now = head(worktree)
    problems: list[str] = []
    if mode == "snapshot":
        revision, _ = worktree_revision(worktree)
    elif mode == "clean":
        revision = head_now
        dirty = _dirty(ctrl, task, worktree)
        if dirty:
            problems.append("the repair baseline is not clean: a diagnosis must precede every source edit "
                            f"(uncommitted: {', '.join(dirty[:10])})")
    else:
        revision = current_revision(task)
    contract_hash = ctrl.contract(task)[1]["contract_hash"] if task["contract_version"] else None
    findings = actionable(ctrl, task)
    root = _bundle(ctrl, task, revision, findings)
    index = json.loads((root / "index.json").read_text(encoding="utf-8"))
    base = Baseline(revision, head_now, contract_hash, root, problems=problems)
    with ctrl.store.tx() as conn:
        families = {f["finding_id"]: ledger.bind_subject(conn, task["task_id"], f["finding_id"], f["body"])
                    for f in findings}
    conn = ctrl.store.conn()
    for f in findings:
        fam = families[f["finding_id"]]
        allowed = {**index["shared"], **index["subjects"].get(f["finding_id"], {})}
        level = ledger.min_level(conn, task["task_id"], fam)
        authorized = not ledger.receipt_problem(conn, ledger.active_receipt(conn, task["task_id"], f["finding_id"]),
                                                task_id=task["task_id"], revision=revision,
                                                contract_hash=contract_hash, level_needed=level)
        base.subjects.append(Subject(f["finding_id"], f["body"], fam, level,
                                     ledger.excluded_causes(conn, task["task_id"], fam), allowed, authorized))
    return base


# ----- evidence bundle --------------------------------------------------------------------------------------------
def _bundle(ctrl: Any, task: dict[str, Any], revision: str, findings: list[dict[str, Any]]) -> Path:
    """Build once (content-addressed by baseline and findings), then reuse: the same inputs give the same paths and
    hashes, so a replayed call and a chat reading the packet see identical evidence."""
    key = revision[:12] + "-" + sha256_json([[f["finding_id"], f["body"]] for f in findings])[7:19]
    root = ctrl.paths(task["task_id"]).root / "diagnosis" / "evidence" / key
    row = ctrl.store.one("SELECT root_path, index_json FROM diagnosis_evidence WHERE task_id=? AND bundle_key=?",
                         (task["task_id"], key))
    if row is not None and root.is_dir() and _index_intact(root, json.loads(row["index_json"])):
        return root
    staging = root.with_name(key + ".tmp")
    remove_tree(staging)
    remove_tree(root)
    files: dict[str, dict[str, str]] = {"shared": {}, "subjects": {}}

    def put(rel: str, data: bytes, owner: str | None) -> None:
        target = staging / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        bucket = files["shared"] if owner is None else files["subjects"].setdefault(owner, {})
        bucket[rel] = sha256_file(target)

    candidate = task.get("candidate_commit")
    cdir = ctrl.paths(task["task_id"]).candidate(candidate) if candidate else None
    for name in ("diff.patch", "manifest.json"):
        if cdir is not None and (cdir / name).is_file():
            put(f"candidate/{name}", (cdir / name).read_bytes(), None)
    for f in findings:
        fid = f["finding_id"]
        put(f"findings/{fid}.json", json.dumps({"finding": f["body"], "source": f["source"], "status": f["status"],
                                                 "first_candidate": f["first_candidate"],
                                                 "last_candidate": f["last_candidate"]}, indent=1,
                                                sort_keys=True).encode(), fid)
        if fid.startswith("VF-"):
            for rel, path in _verification_files(ctrl, task, fid[3:]).items():
                put(f"verification/{fid[3:]}/{rel}", path.read_bytes(), fid)
    atomic_write_json(staging / "index.json", files)
    staging.rename(root)  # a read-only directory cannot be renamed on macOS: seal after the move
    set_read_only(root)
    with ctrl.store.tx() as conn:
        conn.execute("INSERT OR REPLACE INTO diagnosis_evidence(task_id, bundle_key, root_path, index_json, "
                     "created_at) VALUES (?,?,?,?,?)", (task["task_id"], key, str(root), json.dumps(files),
                                                         utc_now()))
    return root


def _verification_files(ctrl: Any, task: dict[str, Any], vid: str) -> dict[str, Path]:
    row = ctrl.store.one("SELECT result_path FROM verifications WHERE task_id=? AND verification_id=? AND "
                         "candidate_commit=? AND status!='running' ORDER BY started_at DESC LIMIT 1",
                         (task["task_id"], vid, task.get("candidate_commit") or ""))
    if row is None or not row["result_path"] or not Path(row["result_path"]).is_file():
        return {}
    result = json.loads(Path(row["result_path"]).read_text(encoding="utf-8"))
    out = {"result.json": Path(row["result_path"])}
    for rel, key in (("stdout.log", "stdout_artifact"), ("stderr.log", "stderr_artifact"),
                     ("report", "report_artifact")):
        if result.get(key) and Path(result[key]).is_file():
            out[rel] = Path(result[key])
    return out


def _index_intact(root: Path, index: dict[str, dict[str, Any]]) -> bool:
    entries = {**index["shared"], **{p: h for files in index["subjects"].values() for p, h in files.items()}}
    return all((root / p).is_file() and sha256_file(root / p) == h for p, h in entries.items())


# ----- probes -----------------------------------------------------------------------------------------------------
def export_for(ctrl: Any, task: dict[str, Any], revision: str) -> Path:
    """The read-only pre-fix source a probe runs in (never the task worktree)."""
    root = ctrl.paths(task["task_id"]).root / "diagnosis" / "exports" / revision
    marker = root.with_name(revision + ".hash")
    if root.is_dir() and marker.is_file() and tree_hash(root) == marker.read_text().strip():
        return root
    remove_tree(root)
    export_commit(Path(task["repo_path"]), revision, root)
    atomic_write_text(marker, tree_hash(root))
    set_read_only(root)
    return root


def probe_runner(store: Any, task_id: str, attempt_key: str, revision: str, export: Path, work_root: Path,
                 python: str, cancel_event: threading.Event | None) -> dx.ProbeRunner:
    """Run each record's test at most once per attempt. A completed run is reused on replay (no second probe); a run
    that started but never recorded an outcome is marked interrupted, kept, and superseded by an explicit new attempt.
    Nothing incomplete is ever read as an observation."""

    def run(record: dict[str, Any], test: dict[str, Any]) -> dx.Observed:
        rhash = dx.record_hash(record)
        rows = store.query("SELECT * FROM diagnosis_probes WHERE attempt_key=? AND record_hash=? ORDER BY attempt",
                           (attempt_key, rhash))
        for row in rows:
            if row["status"] == "completed":
                return _stored(row)
        interrupted = [r["probe_key"] for r in rows if r["status"] == "started"]
        attempt = len(rows) + 1
        key = "probe-" + sha256_json([attempt_key, rhash, attempt])[7:27]
        with store.tx() as conn:
            for stale in interrupted:
                conn.execute("UPDATE diagnosis_probes SET status='interrupted', failure='no outcome was recorded "
                             "(controller stopped mid-run); never used as evidence', finished_at=? WHERE "
                             "probe_key=? AND status='started'", (utc_now(), stale))
            conn.execute("INSERT INTO diagnosis_probes(probe_key, task_id, attempt_key, record_hash, attempt, status, "
                         "argv_json, revision, rerun_of, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                         (key, task_id, attempt_key, rhash, attempt, "started", json.dumps(test["argv"]), revision,
                          interrupted[-1] if interrupted else None, utc_now()))
        maybe_crash("diagnosis_probe_started")
        work = work_root / key
        shutil.rmtree(work, ignore_errors=True)
        ran = diagnosis_probe.run(test["argv"], test["timeout_seconds"], export_dir=export, work_dir=work,
                                  python=python, cancel_event=cancel_event)
        o = ran.observed
        with store.tx() as conn:
            conn.execute("UPDATE diagnosis_probes SET status='completed', exit_code=?, complete=?, failure=?, "
                         "stdout_path=?, stdout_hash=?, stderr_path=?, stderr_hash=?, finished_at=? WHERE probe_key=?",
                         (o.exit_code, 1 if o.complete else 0, o.failure, str(ran.stdout_path), ran.stdout_sha256,
                          str(ran.stderr_path), ran.stderr_sha256, utc_now(), key))
        return o

    return run


def _stored(row: dict[str, Any]) -> dx.Observed:
    out, err = Path(row["stdout_path"] or ""), Path(row["stderr_path"] or "")
    if not (out.is_file() and err.is_file() and sha256_file(out) == row["stdout_hash"]
            and sha256_file(err) == row["stderr_hash"]):
        return dx.Observed(None, "", "", False, "stored probe output is missing or altered")
    return dx.Observed(row["exit_code"], out.read_text("utf-8", "replace"), err.read_text("utf-8", "replace"),
                       bool(row["complete"]), row["failure"] or "")


# ----- evaluation and persistence ---------------------------------------------------------------------------------
@dataclass
class Outcome:
    evaluations: dict[str, tuple[dict[str, Any], dx.Evaluation]]
    errors: list[str]

    @property
    def allowed(self) -> bool:
        return not self.errors and all(ev.patch_allowed for _, ev in self.evaluations.values())

    def reasons(self) -> list[str]:
        out = list(self.errors)
        for sid, (_, ev) in sorted(self.evaluations.items()):
            out += [f"{sid}: {e}" for e in ev.errors]
        return out


def evaluate_proposal(ctrl: Any, task: dict[str, Any], base: Baseline, proposal: Any, *, attempt_key: str,
                      cancel_event: threading.Event | None) -> Outcome:
    errors = list(base.problems)
    schema_errors = [] if isinstance(proposal, dict) else ["the proposal must be a JSON object"]
    if not schema_errors:
        from .schemas import validation_errors

        shape = {k: v for k, v in proposal.items() if k != "records"}
        schema_errors = validation_errors("diagnosis_proposal", {**shape, "records": []})
        if not isinstance(proposal.get("records"), list):
            schema_errors.append("records: must be a list of diagnosis records")
    if schema_errors:
        return Outcome({}, errors + schema_errors)
    if proposal["task_id"] != task["task_id"]:
        errors.append(f"the proposal names task {proposal['task_id']}, not {task['task_id']}")
    subjects = base.by_id()
    records: dict[str, dict[str, Any]] = {}
    for record in proposal["records"]:
        sid = (record.get("scope") or {}).get("subject_id") if isinstance(record, dict) else None
        if sid not in subjects:
            errors.append(f"a record is scoped to {sid!r}, which is not an open finding of this repair")
        elif sid in records:
            errors.append(f"two records for {sid}: one diagnosis per finding")
        else:
            records[sid] = record
    missing = sorted(sid for sid, s in subjects.items() if sid not in records and not s.authorized)
    if not records and not missing:
        errors.append("the proposal holds no records")
    if missing:
        errors.append(f"no diagnosis for {missing}: every finding the repair addresses needs its own record")
    policy = ctrl.policy(task)
    python = policy.python_for(policy.profile("local") or {"python": "python3"})
    export: Path | None = None
    evaluations = {}
    for sid, record in sorted(records.items()):
        subject = subjects[sid]
        dx.relative_evidence_paths(record, base.evidence_root)
        if export is None and dx.validate_record(record) == [] and record["level"] > 0 \
                and record["diagnosis"] is not None and not base.problems:
            export = export_for(ctrl, task, base.revision)
        runner = None if export is None else probe_runner(
            ctrl.store, task["task_id"], attempt_key, base.revision, export,
            ctrl.paths(task["task_id"]).root / "diagnosis" / "probes", python, cancel_event)
        scope = dx.Scope(task["task_id"], sid, base.revision, subject.min_level, subject.excluded)
        evaluations[sid] = (record, dx.evaluate(record, scope, evidence_root=base.evidence_root,
                                                allowed=subject.evidence, run_probe=runner))
    return Outcome(evaluations, errors)


def persist(conn: Any, ctrl: Any, task: dict[str, Any], base: Baseline, outcome: Outcome, *, attempt_key: str,
            source: str) -> list[dict[str, Any]]:
    """The ledger always records what the controller observed; receipts are issued only for a fully covered,
    fully authorized proposal. Returns the receipts."""
    subjects = base.by_id()
    for sid, (record, ev) in outcome.evaluations.items():
        if ev.kind != "invalid":
            ledger.record_evaluation(conn, task["task_id"], subjects[sid].family, attempt_key, record, ev)
    if not outcome.allowed:
        return []
    records_dir = ctrl.paths(task["task_id"]).root / "diagnosis" / "records"
    receipts = []
    for sid, (record, ev) in sorted(outcome.evaluations.items()):
        receipts.append(ledger.store_receipt(
            conn, records_dir, task_id=task["task_id"], subject_id=sid, family_key=subjects[sid].family,
            record=record, record_hash=dx.record_hash(record), decision=ev.decision or "", revision=base.revision,
            manifest=base.head, contract_hash=base.contract_hash, attempt_key=attempt_key, source=source,
            evidence=ev.evidence, probe=ev.probe))
    ledger.refresh_versions(conn, task["task_id"], [r["receipt_id"] for r in receipts])
    return [json.loads(conn.execute("SELECT receipt_json FROM diagnosis_receipts WHERE receipt_id=?",
                                    (r["receipt_id"],)).fetchone()["receipt_json"]) for r in receipts]


def persist_evidence(ctrl: Any, task: dict[str, Any], base: Baseline, outcome: Outcome, attempt_key: str) -> None:
    """Commit the observations and computed statuses on their own, before any task transition."""
    subjects = base.by_id()
    with ctrl.store.tx() as conn:
        for sid, (record, ev) in outcome.evaluations.items():
            if ev.kind != "invalid":
                ledger.record_evaluation(conn, task["task_id"], subjects[sid].family, attempt_key, record, ev)
    maybe_crash("after_diagnosis_ledger")


# ----- the delivery gate --------------------------------------------------------------------------------------------
def enforced(policy: Any) -> bool:
    """Whether a repair needs a pre-edit diagnosis receipt. Off by default since 2026-11-05 (user decision): 62
    diagnoses were rejected across the stalled builds of the two weeks before (two supported hypotheses, form errors),
    each one blocking an ordinary code fix. Policy `diagnosis.enforce: true` restores the gate."""
    return bool((policy.data.get("diagnosis") or {}).get("enforce", False))


def delivery_problems(ctrl: Any, task: dict[str, Any]) -> tuple[list[str], list[str]]:
    """(problems, receipt ids). No actionable findings (an initial build) means nothing to check; neither does a
    policy that does not enforce diagnosis (`enforced`): then a repair is delivered on its own merits."""
    if not enforced(ctrl.policy(task)):
        return [], []
    findings = actionable(ctrl, task)
    if not findings:
        return [], []
    revision = current_revision(task)
    contract_hash = ctrl.contract(task)[1]["contract_hash"] if task["contract_version"] else None
    problems, ids = [], []
    conn = ctrl.store.conn()
    with ctrl.store.tx() as wconn:
        families = {f["finding_id"]: ledger.bind_subject(wconn, task["task_id"], f["finding_id"], f["body"])
                    for f in findings}
    for f in findings:
        row = ledger.active_receipt(conn, task["task_id"], f["finding_id"])
        problem = ledger.receipt_problem(conn, row, task_id=task["task_id"], revision=revision,
                                         contract_hash=contract_hash,
                                         level_needed=ledger.min_level(conn, task["task_id"], families[f["finding_id"]]))
        if problem:
            problems.append(f"{f['finding_id']}: {problem}")
        else:
            ids.append(row["receipt_id"])
    return problems, ids


def mark_delivered(conn: Any, task_id: str, receipt_ids: list[str], commit: str) -> None:
    """The intervention happened: bind each receipt to the candidate it produced and count it in its family."""
    for rid in receipt_ids:
        cursor = conn.execute("UPDATE diagnosis_receipts SET status='delivered', delivered_commit=? WHERE "
                              "receipt_id=? AND status='active'", (commit, rid))
        if cursor.rowcount == 1:
            fam = conn.execute("SELECT family_key FROM diagnosis_receipts WHERE receipt_id=?", (rid,)).fetchone()
            conn.execute("UPDATE diagnosis_families SET interventions=interventions+1, updated_at=? WHERE task_id=? "
                         "AND family_key=?", (utc_now(), task_id, fam["family_key"]))


def receipts_for(ctrl: Any, task_id: str, status: str = "active") -> list[dict[str, Any]]:
    return [json.loads(r["receipt_json"]) for r in ctrl.store.query(
        "SELECT receipt_json FROM diagnosis_receipts WHERE task_id=? AND status=? ORDER BY created_at",
        (task_id, status))]

