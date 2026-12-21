"""The diagnosis record (schema version 1): one versioned structure shared by the controller and the CLI.

A diagnosis separates what was observed from what is inferred. Level 0 is the fast path: the cited evidence directly
identifies the cause (a SyntaxError at a line), so no hypotheses and no test. Levels 1 and 2 carry 3-7 competing
hypotheses, each with predictions that would support or falsify it, and one discriminating test. Level 2 is forced
once the same failure family has survived two repairs (diagnosis_ledger.py).

Three outputs, never conflated:
- unresolved: diagnosis null, not exploratory. A valid proposal that can never enter patch.
- exploratory: diagnosis null, exploratory_intervention true with a reason. A labelled experiment: bounded,
  never confirmation, never promoted to a lesson.
- confirmed: a diagnosis naming a hypothesis (levels 1/2) or citing direct evidence (level 0).

`validate_record` is structural: schema, references, cardinality and internal consistency. It never grants patch
permission and trusts nothing the record reports about the world (`status`, `result`). `evaluate` is the gate: it
resolves cited evidence under a trusted root, runs the discriminating test itself (diagnosis_probe.py), recomputes
every hypothesis's status from the actual output, and applies the family's history. Only its `patch_allowed` means
anything; a model saying "supported" never does.

What this cannot check: whether hypotheses name genuinely different mechanisms, whether a level-0 citation really
identifies the cause rather than merely showing an error, and whether a new cause_key is a paraphrase of a falsified
one. Those are review obligations; the code enforces identity and provenance, not causal truth.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from jsonschema import Draft202012Validator

from .util import canonical_json, schema_error_lines

RECORD_VERSION = 1
MIN_HYPOTHESES, MAX_HYPOTHESES = 3, 7
MAX_PROBE_SECONDS = 600

_ID = {"type": "string", "pattern": r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$"}
_KEY = {"type": "string", "pattern": r"^[a-z0-9][a-z0-9_.:-]{0,79}$"}
_TEXT = {"type": "string", "minLength": 1, "maxLength": 4000}
_SHA = {"type": "string", "pattern": r"^sha256:[0-9a-f]{64}$"}
_BARE_DIGEST = re.compile(r"^[0-9a-f]{64}$")
# A source revision (40-hex git commit) or the digest of a controller-created immutable incident snapshot.
_REVISION = {"type": "string", "pattern": r"^([0-9a-f]{40}|sha256:[0-9a-f]{64})$"}
_NEEDLE = {"type": "string", "minLength": 1, "maxLength": 2000}


def _obj(props: dict[str, Any]) -> dict[str, Any]:
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def _arr(items: dict[str, Any], max_items: int, min_items: int = 0) -> dict[str, Any]:
    out: dict[str, Any] = {"type": "array", "items": items, "maxItems": max_items}
    if min_items:
        out["minItems"] = min_items
    return out


# An empty list constrains no exit code. A record with no discriminating test predicts nothing it could run, so its
# predictions may be empty; one with a test must give each prediction at least one predicate (_consistency_errors).
PREDICTION = _obj({
    "exit_codes": _arr({"type": "integer", "minimum": -255, "maximum": 255}, 20),
    "stdout_contains": _arr(_NEEDLE, 20),
    "stderr_contains": _arr(_NEEDLE, 20),
})

RECORD = _obj({
    "schema_version": {"type": "integer", "enum": [RECORD_VERSION]},
    "diagnosis_id": _ID,
    "scope": _obj({"task_id": _ID, "subject_id": _ID, "failure_key": {"type": "string", "minLength": 1,
                                                                      "maxLength": 200},
                   "revision": _REVISION}),
    "level": {"type": "integer", "enum": [0, 1, 2]},
    "observations": _arr(_obj({
        "id": _ID, "summary": _TEXT,
        "evidence": _arr(_obj({"path": {"type": "string", "minLength": 1, "maxLength": 1000}, "sha256": _SHA}),
                         20, 1),
    }), 30, 1),
    "hypotheses": _arr(_obj({
        "id": _ID, "cause_key": _KEY, "statement": _TEXT, "supports": PREDICTION, "falsifies": PREDICTION,
        "status": {"type": "string", "enum": ["supported", "falsified", "open"]},
    }), MAX_HYPOTHESES),
    "discriminating_test": {"anyOf": [{"type": "null"}, _obj({
        "argv": _arr({"type": "string", "minLength": 1, "maxLength": 8000}, 100, 1),
        "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_PROBE_SECONDS},
    })]},
    "result": {"anyOf": [{"type": "null"}, _obj({
        "exit_code": {"type": "integer"}, "stdout": {"type": "string", "maxLength": 20000},
        "stderr": {"type": "string", "maxLength": 20000},
    })]},
    "diagnosis": {"anyOf": [{"type": "null"}, _obj({
        "hypothesis_id": {"anyOf": [{"type": "null"}, _ID]}, "summary": _TEXT,
        # An observation id, or the path of a file one of this record's observations cites (_consistency_errors).
        "evidence_refs": _arr({"type": "string", "minLength": 1, "maxLength": 1000}, 30, 1),
    })]},
    "exploratory_intervention": {"type": "boolean"},
    "intervention_reason": {"type": "string", "maxLength": 4000},
})

# What a diagnostic call returns: one record per subject it was asked to diagnose.
PROPOSAL = _obj({
    "schema_version": {"type": "integer", "enum": [RECORD_VERSION]},
    "task_id": {"type": "string", "maxLength": 80},
    "records": _arr(RECORD, 50),
})

_RECORD_VALIDATOR = Draft202012Validator(RECORD)


def record_hash(record: dict[str, Any]) -> str:
    return "sha256:" + hashlib.sha256(canonical_json(record).encode()).hexdigest()


def outcome_kind(record: dict[str, Any]) -> str:
    """confirmed | exploratory | unresolved, for a structurally valid record."""
    if record["exploratory_intervention"]:
        return "exploratory"
    return "confirmed" if record["diagnosis"] is not None else "unresolved"


_EVIDENCE_REF = re.compile(r"(^|/)diagnosis/evidence_refs/\d+: ")


def explain(line: str, observation_ids: list[str] | None = None) -> str:
    """Add how to write a field the 2026-10-16 builds kept getting wrong. In review records evidence_refs are file
    references; in a diagnosis record they are this record's observation ids, and the files sit in the observations."""
    if _EVIDENCE_REF.search(line):
        ids = f" ({', '.join(repr(i) for i in observation_ids)})" if observation_ids else ""
        return (line + f" -- diagnosis.evidence_refs lists ids of this record's observations{ids}; a file path "
                "belongs in observations[].evidence with its sha256")
    return line


