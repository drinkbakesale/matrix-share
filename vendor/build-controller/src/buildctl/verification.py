"""Independent verification of a candidate against frozen verification specs.

A spec passes only when its expected tests were collected and executed and passed,
no unallowed skip occurred, the exit code is expected, and no process/report error
occurred. Exit status alone never passes.
"""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .policy import Policy
from .procutil import run_owned
from .util import BuildctlError, any_glob, sha256_file, sha256_json, tail_bytes, utc_now

_PLACEHOLDER_RE = re.compile(r"\{(candidate_dir|oracle_dir|junit_path|artifact_dir|python)\}")


@dataclass
class ParsedReport:
    collected: list[str] = field(default_factory=list)
    executed: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)
    collection_errors: list[str] = field(default_factory=list)
    assertion_results: list[dict[str, Any]] = field(default_factory=list)


def parse_junit(path: Path) -> tuple[ParsedReport | None, str | None]:
    if not path.is_file():
        return None, "missing_artifact"
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError:
        return None, "malformed_report"
    suites = [root] if root.tag == "testsuite" else list(root.iter("testsuite"))
    if root.tag not in {"testsuite", "testsuites"} or not suites:
        return None, "malformed_report"
    report = ParsedReport()
    for case in root.iter("testcase"):
        classname, name = case.get("classname", ""), case.get("name", "")
        if not name:
            return None, "malformed_report"
        test_id = f"{classname}::{name}" if classname else name
        error = case.find("error")
        if error is not None and (not classname or "collection" in (error.get("message") or "").lower()):
            report.collection_errors.append(test_id)
            report.assertion_results.append({"test_id": test_id, "outcome": "collection_error",
                                             "message": (error.get("message") or "")[:500]})
            continue
        report.collected.append(test_id)
        failure = case.find("failure") if case.find("failure") is not None else error
        if case.find("skipped") is not None:
            report.skipped.append(test_id)
            outcome = "skipped"
        elif failure is not None:
            report.executed.append(test_id)
            report.failed.append(test_id)
            outcome = "failed"
        else:
            report.executed.append(test_id)
            outcome = "passed"
        entry = {"test_id": test_id, "outcome": outcome}
        if failure is not None:
            entry["message"] = (failure.get("message") or "")[:500]
        report.assertion_results.append(entry)
    return report, None


def _artifact_file(artifact_dir: Path, spec_path: str, values: dict[str, str]) -> Path:
    """Where a spec's report actually lands.

    `artifact_paths` carries the same placeholders as `argv`, and a contract
    normally writes `{artifact_dir}/report.json` in both. Only argv was being
    substituted, so the oracle wrote to the real path while the check looked for
    a literal `{artifact_dir}` directory underneath the artifact directory and
    reported `missing_artifact` for reports that existed and had passed. A bare
    filename still resolves relative to the artifact directory, as before.
    """
    resolved = Path(_substitute(spec_path, values))
    return resolved if resolved.is_absolute() else artifact_dir / resolved


SHAPE = ('{"assertions": [{"id": "suite::case", "status": "passed"|"failed"|"skipped", "detail": "..."}]}')


def parse_json_assertions(path: Path) -> tuple[ParsedReport | None, str | None]:
    """A failure names the exact fix: the oracle author, not the controller, has to change something."""
    if not path.is_file():
        return None, "missing_artifact"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        return None, f"malformed_report: {path.name} is not valid JSON ({exc}); the oracle must write {SHAPE}"
    if not isinstance(data, dict) or not isinstance(data.get("assertions"), list):
        return None, f'malformed_report: the report needs an "assertions" list; the oracle must write {SHAPE}'
    report = ParsedReport()
    for position, item in enumerate(data["assertions"]):
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            return None, (f"malformed_report: assertions[{position}] needs a string \"id\"; "
                          f"the oracle must write {SHAPE}")
        status = item.get("status")
        if status not in {"passed", "failed", "skipped"}:
            return None, (f'malformed_report: assertions[{position}] ("{item["id"]}") has status {status!r}, but the '
                          'controller needs the string "passed", "failed" or "skipped" (a boolean such as '
                          '"passed": true is the usual mistake)')
        report.collected.append(item["id"])
        if status == "skipped":
            report.skipped.append(item["id"])
        else:
            report.executed.append(item["id"])
            if status == "failed":
                report.failed.append(item["id"])
        report.assertion_results.append({"test_id": item["id"], "outcome": status,
                                         "message": str(item.get("detail", ""))[:500]})
    return report, None


