"""Scripted fake agent process used by the offline suite.

Script JSON: {"steps": {"<role>": [step, ...]}}. Each invocation consumes the next step for
its role (cursor stored beside the script, under a file lock) and appends start/end records
to invocations.jsonl. Step keys: writes, deletes, write_abs, sleep_seconds, result,
result_raw, usage, error_kind, error_message, exit_code.

A builder call with the diagnostic profile takes its steps from "builder_diagnosis" and is logged under that role.
When the script has no such list, the fixture answers with ${diagnosis:<subject>} for every subject in the request
context (the controller still verifies path, index, hash, level and history).
Placeholders: ${evidence:<subject>:<n or path>} is one of the subject's evidence entries ({path, sha256};
${evidence:<n>} for the request's diagnosis_subject);
${level0:<subject>} is a level-0 record on the subject's own evidence; ${level0} uses the request's
diagnosis_subject (a recovery episode); ${diagnosis[:<subject>]} is the smallest record the subject's minimum level
admits (level 0, or a labelled exploratory record at level 1/2) and is the default above. A diagnosis step with
"fixture_for_rest": true adds that record for every subject its own records do not cover.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import sys
import time
import uuid
from pathlib import Path
from typing import Any


def _locked_update(path: Path, update):
    path.touch(exist_ok=True)
    with open(path, "r+", encoding="utf-8") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        text = handle.read()
        data = json.loads(text) if text.strip() else {}
        result = update(data)
        handle.seek(0)
        handle.truncate()
        handle.write(json.dumps(data))
        handle.flush()
        return result


def _log(script: Path, record: dict[str, Any]) -> None:
    with open(script.parent / "invocations.jsonl", "a", encoding="utf-8") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        handle.write(json.dumps({"ts": time.time(), **record}) + "\n")


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _subject(ctx: dict[str, Any], sid: str) -> dict[str, Any]:
    for subject in ctx.get("subjects", []):
        if subject["id"] == sid:
            return subject
    raise KeyError(f"no diagnosis subject {sid} in the request context")


def level0_record(ctx: dict[str, Any], sid: str) -> dict[str, Any]:
    subject = _subject(ctx, sid)
    own = [e for e in subject["evidence"] if e["path"] == f"findings/{sid}.json"] or subject["evidence"][:1]
    return {"schema_version": 1, "diagnosis_id": f"D-{sid}", "scope": {
        "task_id": ctx["task_id"], "subject_id": sid, "failure_key": subject["family"],
        "revision": ctx["diagnosis_revision"]}, "level": 0,
        "observations": [{"id": "O-1", "summary": f"controller record of {sid} names the defect", "evidence": own}],
        "hypotheses": [], "discriminating_test": None, "result": None,
        "diagnosis": {"hypothesis_id": None, "summary": f"fixture: the cause is what {sid} records",
                      "evidence_refs": ["O-1"]}, "exploratory_intervention": False, "intervention_reason": ""}


def fixture_record(ctx: dict[str, Any], sid: str) -> dict[str, Any]:
    """The smallest record the subject's minimum level admits: level 0 on its own evidence, or (level 1/2) a labelled
    exploratory intervention, which authorizes without a probe. Causes already falsified in the family are carried
    as falsified with their identities unchanged; the open hypotheses are new mechanisms with their own keys."""
    record = level0_record(ctx, sid)
    subject = _subject(ctx, sid)
    level = int(subject.get("minimum_level", 0))
    if level == 0:
        return record
    falsified = sorted(set(subject.get("falsified_causes") or ctx.get("falsified_causes") or []))[:4]

    def hyp(i: int, key: str, statement: str, status: str) -> dict[str, Any]:
        return {"id": f"H-{i}", "cause_key": key, "statement": statement,
                "supports": {"exit_codes": [0], "stdout_contains": [f"H{i}_YES"], "stderr_contains": []},
                "falsifies": {"exit_codes": [0], "stdout_contains": [f"H{i}_NO"], "stderr_contains": []},
                "status": status}

    hypotheses = [hyp(i, key, f"{key}, falsified earlier by the controller's own test", "falsified")
                  for i, key in enumerate(falsified, 1)]
    new = (f"fixture-mechanism-{n}" for n in range(1, 20) if f"fixture-mechanism-{n}" not in falsified)
    while len(hypotheses) < len(falsified) + 3:
        key = next(new)
        hypotheses.append(hyp(len(hypotheses) + 1, key, f"{key}: a mechanism not among the falsified causes", "open"))
    return {**record, "level": level, "hypotheses": hypotheses, "diagnosis": None, "exploratory_intervention": True,
            "intervention_reason": "fixture: a bounded experiment"}


def expand(value: Any, ctx: dict[str, Any]) -> Any:
    if isinstance(value, str):
        if value.startswith("${evidence:") and value.endswith("}"):
            inner = value[11:-1]
            sid, key = inner.rsplit(":", 1) if ":" in inner else (ctx["diagnosis_subject"], inner)
            entries = _subject(ctx, sid)["evidence"]
            if key.isdigit():
                return entries[int(key)]
            return next(e for e in entries if e["path"] == key)
        if value.startswith("${level0:") and value.endswith("}"):
            return level0_record(ctx, value[9:-1])
        if value == "${level0}":  # recovery: the episode is the subject
            return level0_record(ctx, ctx["diagnosis_subject"])
        if value == "${diagnosis_bare_hashes}":  # what 22 Astra plans wrote on 2026-10-19..23: digests, no prefix
            record = fixture_record(ctx, ctx["diagnosis_subject"])
            for obs in record["observations"]:
                obs["evidence"] = [{**e, "sha256": e["sha256"].removeprefix("sha256:")} for e in obs["evidence"]]
            return record
        if value == "${diagnosis}" or (value.startswith("${diagnosis:") and value.endswith("}")):
            return fixture_record(ctx, value[12:-1] if value.startswith("${diagnosis:") else ctx["diagnosis_subject"])
        if value == "${binding}":
            return ctx.get("binding")
        if value == "${all_verified}":
            return [{"requirement_id": rid, "status": "verified", "evidence_refs": refs[:1] or ["diff"],
                     "explanation": "scripted"} for rid, refs in ctx.get("requirement_evidence", {}).items()]
        if value == "${outstanding_findings}":
            return list(ctx.get("outstanding_finding_ids", []))
        if value.startswith("${") and value.endswith("}") and isinstance(ctx.get(value[2:-1]), int):
            return ctx[value[2:-1]]  # a whole-value integer placeholder keeps its type (recovery plan cycle)
        for key, replacement in ctx.items():
            if isinstance(replacement, (str, int)):
                value = value.replace("${" + key + "}", str(replacement))
        return value
    if isinstance(value, list):
        return [expand(v, ctx) for v in value]
    if isinstance(value, dict):
        return {(expand(k, ctx) if isinstance(k, str) else k): expand(v, ctx) for k, v in value.items()}
    return value


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--script", required=True)
    parser.add_argument("--request", required=True)
    args = parser.parse_args()
    script = Path(args.script)
    req = json.loads(Path(args.request).read_text())
    role = req["role"]
    all_steps = json.loads(script.read_text())["steps"]
    unit = (req.get("context") or {}).get("unit_id")
    if role == "builder" and unit and f"builder:{unit}" in all_steps:
        role = f"builder:{unit}"  # a parallel unit (parallel.py) is scripted under its own id
    if req.get("profile") == "diagnostic" and req.get("schema_name") in {"severity_triage", "fix_confirmation",
                                                                          "build_plan"}:
        role = req["schema_name"]  # the severity auditor's calls (triage.py) are scripted under their purpose
    elif req.get("profile") == "diagnostic":
        role = "builder_diagnosis"
        if role not in all_steps:  # fixture default: level 0 per subject, citing the subject's own evidence
            all_steps[role] = [{"result": {"schema_version": 1, "task_id": "${task_id}", "records": [
                "${diagnosis:" + s["id"] + "}" for s in req["context"].get("subjects", [])]}}] * 1000
    steps = all_steps.get(role, [])

    def take(cursor: dict[str, int]) -> int:
        index = cursor.get(role, 0)
        cursor[role] = index + 1
        return index

    index = _locked_update(script.parent / "fake_cursor.json", take)
    ctx = dict(req["context"])
    ctx.update(output_dir=req["cwd"], cwd=req["cwd"])
    session = req.get("resume_session_id") or req.get("new_session_id") or f"fake-{uuid.uuid4()}"
    concurrent: list[int] = []
    if req["role"] == "builder" and req.get("profile") != "diagnostic":
        def register(active: dict[str, Any]) -> list[int]:
            others = [pid for pid in active.get("pids", []) if pid != os.getpid() and _alive(pid)]
            active["pids"] = [*others, os.getpid()]
            return others
        concurrent = _locked_update(script.parent / "active_builders.json", register)
    _log(script, {"event": "start", "role": role, "index": index, "call_id": req["call_id"], "pid": os.getpid(),
                  "model": req["model"], "resume_session_id": req.get("resume_session_id"),
                  "session_id": session, "context": ctx, "concurrent_builders": concurrent,
                  "prompt_file": str(Path(req["attempt_dir"]) / "prompt.txt")})
    print(json.dumps({"type": "session", "session_id": session}), flush=True)
    if index >= len(steps):
        print(json.dumps({"type": "error", "error_kind": "provider_error",
                          "message": f"fake script exhausted for role {role} at step {index}"}), flush=True)
        _log(script, {"event": "end", "role": role, "index": index, "exhausted": True})
        return 97
    step = expand(steps[index], ctx)
    if step.get("fixture_for_rest") and isinstance(step.get("result"), dict):
        # A scripted diagnosis for some subjects; the fixture record for every other subject in the request.
        covered = {r["scope"]["subject_id"] for r in step["result"].get("records", []) if isinstance(r, dict)}
        step["result"]["records"] += [fixture_record(ctx, s["id"]) for s in ctx.get("subjects", [])
                                      if s["id"] not in covered]
    cwd = Path(req["cwd"])
    for rel, content in step.get("writes", {}).items():
        target = cwd / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
    for rel in step.get("deletes", []):
        (cwd / rel).unlink(missing_ok=True)
    for path, content in step.get("write_abs", {}).items():
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            os.chmod(target, 0o644)
        target.write_text(content)
    for path, patches in step.get("patch_json_abs", {}).items():
        target = Path(path)
        data = json.loads(target.read_text())
        for dotted, value in patches.items():
            node = data
            parts = dotted.split(".")
            for part in parts[:-1]:
                node = node[int(part)] if isinstance(node, list) else node[part]
            if isinstance(node, list):
                node[int(parts[-1])] = value
            else:
                node[parts[-1]] = value
        os.chmod(target, 0o644)
        target.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")
    deadline = time.time() + float(step.get("sleep_seconds", 0))
    while time.time() < deadline:
        time.sleep(0.05)
    usage = step.get("usage", {"input_tokens": 1000, "output_tokens": 100})
    if step.get("error_kind"):
        print(json.dumps({"type": "error", "error_kind": step["error_kind"],
                          "message": step.get("error_message", step["error_kind"])}), flush=True)
        code = int(step.get("exit_code", 1))
    elif "result_raw" in step:
        print(json.dumps({"type": "result", "raw": step["result_raw"], "usage": usage}), flush=True)
        code = int(step.get("exit_code", 0))
    else:
        result = step.get("result")
        if isinstance(result, dict) and isinstance(result.get("binding"), dict):
            result["binding"] = {**result["binding"], **step.get("binding_overrides", {})}
        print(json.dumps({"type": "result", "structured_output": result, "usage": usage}), flush=True)
        code = int(step.get("exit_code", 0))
    if req["role"] == "builder" and req.get("profile") != "diagnostic":
        _locked_update(script.parent / "active_builders.json",
                       lambda active: active.update(pids=[p for p in active.get("pids", []) if p != os.getpid()]))
    _log(script, {"event": "end", "role": role, "index": index, "call_id": req["call_id"], "exit_code": code})
    return code


if __name__ == "__main__":
    sys.exit(main())