def _schema_errors(value: Any) -> list[str]:
    ids = [o["id"] for o in value.get("observations", []) if isinstance(o, dict) and isinstance(o.get("id"), str)] \
        if isinstance(value.get("observations"), list) else []
    return [explain(line, ids) for line in schema_error_lines(_RECORD_VALIDATOR, value)]


def validate_record(value: Any, *, evidence_root: Path | None = None) -> list[str]:
    """Structural and internal-consistency errors; empty means structurally valid. Never an authorization.
    `evidence_root`, when known, lets an absolute evidence path be refused with the relative path to write."""
    if not isinstance(value, dict):
        return ["<root>: a diagnosis record must be a JSON object"]
    if value.get("schema_version") != RECORD_VERSION:
        return [f"schema_version: unsupported version {value.get('schema_version')!r}; this release reads "
                f"{RECORD_VERSION}"]
    errors = _schema_errors(value)
    if errors:
        return errors
    return _consistency_errors(value, evidence_root)


def _duplicates(values: list[str]) -> list[str]:
    seen, dup = set(), []
    for v in values:
        if v in seen and v not in dup:
            dup.append(v)
        seen.add(v)
    return dup


def _inside(path: str, root: Path | None) -> str | None:
    """`path` relative to `root` when it is an absolute path to something inside it, else None."""
    if root is None or not path.startswith("/"):
        return None
    for candidate, base in ((Path(path), root), (Path(path), root.resolve())):
        try:
            rel = candidate.relative_to(base).as_posix()
        except ValueError:
            continue
        return rel if safe_relative(rel) else None
    return None


def _relative_hint(path: str, root: Path | None) -> str:
    rel = _inside(path, root)
    return f"; write it as {rel!r}" if rel else ""