def run_setup(name: str, profile: dict[str, Any], checkout: Path, run_dir: Path) -> dict[str, Any]:
    """Install the candidate's own dependencies inside its fresh checkout, when the profile configures it.

    Used when the candidate's lockfile differs from the repo's, so the installed tree cannot be linked. The
    command is operator-configured argv, never a shell, and its log is kept with the verification run.
    """
    argv = list(profile.get("setup_argv") or [])
    guard = profile.get("setup_when_file")
    if not argv:
        return {"ran": False, "reason": f"profile {name} configures no setup command"}
    if guard and not (checkout / guard).is_file():
        return {"ran": False, "reason": f"{guard} is not in the candidate"}
    out_log, err_log = run_dir / f"setup-{name}.out.log", run_dir / f"setup-{name}.err.log"
    env = {k: os.environ[k] for k in profile["env_passthrough"] if k in os.environ}
    started = time.time()
    outcome = run_owned(argv, cwd=checkout, stdout_path=out_log, stderr_path=err_log, env=env,
                        deadline_ts=started + float(profile.get("setup_timeout_seconds", 1800)),
                        on_start=lambda *_: None)
    ok = outcome.exit_code == 0 and not outcome.timed_out and not outcome.launch_error
    tail = ""
    if not ok:
        for log in (err_log, out_log):
            if log.is_file():
                tail = (tail + log.read_text(errors="replace"))[-1500:]
    return {"ran": True, "argv": argv, "ok": ok, "exit_code": outcome.exit_code, "timed_out": outcome.timed_out,
            "launch_error": outcome.launch_error, "seconds": round(time.time() - started, 1),
            "log": str(err_log), "tail": tail, "first_error": "" if ok else first_error(err_log, out_log)}


# The first line a human would act on. npm prints its usage text on every EUSAGE, so a tail alone can be all help text.
_ERROR_LINE = re.compile(r"^\s*(npm (error|ERR!)|.*\bERR!|.*ERR_PNPM_|Traceback \(most recent call last\)|"
                         r"error(\[[\w-]+\])?:|ERROR\b|×|fatal:)", re.IGNORECASE)
_EMPTY_PREFIX = re.compile(r"^\s*(npm (error|ERR!)|npm)\s*$", re.IGNORECASE)


def first_error(*logs: Path, limit: int = 800) -> str:
    """The first diagnostic block in a setup log: the first error line and the next few non-empty ones."""
    for log in logs:
        if not log.is_file():
            continue
        lines = log.read_text(errors="replace").splitlines()
        for i, line in enumerate(lines):
            if _ERROR_LINE.match(line) and not _EMPTY_PREFIX.match(line):
                block = [l.strip() for l in lines[i:i + 16] if l.strip() and not _EMPTY_PREFIX.match(l)][:6]
                return " | ".join(block)[:limit]
    return ""


