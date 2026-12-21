"""`buildctl diagnosis ...`: the stable command surface for the controller and for the external Claude harness.

Two operations must never be confused:
- `validate FILE` is structural. No configuration, no subprocess, no writes, never an authorization. Output:
  {"schema_version": 1, "valid": bool, "validation_scope": "record", "errors": [...]}; exit 0 valid, 2 otherwise.
- `evaluate` (standalone) and `submit` (a controller task) are receipt-aware gates. Output includes an explicit
  boolean `patch_allowed` and `reason_codes`; exit 0 only when patch_allowed is true, 3 when refused, 2 when the
  input cannot be read. A hook must read `patch_allowed`, never `validate`'s exit status.
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path
from typing import Any

import click

from . import diagnosis as dx
from .util import BuildctlError, sha256_json, utc_now

ALLOWED, DENIED, UNREADABLE = 0, 3, 2


def _emit(payload: dict[str, Any], code: int) -> None:
    click.echo(json.dumps(payload, indent=1, sort_keys=True))
    sys.exit(code)


@click.group("diagnosis")
def diagnosis_group() -> None:
    """Diagnosis records: validate, evaluate (standalone), submit (task), export a confirmed lesson."""


@diagnosis_group.command("validate")
@click.argument("path", type=click.Path(dir_okay=False))
def validate_cmd(path: str) -> None:
    """Structural validation only; never grants patch permission."""
    try:
        value, error = dx.load_json_file(path)
        errors = [error] if error else dx.validate_record(value)
    except Exception as exc:  # the contract is JSON on stdout and exit 2, never a traceback
        errors = [f"<file>: {type(exc).__name__}: {exc}"]
    click.echo(json.dumps(dx.json_result(errors), indent=1))
    sys.exit(0 if not errors else 2)


@diagnosis_group.command("schema")
@click.option("--proposal", is_flag=True, help="The proposal (records list) a diagnostic call or submit takes.")
def schema_cmd(proposal: bool) -> None:
    """Print the JSON Schema of the record (version 1), or of the proposal."""
    click.echo(json.dumps(dx.PROPOSAL if proposal else dx.RECORD, indent=1))


# ----- standalone, receipt-aware ------------------------------------------------------------------------------------
def _git(repo: Path, *args: str) -> str:
    import subprocess

    proc = subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True)
    if proc.returncode != 0:
        raise BuildctlError(f"git {' '.join(args)} failed in {repo}: {proc.stderr.strip()[:300]}")
    return proc.stdout.strip()


def _ledger_causes(path: Path | None, failure_key: str) -> tuple[frozenset[str], list[dict[str, Any]]]:
    if path is None or not path.is_file():
        return frozenset(), []
    entries = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    return frozenset(e["cause_key"] for e in entries if e.get("failure_key") == failure_key
                     and e.get("status") == "falsified"), entries


def standalone(record_path: str, repo: str, evidence_root: str, ledger_path: str | None, min_level: int,
               receipt_out: str | None) -> tuple[int, dict[str, Any]]:
    payload: dict[str, Any] = {"schema_version": dx.RECORD_VERSION, "validation_scope": "authorization",
                               "authority": "standalone", "patch_allowed": False, "decision": None,
                               "reason_codes": [], "errors": [], "receipt": None}
    record, error = dx.load_json_file(record_path)
    if error:
        return UNREADABLE, {**payload, "reason_codes": ["unreadable_input"], "errors": [error]}
    repo_path = Path(repo).expanduser().resolve()
    revision = _git(repo_path, "rev-parse", "HEAD")
    from .workspace import user_changes

    # The lessons registry and drafts are uncommitted running records, not an edit made before the diagnosis.
    dirty = user_changes(repo_path)
    failure_key = (record.get("scope") or {}).get("failure_key", "") if isinstance(record, dict) else ""
    excluded, _ = _ledger_causes(Path(ledger_path) if ledger_path else None, failure_key)
    scope = dx.Scope(None, None, revision, min_level, excluded)
    from . import diagnosis_probe

    with tempfile.TemporaryDirectory(prefix="bc-dx-") as tmp:
        export = Path(tmp) / "export"

        def run_probe(rec: dict[str, Any], test: dict[str, Any]) -> dx.Observed:
            from .workspace import export_commit, set_read_only

            if not export.exists():
                export_commit(repo_path, revision, export)
                set_read_only(export)
            return diagnosis_probe.run(test["argv"], test["timeout_seconds"], export_dir=export,
                                       work_dir=Path(tmp) / "probe", python=sys.executable).observed

        ev = dx.evaluate(record, scope, evidence_root=Path(evidence_root).expanduser(), allowed=None,
                         run_probe=None if dirty else run_probe)
        from .workspace import remove_tree

        remove_tree(export)
    if dirty:
        ev.deny("dirty_baseline", "the repository has uncommitted changes: a diagnosis must precede every edit")
    payload.update(ev.as_dict(), revision=revision)
    if not ev.patch_allowed:
        return DENIED, payload
    receipt = {"schema_version": 1, "authority": "standalone", "receipt_id": "sx-" + sha256_json(
        [revision, dx.record_hash(record)])[7:27], "decision": ev.decision, "level": record["level"],
        "record_hash": dx.record_hash(record), "revision": revision, "evidence": ev.evidence, "probe": ev.probe,
        "created_at": utc_now()}
    receipt["receipt_hash"] = sha256_json(receipt)
    payload["receipt"] = receipt
    if receipt_out:
        Path(receipt_out).expanduser().write_text(json.dumps(receipt, indent=1, sort_keys=True))
    if ledger_path and ev.statuses:
        with open(Path(ledger_path).expanduser(), "a", encoding="utf-8") as handle:
            for cause in dx.falsified_cause_keys(record, ev.statuses):
                handle.write(json.dumps({"failure_key": failure_key, "cause_key": cause, "status": "falsified",
                                         "receipt_id": receipt["receipt_id"], "at": utc_now()}) + "\n")
    return ALLOWED, payload


def verify_receipt(receipt_path: str, record_path: str, repo: str, evidence_root: str) -> tuple[int, dict[str, Any]]:
    """Is this standalone receipt still good for edits now? The repository HEAD must still be its revision (edits
    in the working tree are what it authorizes), and the record and cited evidence unchanged."""
    payload: dict[str, Any] = {"schema_version": 1, "validation_scope": "receipt", "patch_allowed": False,
                               "reason_codes": [], "errors": []}
    receipt, e1 = dx.load_json_file(receipt_path)
    record, e2 = dx.load_json_file(record_path)
    if e1 or e2:
        return UNREADABLE, {**payload, "reason_codes": ["unreadable_input"], "errors": [e for e in (e1, e2) if e]}
    codes = []
    body = {k: v for k, v in receipt.items() if k != "receipt_hash"} if isinstance(receipt, dict) else {}
    if not isinstance(receipt, dict) or sha256_json(body) != receipt.get("receipt_hash"):
        codes.append("receipt_tampered")
    elif receipt.get("authority") != "standalone":
        codes.append("not_a_standalone_receipt")
    else:
        if dx.record_hash(record) != receipt["record_hash"]:
            codes.append("record_changed")
        if _git(Path(repo).expanduser(), "rev-parse", "HEAD") != receipt["revision"]:
            codes.append("stale_revision")
        for entry in receipt["evidence"]:
            _, problem = dx.resolve_evidence(Path(evidence_root).expanduser(), entry, None)
            if problem:
                codes.append(problem)
    payload.update(patch_allowed=not codes, reason_codes=sorted(set(codes)))
    return (ALLOWED if not codes else DENIED), payload


@diagnosis_group.command("evaluate")
@click.argument("record", type=click.Path(dir_okay=False))
@click.option("--repo", required=True, type=click.Path(file_okay=False), help="Git checkout; HEAD is the baseline.")
@click.option("--evidence-root", required=True, type=click.Path(file_okay=False),
              help="Directory the record's evidence paths are relative to.")
@click.option("--ledger", "ledger_path", default=None, help="JSONL of falsified causes (read; appended on success).")
@click.option("--min-level", default=0, type=click.IntRange(0, 2), show_default=True)
@click.option("--receipt-out", default=None, help="Write the receipt here when patch_allowed.")
def evaluate_cmd(record: str, repo: str, evidence_root: str, ledger_path: str | None, min_level: int,
                 receipt_out: str | None) -> None:
    """Standalone gate for a fix session outside the controller (no config needed)."""
    try:
        code, payload = standalone(record, repo, evidence_root, ledger_path, min_level, receipt_out)
    except Exception as exc:
        code, payload = UNREADABLE, {"schema_version": 1, "validation_scope": "authorization", "patch_allowed": False,
                                     "reason_codes": ["evaluation_error"], "errors": [f"{type(exc).__name__}: {exc}"]}
    _emit(payload, code)


@diagnosis_group.command("verify-receipt")
@click.argument("receipt", type=click.Path(dir_okay=False))
@click.option("--record", required=True, type=click.Path(dir_okay=False))
@click.option("--repo", required=True, type=click.Path(file_okay=False))
@click.option("--evidence-root", required=True, type=click.Path(file_okay=False))
def verify_receipt_cmd(receipt: str, record: str, repo: str, evidence_root: str) -> None:
    """Is a standalone receipt still valid (same HEAD, same record, same evidence)?"""
    try:
        code, payload = verify_receipt(receipt, record, repo, evidence_root)
    except Exception as exc:
        code, payload = UNREADABLE, {"schema_version": 1, "validation_scope": "receipt", "patch_allowed": False,
                                     "reason_codes": ["evaluation_error"], "errors": [f"{type(exc).__name__}: {exc}"]}
    _emit(payload, code)


# ----- controller tasks -------------------------------------------------------------------------------------------
@diagnosis_group.command("submit")
@click.argument("task_id")
@click.option("--file", "path", required=True, type=click.Path(dir_okay=False),
              help="Proposal JSON: {schema_version: 1, task_id, records: [...]} (see `diagnosis schema --proposal`).")
@click.pass_context
def submit_cmd(ctx: click.Context, task_id: str, path: str) -> None:
    """A session build's pre-edit diagnosis of its open findings (run on the clean worktree)."""
    from .cli import _ctrl
    from .diagnosis_build import submit

    try:
        code, payload = submit(_ctrl(ctx), task_id, path)
    except BuildctlError as exc:
        code, payload = UNREADABLE, {"schema_version": 1, "validation_scope": "authorization", "task_id": task_id,
                                     "patch_allowed": False, "reason_codes": ["not_submittable"],
                                     "errors": [str(exc)]}
    _emit(payload, code)