def relative_evidence_paths(record: Any, root: Path | None) -> None:
    """Rewrite, in place (idempotent; call it before storing a record that is then evaluated), absolute evidence paths that lie inside `root` to the relative path that names the same
    file; resolve_evidence still refuses symlinks, escapes and hash mismatches on the result. The packets hand roles
    absolute paths, and 7 records on 2026-10-16 were refused for copying one. A path outside the root is left as
    written and refused.

    A bare 64-hex digest gets its `sha256:` prefix: all 22 recovery-plan rejections of 2026-10-19..23 were this, on
    hashes the controller itself issued. resolve_evidence still compares the result with the file's content, so a
    wrong digest is refused as before."""
    if not isinstance(record, dict) or not isinstance(record.get("observations"), list):
        return
    for obs in record["observations"]:
        for entry in (obs.get("evidence") if isinstance(obs, dict) else None) or []:
            if isinstance(entry, dict) and isinstance(entry.get("sha256"), str) and _BARE_DIGEST.match(entry["sha256"]):
                entry["sha256"] = "sha256:" + entry["sha256"]
            if isinstance(entry, dict) and isinstance(entry.get("path"), str):
                rel = _inside(entry["path"], root)
                if rel:
                    entry["path"] = rel
    diagnosis = record.get("diagnosis")
    if isinstance(diagnosis, dict) and isinstance(diagnosis.get("evidence_refs"), list):
        diagnosis["evidence_refs"] = [_inside(ref, root) or ref if isinstance(ref, str) else ref
                                      for ref in diagnosis["evidence_refs"]]


def _consistency_errors(r: dict[str, Any], evidence_root: Path | None = None) -> list[str]:
    errors: list[str] = []
    observations = {o["id"] for o in r["observations"]}
    for name, values in (("observation id", [o["id"] for o in r["observations"]]),
                         ("hypothesis id", [h["id"] for h in r["hypotheses"]]),
                         ("hypothesis cause_key", [h["cause_key"] for h in r["hypotheses"]])):
        for dup in _duplicates(values):
            errors.append(f"duplicate {name} {dup!r}: two hypotheses cannot stand in for distinct causes")
    for obs in r["observations"]:
        for ev in obs["evidence"]:
            if not safe_relative(ev["path"]):
                errors.append(f"observation {obs['id']}: evidence path {ev['path']!r} must be relative, inside the "
                              "evidence root, with no '..' and no URL" + _relative_hint(ev["path"], evidence_root))
    level, hypotheses, diagnosis = r["level"], r["hypotheses"], r["diagnosis"]
    if r["discriminating_test"] is not None:
        for h in hypotheses:
            for side in ("supports", "falsifies"):
                if not any(h[side][k] for k in ("exit_codes", "stdout_contains", "stderr_contains")):
                    errors.append(f"hypothesis {h['id']} {side} predicts nothing: with a discriminating_test, give "
                                  "exit_codes, stdout_contains or stderr_contains")
            # A falsified cause is excluded for good, so falsifying must take output only the test's own logic prints:
            # an exit code alone also matches a test that crashed in the probe's environment (a resource limit, a
            # missing file) and would rule a cause out on no evidence about it.
            f = h["falsifies"]
            if f["exit_codes"] and not (f["stdout_contains"] or f["stderr_contains"]):
                errors.append(f"hypothesis {h['id']} falsifies on an exit code alone: add stdout_contains or "
                              "stderr_contains text that only the test's own logic prints (a crash also exits "
                              "nonzero, and a falsified cause can never be reopened)")
    by_id = {h["id"]: h for h in hypotheses}
    exploring = r["exploratory_intervention"]
    if exploring and not r["intervention_reason"].strip():
        errors.append("exploratory_intervention needs a nonempty intervention_reason")
    if exploring and diagnosis is not None:
        errors.append("an exploratory intervention cannot also claim a confirmed diagnosis: set diagnosis null")
    if diagnosis is not None:
        # Review records cite files in evidence_refs; models carry that habit here (2026-10-16: 30+ rejections). A path
        # that one of this record's observations cites names that observation unambiguously, and its file is still
        # resolved and hash-checked through the observation. Anything else cites nothing.
        cited = {ev["path"] for o in r["observations"] for ev in o["evidence"]}
        dangling = [ref for ref in diagnosis["evidence_refs"] if ref not in observations and ref not in cited]
        if dangling:
            errors.append(f"diagnosis cites {dangling}, which are neither observation ids of this record "
                          f"({sorted(observations)}) nor files its observations cite; cite an observation, and put "
                          "each file in observations[].evidence with its sha256")
    if level == 0:
        if exploring or diagnosis is None:
            errors.append("level 0 is the fast path for a cause the evidence already shows: it needs a diagnosis "
                          "citing that evidence, and cannot be exploratory or unresolved")
        elif diagnosis["hypothesis_id"] is not None and diagnosis["hypothesis_id"] not in by_id:
            errors.append(f"diagnosis names unknown hypothesis {diagnosis['hypothesis_id']!r}")
        return errors
    if not MIN_HYPOTHESES <= len(hypotheses) <= MAX_HYPOTHESES:
        errors.append(f"level {level} needs {MIN_HYPOTHESES}-{MAX_HYPOTHESES} competing hypotheses, got "
                      f"{len(hypotheses)}")
    # Predictions are about the discriminating test's output; with no test (an unresolved or exploratory record)
    # there is nothing for them to discriminate, and a confirmed record without one is refused below.
    tested = r["discriminating_test"] is not None
    for h in hypotheses if tested else []:
        if h["supports"] == h["falsifies"]:
            errors.append(f"hypothesis {h['id']} predicts the same observation for support and falsification")
    if tested and len(hypotheses) > 1 and len({canonical_json(h["supports"]) for h in hypotheses}) == 1:
        errors.append("every hypothesis predicts the same supporting observation: the test cannot discriminate")
    if diagnosis is None:
        return errors
    selected = diagnosis["hypothesis_id"]
    if selected is None:
        errors.append(f"a level {level} diagnosis must name the hypothesis it confirms (hypothesis_id)")
        return errors
    if selected not in by_id:
        errors.append(f"diagnosis names unknown hypothesis {selected!r}")
        return errors
    if by_id[selected]["status"] != "supported":
        errors.append(f"diagnosis selects hypothesis {selected}, whose status is {by_id[selected]['status']}")
    if not any(h["status"] == "falsified" for h in hypotheses if h["id"] != selected):
        errors.append("a confirmed diagnosis needs at least one competing hypothesis falsified by the same test")
    if r["discriminating_test"] is None or r["result"] is None:
        errors.append("a confirmed level 1/2 diagnosis needs the discriminating_test and its result")
    return errors