def classify(spec: dict[str, Any], *, exit_code: int | None, timed_out: bool, cancelled: bool,
             launch_error: str | None, report: ParsedReport | None,
             report_error: str | None) -> tuple[str, str | None, str]:
    """Return (status, failure_class, detail). Pure; the single definition of a pass."""
    if cancelled:
        return "incomplete", "cancelled", "verification cancelled"
    if launch_error:
        return "infrastructure_error", "launch_error", launch_error
    if timed_out:
        return "incomplete", "timeout", f"exceeded {spec['timeout_seconds']}s"
    if report is None:
        # Parsers report "<class>: <what to fix>"; the class stays stable for routing, the detail reaches the author.
        failure, _, detail = (report_error or "missing_artifact").partition(": ")
        return "incomplete", failure, detail or "no usable result report"
    if report.collection_errors:
        return "failed", "collection_error", ", ".join(report.collection_errors[:10])
    if report.failed:
        return "failed", "assertion_failure", ", ".join(report.failed[:20])
    expected = spec["expected_test_ids"]
    missing = [t for t in expected if t not in report.collected]
    if missing:
        return "incomplete", "expected_tests_not_collected", ", ".join(missing[:20])
    unallowed = [t for t in expected if t in report.skipped and t not in spec["allowed_skips"]]
    if unallowed:
        return "incomplete", "unallowed_skip", ", ".join(unallowed[:20])
    executed_expected = [t for t in expected if t in report.executed]
    if not executed_expected:
        return "incomplete", "no_expected_tests_executed", "zero expected tests executed"
    if exit_code not in spec["expected_exit_codes"]:
        return "incomplete", "unexpected_exit_code", f"exit code {exit_code}"
    return "passed", None, f"{len(executed_expected)} expected tests passed"


def environment_fingerprint(policy: Policy, contract: dict[str, Any], candidate_dir: Path) -> tuple[str, dict]:
    details: dict[str, Any] = {
        "platform": platform.platform(),
        "controller_python": sys.version,
        "git": subprocess.run(["git", "--version"], capture_output=True, text=True).stdout.strip(),
        "profiles": {},
        "dependency_files": {},
    }
    for name in sorted({s["environment_profile"] for s in contract["verification_specs"]}):
        profile = policy.profile(name)
        if profile is None or not profile["available"]:
            details["profiles"][name] = {"available": False}
            continue
        python = policy.python_for(profile)
        probe = "import sys,platform\ntry:\n import importlib.metadata as m; p=m.version('pytest')\n" \
                "except Exception: p='unavailable'\nprint(sys.version.replace('\\n',' '));print(p)"
        try:
            out = subprocess.run([python, "-c", probe], capture_output=True, text=True, timeout=60)
            lines = out.stdout.strip().splitlines()
            details["profiles"][name] = {"python": python, "version": lines[0] if lines else "",
                                         "pytest": lines[1] if len(lines) > 1 else "", "rc": out.returncode}
        except (OSError, subprocess.TimeoutExpired) as exc:
            details["profiles"][name] = {"python": python, "error": type(exc).__name__}
    for path in sorted(candidate_dir.rglob("*")):
        rel = path.relative_to(candidate_dir).as_posix()
        if path.is_file() and any_glob(rel, policy["dependency_files"]):
            details["dependency_files"][rel] = sha256_file(path)
    return sha256_json(details), details


def materialized_files_hash(candidate_dir: Path, spec: dict[str, Any]) -> str:
    files = {}
    for rel in spec["materialize_paths"]:
        path = candidate_dir / rel
        files[rel] = sha256_file(path) if path.is_file() else "missing"
    return sha256_json(files)


@dataclass
class VerifyContext:
    candidate_dir: Path
    oracle_dir: Path
    run_dir: Path
    binding: dict[str, Any]
    policy: Policy
    on_start: Callable[[str, int, int, str], None]
    cancel_event: threading.Event | None = None
    idempotency_key: str | None = None  # the check's external-work identity (external_jobs.py)
    task_root: Path | None = None  # provisioned snapshots live under it (provisioning.py)
    provisioned: dict[str, Any] | None = None  # this spec's operator provisioning record


def _substitute(element: str, values: dict[str, str]) -> str:
    return _PLACEHOLDER_RE.sub(lambda m: values[m.group(1)], element)