@diagnosis_group.command("status")
@click.argument("task_id")
@click.pass_context
def status_cmd(ctx: click.Context, task_id: str) -> None:
    """Receipts and family ledgers of a task (confirmed, exploratory and unresolved kept apart)."""
    from .cli import _ctrl
    from .diagnosis_report import summary

    try:
        click.echo(json.dumps(summary(_ctrl(ctx), task_id), indent=1, sort_keys=True))
    except BuildctlError as exc:
        click.echo(f"error: {exc}", err=True)
        sys.exit(2)


@diagnosis_group.command("export-lesson")
@click.argument("task_id")
@click.argument("subject_id")
@click.option("--paths", "paths", multiple=True, required=True, help="Repo-relative glob the lesson applies to.")
@click.option("--rule", required=True, help="What to do (or never do) in those paths.")
@click.option("--trigger", default=None)
@click.option("--out", default=None, help="Also write the lesson JSON here (never appended to a registry).")
@click.pass_context
def export_cmd(ctx: click.Context, task_id: str, subject_id: str, paths: tuple[str, ...], rule: str,
               trigger: str | None, out: str | None) -> None:
    """Export a confirmed, post-fix verified diagnosis as a lessons.jsonl-compatible record."""
    from .cli import _ctrl
    from .diagnosis_lessons import export

    try:
        lesson = export(_ctrl(ctx), task_id, subject_id, paths=list(paths), rule=rule, trigger=trigger)
    except BuildctlError as exc:
        _emit({"schema_version": 1, "exported": False, "errors": [str(exc)]}, DENIED)
        return
    if out:
        Path(out).expanduser().write_text(json.dumps(lesson, sort_keys=True) + "\n")
    _emit({"schema_version": 1, "exported": True, "lesson": lesson}, ALLOWED)