def safe_relative(path: str) -> bool:
    if "://" in path or path.startswith(("/", "~", "\\")) or "\\" in path or "\x00" in path:
        return False
    parts = Path(path).parts
    return bool(parts) and all(p not in {"..", ""} for p in parts)


# ----- predicates -------------------------------------------------------------------------------------------------
@dataclass
class Observed:
    """What the controller itself observed running a discriminating test. `complete` is False for a timeout,
    cancellation, launch failure, sandbox kill, oversized output or an interrupted run: never evidence of anything."""
    exit_code: int | None
    stdout: str
    stderr: str
    complete: bool
    failure: str = ""


def matches(prediction: dict[str, Any], observed: Observed) -> bool:
    """All specified predicates, conjunctively. An incomplete observation matches nothing."""
    if not observed.complete or observed.exit_code is None:
        return False
    return ((not prediction["exit_codes"] or observed.exit_code in prediction["exit_codes"])
            and all(n in observed.stdout for n in prediction["stdout_contains"])
            and all(n in observed.stderr for n in prediction["stderr_contains"]))


def compute_statuses(record: dict[str, Any], observed: Observed | None) -> dict[str, str]:
    """supported / falsified / open / contradictory per hypothesis, from actual output only."""
    out = {}
    for h in record["hypotheses"]:
        if observed is None:
            out[h["id"]] = "open"
            continue
        sup, fal = matches(h["supports"], observed), matches(h["falsifies"], observed)
        out[h["id"]] = "contradictory" if sup and fal else "supported" if sup else "falsified" if fal else "open"
    return out