def _base_result(spec: dict[str, Any], ctx: VerifyContext) -> dict[str, Any]:
    return {
        "schema_version": 1, "verification_id": spec["id"], "requirement_ids": spec["requirement_ids"],
        "kind": spec["kind"], "binding_tuple": ctx.binding, "command_argv": [], "started_at": utc_now(),
        "duration": 0.0, "status": "incomplete", "failure_class": None, "detail": "", "exit_code": None,
        "collected_test_ids": [], "executed_test_ids": [], "skipped_test_ids": [], "failed_test_ids": [],
        "assertion_results": [], "stdout_artifact": None, "stderr_artifact": None, "report_artifact": None,
        "output_truncated": False, "stdout_preview": "", "stderr_preview": "",
        "network_policy": spec["network_policy"], "network_policy_enforced": False,
    }


def candidate_pythonpath(candidate_dir: Path) -> str:
    """The candidate's import roots, first on sys.path: `<candidate>/src` for a src-layout
    repository, then the candidate root. Without `src`, an editable install of the same
    package in the profile's interpreter (a .pth pointing at the live checkout) wins, and the
    check silently imports the live checkout instead of the candidate."""
    roots = [candidate_dir / "src"] if (candidate_dir / "src").is_dir() else []
    return os.pathsep.join(str(r) for r in [*roots, candidate_dir])


def run_spec(spec: dict[str, Any], ctx: VerifyContext) -> dict[str, Any]:
    result = _base_result(spec, ctx)
    profile = ctx.policy.profile(spec["environment_profile"])
    if spec["kind"] == "manual_evidence":
        result.update(failure_class="manual_evidence_not_available",
                      detail="manual evidence is not produced by the controller; requirement stays unverified")
        return result
    if profile is None or not profile["available"]:
        result.update(failure_class="environment_unavailable",
                      detail=f"environment profile {spec['environment_profile']} unavailable")
        return result
    if spec["network_policy"] == "required" and not profile["network"]:
        result.update(failure_class="network_unavailable", detail="spec requires network; profile has none")
        return result
    spec_dir = ctx.run_dir / spec["id"]
    artifact_dir = spec_dir / "artifacts"
    artifact_dir.mkdir(parents=True, exist_ok=True)
    junit_path = spec_dir / "junit.xml"
    values = {"candidate_dir": str(ctx.candidate_dir), "oracle_dir": str(ctx.oracle_dir),
              "junit_path": str(junit_path), "artifact_dir": str(artifact_dir),
              "python": ctx.policy.python_for(profile)}
    argv = [_substitute(element, values) for element in spec["argv"]]
    env = {k: os.environ[k] for k in profile["env_passthrough"] if k in os.environ}
    env.update(PYTHONPATH=candidate_pythonpath(ctx.candidate_dir), PYTHONDONTWRITEBYTECODE="1",
               BUILDCTL_CANDIDATE_DIR=str(ctx.candidate_dir), BUILDCTL_ORACLE_DIR=str(ctx.oracle_dir),
               BUILDCTL_ARTIFACT_DIR=str(artifact_dir))
    if ctx.idempotency_key:
        env["BUILDCTL_IDEMPOTENCY_KEY"] = ctx.idempotency_key
    if ctx.provisioned:
        from .provisioning import FAILURE_CLASS, apply
        try:
            result["provisioned"] = apply(ctx.task_root, spec["id"], ctx.provisioned, artifact_dir, env,
                                          dict(os.environ))
        except BuildctlError as exc:
            result.update(failure_class=FAILURE_CLASS, detail=str(exc))
            return result
    stdout_path, stderr_path = spec_dir / "stdout.log", spec_dir / "stderr.log"
    cwd = ctx.candidate_dir if spec["cwd"] == "candidate" else ctx.oracle_dir
    result.update(command_argv=argv, stdout_artifact=str(stdout_path), stderr_artifact=str(stderr_path))
    # Runners such as tsx create Unix sockets below TMPDIR. Candidate evidence paths
    # exceed macOS's socket path limit; keep scratch short and private per check.
    # Reports and logs still go to the durable artifact paths above.
    with tempfile.TemporaryDirectory(prefix="bc-v-", dir="/tmp" if os.name == "posix" else None) as tmp_dir:
        env["TMPDIR"] = tmp_dir
        outcome = run_owned(argv, cwd=cwd, stdout_path=stdout_path, stderr_path=stderr_path, env=env,
                            deadline_ts=time.time() + spec["timeout_seconds"],
                            on_start=lambda pid, pgid, start: ctx.on_start(spec["id"], pid, pgid, start),
                            cancel_event=ctx.cancel_event)
    report, report_error = None, None
    if not (outcome.cancelled or outcome.timed_out or outcome.launch_error):
        if spec["result_parser"] == "junit_xml":
            report, report_error = parse_junit(junit_path)
            result["report_artifact"] = str(junit_path)
        else:
            paths = [_artifact_file(artifact_dir, p, values) for p in spec["artifact_paths"]]
            # The first path is the report and must be a file; later paths are evidence,
            # which a contract may declare as a directory. An empty directory is no evidence.
            missing = [p for i, p in enumerate(paths)
                       if not (p.is_file() or (i > 0 and p.is_dir() and any(p.iterdir())))]
            if missing:
                report_error = f"missing_artifact: {', '.join(str(p) for p in missing)}"
            else:
                report, report_error = parse_json_assertions(paths[0])
                result["report_artifact"] = str(paths[0])
    status, failure_class, detail = classify(spec, exit_code=outcome.exit_code, timed_out=outcome.timed_out,
                                             cancelled=outcome.cancelled, launch_error=outcome.launch_error,
                                             report=report, report_error=report_error)
    preview = ctx.policy["evidence"]["preview_bytes"]
    stdout_preview, out_trunc = tail_bytes(stdout_path, preview)
    stderr_preview, err_trunc = tail_bytes(stderr_path, preview)
    result.update(status=status, failure_class=failure_class, detail=detail, exit_code=outcome.exit_code,
                  duration=round(outcome.duration, 3), stdout_preview=stdout_preview,
                  stderr_preview=stderr_preview, output_truncated=out_trunc or err_trunc)
    if report is not None:
        result.update(collected_test_ids=report.collected, executed_test_ids=report.executed,
                      skipped_test_ids=report.skipped, failed_test_ids=report.failed,
                      assertion_results=report.assertion_results)
    return result


