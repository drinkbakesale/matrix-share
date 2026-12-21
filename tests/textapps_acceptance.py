#!/usr/bin/env python3
"""Acceptance runner for the tablet's Messages and Web apps.

Usage: textapps_acceptance.py --candidate DIR --cases scenarios.json --output FILE

Runs tests/textapps_system.mjs, which materializes every case of the frozen
scenarios file against production code (only the outside world is doubled:
see tests/textapps/lib.mjs). Every case id in the scenarios file is always
reported; a case that is missing, duplicated, skipped, crashed or timed out is
a failure. Raster frames, traces and timing samples are stored beside the
output file in <output stem>-artifacts/.
"""
import argparse, json, pathlib, shutil, subprocess, sys

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--candidate", required=True)
    p.add_argument("--cases", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--only", default="", help="comma-separated case names (development only; unlisted cases are then reported as failed)")
    a = p.parse_args()
    cand = pathlib.Path(a.candidate).resolve()
    out = pathlib.Path(a.output).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    artifacts = out.parent / (out.stem + "-artifacts")
    artifacts.mkdir(parents=True, exist_ok=True)
    ids = [c["id"] for c in json.loads(pathlib.Path(a.cases).read_text())["cases"]]
    raw = artifacts / "node-result.json"
    raw.unlink(missing_ok=True)
    node = shutil.which("node")
    rows, error = [], ""
    if node is None:
        error = "node is not on PATH"
    else:
        cmd = [node, str(cand / "tests" / "textapps_system.mjs"), "--candidate", str(cand), "--cases", str(pathlib.Path(a.cases).resolve()), "--artifacts", str(artifacts), "--result", str(raw)]
        if a.only:
            cmd += ["--only", a.only]
        try:
            run = subprocess.run(cmd, cwd=cand, capture_output=True, text=True, timeout=3300)
            (artifacts / "runner.log").write_text(run.stdout + "\n--- stderr ---\n" + run.stderr)
            if run.returncode not in (0, 1):
                error = f"runner exit {run.returncode}: {run.stderr[-600:]}"
        except subprocess.TimeoutExpired:
            error = "runner timed out after 3300s"
        try:
            rows = json.loads(raw.read_text())["assertions"]
        except Exception as e:  # noqa: BLE001 - any unreadable result is a failure of every case
            error = error or f"no readable result: {e}"
    result = []
    for tid in ids:
        found = [r for r in rows if r.get("id") == tid]
        row = found[0] if len(found) == 1 else None
        if error or row is None or row.get("status") not in ("passed", "failed"):
            row = {"id": tid, "status": "failed", "detail": error or "missing, duplicate or invalid result (a case that did not run is a failure)"}
        result.append({"id": tid, "status": row["status"], "detail": str(row.get("detail", ""))[:4000]})
    out.write_text(json.dumps({"assertions": result}, indent=1))
    sys.exit(0 if all(r["status"] == "passed" for r in result) else 1)

if __name__ == "__main__":
    main()