# ----- evaluation (the gate) ----------------------------------------------------------------------------------------
@dataclass
class Scope:
    """What the evaluating authority requires the record to be about."""
    task_id: str | None
    subject_id: str | None
    revision: str
    min_level: int = 0
    excluded_causes: frozenset[str] = frozenset()


@dataclass
class Evaluation:
    patch_allowed: bool
    decision: str | None  # diagnosed | exploratory | None
    kind: str  # confirmed | exploratory | unresolved | invalid
    reason_codes: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    statuses: dict[str, str] = field(default_factory=dict)
    evidence: list[dict[str, Any]] = field(default_factory=list)
    probe: dict[str, Any] | None = None

    def deny(self, code: str, message: str) -> None:
        self.patch_allowed, self.decision = False, None
        if code not in self.reason_codes:
            self.reason_codes.append(code)
        self.errors.append(message)

    def as_dict(self) -> dict[str, Any]:
        return {"patch_allowed": self.patch_allowed, "decision": self.decision, "kind": self.kind,
                "reason_codes": self.reason_codes, "errors": self.errors, "computed_statuses": self.statuses,
                "evidence": self.evidence, "probe": self.probe}


def resolve_evidence(root: Path, entry: dict[str, str], allowed: dict[str, str] | None) -> tuple[Path | None, str]:
    """(file, "") when `entry` names a regular file inside `root` whose content hash matches, else (None, reason).
    With `allowed` (path -> sha256 from the controller's evidence index), the path must also be indexed there."""
    path = entry["path"]
    if not safe_relative(path):
        return None, "evidence_path_unsafe"
    base = root.resolve()
    candidate = base / path
    try:
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError):
        return None, "evidence_missing"
    if not resolved.is_relative_to(base):
        return None, "evidence_escape"
    probe = base
    for part in Path(path).parts:  # no symlink anywhere on the way, even one that stays inside the root
        probe = probe / part
        if probe.is_symlink():
            return None, "evidence_symlink"
    if not resolved.is_file():
        return None, "evidence_missing"
    if allowed is not None and path not in allowed:
        return None, "evidence_not_indexed"
    if allowed is not None and allowed[path] != entry["sha256"]:
        return None, "evidence_hash_mismatch"
    digest = "sha256:" + hashlib.sha256(resolved.read_bytes()).hexdigest()
    if digest != entry["sha256"]:
        return None, "evidence_hash_mismatch"
    return resolved, ""


ProbeRunner = Callable[[dict[str, Any], dict[str, Any]], Observed]


