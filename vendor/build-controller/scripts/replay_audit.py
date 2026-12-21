#!/usr/bin/env python3
"""Audit replays (A30): sanitized fixtures from the audit's task sources, and an isolated replay report.

    .venv/bin/python scripts/replay_audit.py fixtures --audit ~/Documents/controller-audit-2026-09-16
    .venv/bin/python scripts/replay_audit.py run --out ~/Documents/controller-audit-2026-09-16/replay-2026-09-16

`fixtures` writes tests/fixtures/replay/*.json (IDs, kinds, profiles and links only). `run` replays each fixture under
the legacy policy those tasks ran with and under the recovery coordinator, each in a temporary state root with fake
providers, and writes replay-report.json and replay-report.md to --out, which must be outside this repository.
Nothing here reads or writes the live controller state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO / "tests"), str(REPO / "src")]

# (task, contract version, audit events replayed, scenario)
FIXTURE_SET = [
    ("t-20260915-0e8a8ea2", 2, "557-603", {}),
    ("t-20260915-dddd9356", 1, "589-613 (612)", {"builder_timeout_first": True}),
    ("t-20260915-fd7b795d", 1, "364-395 (clean baseline)", {"via_architect": True}),
]
REMOVED = ["request text", "objective, non-goals, assumptions, invariants and completion requirements",
           "requirement behavior, rationale, acceptance rule and limitations", "argv, expected test IDs and oracle files",
           "manual evidence criteria text (a placeholder stands in and must survive migration verbatim)",
           "risk tags, protected paths and expected change areas"]


def make_fixtures(audit: Path, out: Path) -> list[Path]:
    evidence = json.loads((audit / "evidence.json").read_text())
    projects = {t["task_id"]: Path(t["repo_path"]).name for t in evidence["tasks"]}
    out.mkdir(parents=True, exist_ok=True)
    written = []
    for task_id, version, events, scenario in FIXTURE_SET:
        source = audit / "task-sources" / task_id / f"v{version}" / "contract.json"
        contract = json.loads(source.read_text())
        fixture = {
            "fixture_version": 1, "task_id": task_id, "project": projects.get(task_id, "unknown"),
            "contract_version": contract["contract_version"], "replays_events": events, "scenario": scenario,
            "source": {"path": str(source.relative_to(audit)), "sha256": hashlib.sha256(source.read_bytes()).hexdigest()},
            "removed": REMOVED,
            "requirements": [{k: r[k] for k in ("id", "criticality", "evidence_kind", "origin", "verification_ids")}
                             for r in contract["requirements"]],
            "verification_specs": [{k: s[k] for k in ("id", "kind", "environment_profile", "network_policy",
                                                      "requirement_ids", "oracle_state")}
                                   for s in contract["verification_specs"]],
        }
        path = out / f"{task_id}.json"
        path.write_text(json.dumps(fixture, indent=1, sort_keys=True) + "\n")
        written.append(path)
    return written


def run_all(out: Path) -> dict:
    import replay  # tests/replay.py

    if REPO in out.resolve().parents or out.resolve() == REPO:
        raise SystemExit(f"--out must be outside the repository ({REPO})")
    results = []
    for task_id, _version, _events, scenario in FIXTURE_SET:
        modes = ["recovery"] if scenario.get("via_architect") else ["legacy", "recovery"]
        for mode in modes:
            with tempfile.TemporaryDirectory(prefix="bc-replay-") as tmp:
                started = time.time()
                summary = replay.run(Path(tmp), task_id, mode)
                summary["seconds"] = round(time.time() - started, 1)
                summary["verdicts"] = replay.verdicts(summary)
                results.append(summary)
    from buildctl.release import identity

    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO, capture_output=True, text=True).stdout.strip()
    report = {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "repository_head": head,
              "release": {k: v for k, v in identity().items() if k != "files"},
              "all_invariants_hold": all(all(v["holds"] for v in r["verdicts"]) for r in results),
              "note": "Replays prove routing and safety invariants against sanitized fixtures with fake providers. "
                      "They do not show that the original projects build or would be accepted now.",
              "results": results}
    out.mkdir(parents=True, exist_ok=True)
    (out / "replay-report.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    (out / "replay-report.md").write_text(markdown(report))
    return report


def markdown(report: dict) -> str:
    lines = ["# Controller audit replay", "", f"Generated {report['generated_at']} at `{report['repository_head']}` "
             f"(release `{report['release']['release_id']}`).", "", report["note"], "",
             f"**All invariants hold: {report['all_invariants_hold']}**", "",
             "| Task | Mode | Final state | Roles | Builder repairs | INFRA findings to builder | Episodes |",
             "|---|---|---|---|---:|---:|---|"]
    for r in report["results"]:
        episodes = "; ".join(f"{e['component']} ({e['owner']}, cycles {e['cycles_started']}, failed "
                             f"{e['failed_cycles']}, {e['status']})" for e in r["episodes"]) or "none"
        lines.append(f"| {r['fixture']} v{r['contract_version_replayed']} | {r['mode']} | {r['final_state']} | "
                     f"{', '.join(r['roles'])} | {r['builder_repairs']} | {r['infra_findings_sent_to_builder']} | "
                     f"{episodes} |")
    lines += ["", "## Invariants", ""]
    for r in report["results"]:
        for v in r["verdicts"]:
            lines.append(f"- {'PASS' if v['holds'] else 'FAIL'} — {r['fixture']} ({r['mode']}): {v['invariant']}")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    fixtures = sub.add_parser("fixtures")
    fixtures.add_argument("--audit", type=Path, required=True)
    fixtures.add_argument("--out", type=Path, default=REPO / "tests" / "fixtures" / "replay")
    runner = sub.add_parser("run")
    runner.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "fixtures":
        for path in make_fixtures(args.audit.expanduser(), args.out):
            print(path)
        return 0
    report = run_all(args.out.expanduser())
    print(json.dumps({"all_invariants_hold": report["all_invariants_hold"], "out": str(args.out)}, indent=2))
    return 0 if report["all_invariants_hold"] else 1


if __name__ == "__main__":
    sys.exit(main())