def protected_paths_result(contract: dict[str, Any], changed: list[dict[str, Any]],
                           binding: dict[str, Any]) -> dict[str, Any]:
    touched = sorted({p for f in changed for p in (f["path"], f["orig_path"]) if p
                      and any_glob(p, contract["protected_paths"])})
    return {
        "schema_version": 1, "verification_id": "controller:protected_paths", "requirement_ids": [],
        "kind": "integrity", "binding_tuple": binding, "command_argv": [], "started_at": utc_now(),
        "duration": 0.0, "status": "failed" if touched else "passed",
        "failure_class": "protected_path_modified" if touched else None,
        "detail": ", ".join(touched) if touched else "no protected paths modified", "exit_code": None,
        "collected_test_ids": [], "executed_test_ids": [], "skipped_test_ids": [], "failed_test_ids": [],
        "assertion_results": [], "stdout_artifact": None, "stderr_artifact": None, "report_artifact": None,
        "output_truncated": False, "stdout_preview": "", "stderr_preview": "",
        "network_policy": "none", "network_policy_enforced": False,
    }


def prepare_oracle_copy(frozen_version_dir: Path, dest: Path, files: dict[str, str]) -> None:
    """Copy exactly the oracle files recorded in the frozen contract manifest; stray files never travel."""
    dest.mkdir(parents=True)
    for rel in sorted(files):
        if not rel.startswith("oracle/"):
            continue
        target = dest / rel[len("oracle/"):]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(frozen_version_dir / rel, target)
        os.chmod(target, 0o644)