def evaluate(record: Any, scope: Scope, *, evidence_root: Path, allowed: dict[str, str] | None,
             run_probe: ProbeRunner | None) -> Evaluation:
    """The authorization decision for one record. `allowed` is the controller's evidence index for this subject
    (None for standalone use, where every file under `evidence_root` is eligible). `run_probe(record, test)` runs the
    discriminating test in isolation and returns what actually happened; None means no probe may run here."""
    # Judged on a copy whose in-root absolute paths are relative: the caller's record stays as written, so a
    # receipt hashing it matches the file it came from. Callers that persist a record normalize it first.
    record = copy.deepcopy(record)
    relative_evidence_paths(record, evidence_root)
    errors = validate_record(record, evidence_root=evidence_root)
    if errors:
        ev = Evaluation(False, None, "invalid", ["invalid_record"], errors)
        return ev
    kind = outcome_kind(record)
    ev = Evaluation(True, "exploratory" if kind == "exploratory" else "diagnosed", kind)
    s = record["scope"]
    if scope.task_id is not None and s["task_id"] != scope.task_id:
        ev.deny("scope_task_mismatch", f"record is scoped to task {s['task_id']}, not {scope.task_id}")
    if scope.subject_id is not None and s["subject_id"] != scope.subject_id:
        ev.deny("scope_subject_mismatch", f"record is scoped to {s['subject_id']}, not {scope.subject_id}")
    if s["revision"] != scope.revision:
        ev.deny("stale_revision", f"record is bound to revision {s['revision']}, the pre-fix baseline is "
                                  f"{scope.revision}")
    if record["level"] < scope.min_level:
        ev.deny("level_too_low", f"this failure family requires level {scope.min_level}; the record is level "
                                 f"{record['level']}")
    for obs in record["observations"]:
        for entry in obs["evidence"]:
            _, problem = resolve_evidence(evidence_root, entry, allowed)
            ev.evidence.append({"observation": obs["id"], "path": entry["path"], "sha256": entry["sha256"],
                                "verified": not problem, "problem": problem})
            if problem:
                ev.deny(problem, f"observation {obs['id']} evidence {entry['path']!r}: {problem}")
    reported = {h["id"]: h for h in record["hypotheses"]}
    for h in record["hypotheses"]:
        if h["cause_key"] in scope.excluded_causes and h["status"] != "falsified":
            ev.deny("falsified_cause_reopened", f"cause {h['cause_key']} was falsified earlier in this failure "
                                                f"family; it cannot be {h['status']} again")
    diagnosis = record["diagnosis"]
    if diagnosis is not None and diagnosis["hypothesis_id"] is not None:
        if reported[diagnosis["hypothesis_id"]]["cause_key"] in scope.excluded_causes:
            ev.deny("falsified_cause_selected", "the selected cause was falsified earlier in this failure family")
    if kind == "unresolved":
        ev.deny("unresolved", "no hypothesis is confirmed and the record is not an exploratory intervention")
    if kind != "confirmed" or record["level"] == 0:
        ev.statuses = {h["id"]: "open" for h in record["hypotheses"]}
        return ev
    # Levels 1/2, confirmed: the controller runs the test itself and ignores the reported statuses and result.
    if run_probe is None:
        ev.deny("probe_unavailable", "no isolated probe execution is available here, so nothing can confirm it")
        return ev
    if not ev.patch_allowed:
        return ev  # never spend a probe on a record already refused
    observed = run_probe(record, record["discriminating_test"])
    ev.probe = {"exit_code": observed.exit_code, "complete": observed.complete, "failure": observed.failure,
                "stdout_sha256": "sha256:" + hashlib.sha256(observed.stdout.encode()).hexdigest(),
                "stderr_sha256": "sha256:" + hashlib.sha256(observed.stderr.encode()).hexdigest()}
    if not observed.complete:
        ev.deny("probe_incomplete", f"the discriminating test did not complete: {observed.failure}")
    ev.statuses = compute_statuses(record, observed)
    return _judge(record, ev)


def _judge(record: dict[str, Any], ev: Evaluation) -> Evaluation:
    selected = record["diagnosis"]["hypothesis_id"]
    statuses = ev.statuses
    contradictory = sorted(h for h, s in statuses.items() if s == "contradictory")
    if contradictory:
        ev.deny("contradictory_prediction", f"hypotheses {contradictory} matched both their supporting and "
                                            "falsifying predictions: the test does not decide them")
    if statuses.get(selected) != "supported":
        ev.deny("selected_not_supported", f"the actual output does not support {selected} "
                                          f"(computed: {statuses.get(selected)})")
    competitors = {h: s for h, s in statuses.items() if h != selected}
    if not any(s == "falsified" for s in competitors.values()):
        ev.deny("no_competitor_falsified", "the test falsified no competing hypothesis, so it did not discriminate")
    if any(s == "supported" for s in competitors.values()):
        ev.deny("competitor_also_supported", "a competing hypothesis is supported by the same output")
    return ev


def falsified_cause_keys(record: dict[str, Any], statuses: dict[str, str]) -> list[str]:
    """Causes the controller's own observation falsified (never a reported status)."""
    return sorted(h["cause_key"] for h in record["hypotheses"] if statuses.get(h["id"]) == "falsified")


def json_result(errors: list[str]) -> dict[str, Any]:
    return {"schema_version": RECORD_VERSION, "valid": not errors, "validation_scope": "record", "errors": errors}


def load_json_file(path: str | Path) -> tuple[Any, str | None]:
    try:
        return json.loads(Path(path).read_text(encoding="utf-8")), None
    except FileNotFoundError:
        return None, f"<file>: cannot read {path}: no such file"
    except (OSError, UnicodeDecodeError) as exc:
        return None, f"<file>: cannot read {path}: {type(exc).__name__}"
    except json.JSONDecodeError as exc:
        return None, f"<file>: not JSON ({exc.msg} at line {exc.lineno})"
