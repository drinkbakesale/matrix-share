#!/usr/bin/env python3
"""Recovery release: isolated pre-deployment checks, and the ordered live procedure.

    .venv/bin/python scripts/release.py plan --out ~/Documents/controller-audit-2026-09-16/release-plan
    .venv/bin/python scripts/release.py procedure

`plan` reads live state and never writes it: the live database is read through SQLite's online backup API from a
read-only connection. Everything it produces goes under --out (outside this repository and outside the live state root):

1. identity: the new release (this tree) and the old one (the live checkout's loaded source, compared with the audited
   baseline commit);
2. a database backup, and the backup migrated on a copy (schema version, row counts of every original table, integrity);
3. the proposed config.toml and policy.json for the new release, with diffs against the live files;
4. smoke checks with the new code on the migrated copy: inbox, workers, status of every task, and a read-only
   recovery-migrate preview of every BLOCKED task;
5. rollback: the baseline code, extracted from Git, reading a second migrated copy (inbox and status of every task),
   and the baseline refusing the new config (why config changes wait until old workers have stopped);
6. the staged skill diff against the installed skills.

`procedure` prints the live steps in order, each with its gate. This script never drains, stops, installs, migrates or
starts anything live.
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import time
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "src"))

HOME = Path.home()
LIVE_STATE = HOME / ".local/state/agent-build-controller"
LIVE_CONFIG = HOME / ".config/agent-build-controller/config.toml"
LIVE_CHECKOUT = HOME / "Projects/agent-build-controller"
BASELINE = "9c2a797"  # the audited runtime source, committed verbatim on the recovery-coordinator branch
SKILLS = HOME / ".codex/skills"
ORIGINAL_TABLES = ["tasks", "events", "calls", "verifications", "reviews", "findings", "contract_versions",
                   "candidates", "decisions", "budget_entries", "worker_leases", "reviewer_certifications",
                   "disagreements"]
WORKERS = [f"com.local.agent-build-controller.worker.{k}" for k in (1, 2, 3)]


def source_hash(package: Path) -> dict[str, Any]:
    from buildctl.util import sha256_file, sha256_json

    files = {p.relative_to(package).as_posix(): sha256_file(p) for p in sorted(package.rglob("*.py"))}
    return {"source_hash": sha256_json(files), "files": len(files)}


def git(args: list[str], cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True).stdout.strip()


def extract(commit: str, dest: Path) -> Path:
    dest.mkdir(parents=True)
    proc = subprocess.Popen(["git", "archive", "--format=tar", commit], cwd=REPO, stdout=subprocess.PIPE)
    assert proc.stdout is not None
    with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
        archive.extractall(dest, filter="data")
    if proc.wait() != 0:
        raise SystemExit(f"git archive {commit} failed")
    return dest


def backup(live_db: Path, dest: Path) -> dict[str, Any]:
    dest.parent.mkdir(parents=True, exist_ok=True)
    source = sqlite3.connect(f"{live_db.resolve().as_uri()}?mode=ro", uri=True)
    target = sqlite3.connect(dest)
    try:
        source.backup(target)
    finally:
        source.close()
        target.close()
    return {"path": str(dest), **db_facts(dest)}


def db_facts(path: Path) -> dict[str, Any]:
    """Facts about one of this plan's own copies (never the live database)."""
    conn = sqlite3.connect(path)
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        return {"user_version": conn.execute("PRAGMA user_version").fetchone()[0],
                "integrity": conn.execute("PRAGMA integrity_check").fetchone()[0],
                "rows": {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                         for t in sorted(tables) if not t.startswith("sqlite_")}}
    finally:
        conn.close()


def copy_state(db: Path, live_state: Path, dest: Path) -> Path:
    """A state root with the given database and each task's policy, request and frozen contracts (no worktrees,
    candidates or run artifacts)."""
    dest.mkdir(parents=True)
    shutil.copy2(db, dest / "controller.sqlite")
    for task_dir in sorted((live_state / "tasks").iterdir()):
        target = dest / "tasks" / task_dir.name
        target.mkdir(parents=True)
        for name in ("policy.json", "request.md", "origin.json"):
            if (task_dir / name).is_file():
                shutil.copy2(task_dir / name, target / name)
        for name in ("contracts", "decisions"):
            if (task_dir / name).is_dir():
                shutil.copytree(task_dir / name, target / name, symlinks=True)
    return dest


def migrate_copy(state: Path) -> dict[str, Any]:
    from buildctl.store import Store

    store = Store(state / "controller.sqlite")
    store.close()
    return db_facts(state / "controller.sqlite")


def toml_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(toml_value(v) for v in value) + "]"
    return json.dumps(str(value))


def write_config(live: dict[str, Any], out: Path, state: Path, policy: Path, new_release: bool) -> Path:
    data = json.loads(json.dumps(live))
    data["state_root"], data["policy_file"] = str(state), str(policy)
    data.pop("notify", None)  # smoke checks never notify
    roles = data.setdefault("roles", {})
    if new_release:
        roles["recovery_operator"] = {"model": "gpt-5.6-terra"}
        data["resources"] = {"min_free_bytes": 10 * 2**30, "min_free_memory_percent": 10,
                             "max_heavy_under_pressure": 1, "critical_free_bytes": 2**30}
    lines = [f"{k} = {toml_value(v)}" for k, v in data.items() if not isinstance(v, dict)]
    for section, values in data.items():
        if not isinstance(values, dict):
            continue
        if section == "roles":
            for role, body in values.items():
                lines += ["", f"[roles.{role}]"] + [f"{k} = {toml_value(v)}" for k, v in body.items()]
            continue
        lines += ["", f"[{section}]"] + [f"{k} = {toml_value(v)}" for k, v in values.items()]
    out.write_text("\n".join(lines) + "\n")
    return out


def proposed_policy(live_policy: dict[str, Any]) -> dict[str, Any]:
    default = json.loads((REPO / "config" / "policy.default.json").read_text())
    policy = json.loads(json.dumps(live_policy))
    policy["recovery"] = default["recovery"]
    policy["environment"] = default["environment"]
    policy["policy_version"] = f"{live_policy['policy_version']}+recovery-1"
    return policy


class Holder:
    """An open connection to a copy, as running workers keep on the live database: SQLite cannot open a WAL database
    read-only while it has no -wal/-shm files, which is true of a freshly copied database and of none that a worker
    holds. Both releases' read-only commands share that property; it is not a migration effect."""

    def __init__(self, db: Path):
        self.conn = sqlite3.connect(db)
        self.conn.execute("SELECT COUNT(*) FROM tasks").fetchone()

    def __enter__(self) -> "Holder":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.conn.close()


def cli(args: list[str], config: Path, src: Path) -> dict[str, Any]:
    env = {**os.environ, "PYTHONPATH": str(src), "PYTHONDONTWRITEBYTECODE": "1"}
    proc = subprocess.run([sys.executable, "-m", "buildctl", "--config", str(config), *args], capture_output=True,
                          text=True, env=env, timeout=300)
    parsed: Any = None
    try:
        parsed = json.loads(proc.stdout)
    except ValueError:
        pass
    return {"argv": args, "exit": proc.returncode, "json": parsed,
            "stdout": proc.stdout[-3000:] if parsed is None else "", "stderr": proc.stderr[-2000:]}


def text_diff(old: Path, new_text: str, label: str) -> str:
    before = old.read_text().splitlines(keepends=True) if old.is_file() else []
    return "".join(difflib.unified_diff(before, new_text.splitlines(keepends=True), f"installed/{label}",
                                        f"release/{label}"))


def plan(out: Path, live_state: Path, live_config: Path, live_checkout: Path, baseline: str) -> dict[str, Any]:
    import tomllib

    from buildctl.release import identity

    out = out.expanduser().resolve()
    for forbidden in (REPO, live_state.resolve(), live_checkout.resolve()):
        if out == forbidden or forbidden in out.parents:
            raise SystemExit(f"--out must be outside {forbidden}")
    if out.exists():
        raise SystemExit(f"--out {out} already exists; choose a new directory")
    out.mkdir(parents=True)
    report: dict[str, Any] = {"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "out": str(out), "gates": {}}

    # 1. identity
    baseline_tree = extract(baseline, out / "baseline-src")
    new = identity()
    live_source = source_hash(live_checkout / "src" / "buildctl")
    baseline_source = source_hash(baseline_tree / "src" / "buildctl")
    report["identity"] = {
        "new": {**{k: v for k, v in new.items() if k != "files"}, "repository_head": git(["rev-parse", "HEAD"], REPO),
                "branch": git(["rev-parse", "--abbrev-ref", "HEAD"], REPO)},
        "old": {"checkout": str(live_checkout), "head": git(["rev-parse", "HEAD"], live_checkout),
                # --no-optional-locks: status must not refresh the live checkout's index
                "uncommitted_paths": len(git(["--no-optional-locks", "status", "--porcelain"],
                                             live_checkout).splitlines()), **live_source},
        "baseline": {"commit": git(["rev-parse", baseline], REPO), **baseline_source}}
    report["gates"]["live source equals the audited baseline"] = live_source["source_hash"] == baseline_source[
        "source_hash"]

    # 2. backup and migration on a copy
    live_db = live_state / "controller.sqlite"
    report["backup"] = backup(live_db, out / "db" / "controller.backup.sqlite")
    new_state = copy_state(out / "db" / "controller.backup.sqlite", live_state, out / "state-new")
    report["migrated_copy"] = migrate_copy(new_state)
    before, after = report["backup"]["rows"], report["migrated_copy"]["rows"]
    report["gates"]["migration keeps every original row"] = all(before.get(t) == after.get(t)
                                                                 for t in ORIGINAL_TABLES if t in before)
    report["gates"]["migrated copy passes integrity_check"] = report["migrated_copy"]["integrity"] == "ok"

    # 3. config and policy for the new release
    live_config_data = tomllib.loads(live_config.read_text())
    policy_path = Path(live_config_data.get("policy_file", "policy.json"))
    live_policy_path = policy_path if policy_path.is_absolute() else live_config.parent / policy_path
    policy = proposed_policy(json.loads(live_policy_path.read_text()))
    policy_new = out / "policy-new.json"
    policy_new.write_text(json.dumps(policy, indent=1) + "\n")
    config_new = write_config(live_config_data, out / "config-new.toml", new_state, policy_new, new_release=True)
    report["config"] = {
        "policy_diff": text_diff(live_policy_path, json.dumps(policy, indent=1) + "\n", "policy.json"),
        "config_additions": {"roles.recovery_operator.model": "gpt-5.6-terra",
                             "resources": "min_free_bytes 10 GiB, min_free_memory_percent 10, "
                                          "max_heavy_under_pressure 1, critical_free_bytes 1 GiB"},
        "operator_action": "recovery.authorizations is empty: add the standing authorizations recovery may use "
                           "(for example service_restart on com.local.pod-dispatch.live) before installing"}

    # 4. smoke checks with the new code on the migrated copy
    src_new = REPO / "src"
    tasks = [r[0] for r in sqlite3.connect(new_state / "controller.sqlite").execute(
        "SELECT task_id FROM tasks ORDER BY created_ts")]
    states = dict(sqlite3.connect(new_state / "controller.sqlite").execute("SELECT task_id, state FROM tasks"))
    with Holder(new_state / "controller.sqlite"):
        smoke = {"inbox": cli(["inbox", "--json"], config_new, src_new),
                 "workers": cli(["workers"], config_new, src_new),
                 "status": {t: cli(["status", t, "--json"], config_new, src_new) for t in tasks},
                 "recovery_migrate_preview": {t: cli(["recovery-migrate", t, "--preview"], config_new, src_new)
                                              for t in tasks if states[t] == "BLOCKED"}}
    report["smoke"] = smoke
    report["gates"]["new code reads the migrated copy (inbox, workers, every status)"] = (
        smoke["inbox"]["exit"] == 0 and smoke["workers"]["exit"] == 0
        and all(r["exit"] == 0 for r in smoke["status"].values()))
    report["gates"]["every BLOCKED task has a migration preview"] = all(
        r["exit"] == 0 and r["json"] and r["json"].get("read_only") for r in smoke["recovery_migrate_preview"].values())
    report["migration_previews"] = {t: {k: r["json"].get(k) for k in ("apply_allowed", "refusals", "proposed_episode",
                                                                        "manual_specs", "qualifying_cycles_proven")}
                                    for t, r in smoke["recovery_migrate_preview"].items() if r["json"]}

    # 5. rollback: the baseline reads a migrated copy, and refuses the new config
    rollback_state = copy_state(out / "state-new" / "controller.sqlite", live_state, out / "state-rollback")
    config_old = write_config(live_config_data, out / "config-old.toml", rollback_state, live_policy_path,
                              new_release=False)
    src_old = baseline_tree / "src"
    with Holder(rollback_state / "controller.sqlite"):
        rollback = {"inbox": cli(["inbox", "--json"], config_old, src_old),
                    "status": {t: cli(["status", t, "--json"], config_old, src_old) for t in tasks},
                    "new_config_with_old_code": cli(["inbox", "--json"], config_new, src_old)}
    report["rollback"] = rollback
    report["gates"]["baseline code reads the migrated database (rollback)"] = (
        rollback["inbox"]["exit"] == 0 and all(r["exit"] == 0 for r in rollback["status"].values()))
    report["gates"]["baseline refuses the new config (update config only after old workers stop)"] = (
        rollback["new_config_with_old_code"]["exit"] != 0
        and "unknown configuration keys" in rollback["new_config_with_old_code"]["stderr"])

    # 6. staged skills
    diffs = {}
    for name in ("build-router", "build-operator"):
        staged = (REPO / "release" / "skills" / name / "SKILL.md").read_text()
        diffs[name] = text_diff(SKILLS / name / "SKILL.md", staged, f"{name}/SKILL.md")
    (out / "skills.diff").write_text("".join(diffs.values()))
    report["skills"] = {name: {"changed_lines": sum(1 for line in d.splitlines() if line[:1] in "+-"
                                                    and not line.startswith(("+++", "---")))} for name, d in diffs.items()}
    report["live_workers"] = subprocess.run(["launchctl", "list"], capture_output=True, text=True).stdout.count(
        "com.local.agent-build-controller.worker")
    report["all_gates_pass"] = all(report["gates"].values())
    report["procedure"] = procedure_steps(report["identity"])
    (out / "release-plan.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    (out / "release-plan.md").write_text(markdown(report))
    return report


def procedure_steps(identity: dict[str, Any] | None = None) -> list[dict[str, str]]:
    new = (identity or {}).get("new", {})
    head = new.get("repository_head", "<recovery-coordinator head>")
    release = new.get("release_id", "<new release id>")
    stash = "pre-recovery-release-" + time.strftime("%Y%m%d")
    return [
        {"step": "Plan", "run": "scripts/release.py plan --out <new dir>", "gate": "all_gates_pass is true"},
        {"step": "Confirm no build is mid-stage",
         "run": "buildctl inbox --json", "gate": "the user accepts the builds that will pause (they resume after step 9)"},
        {"step": "Drain",
         "run": "buildctl drain --note 'recovery release' --wait 1800",
         "gate": "exit 0 and live_workers empty. Nothing is killed; a long step finishes first"},
        {"step": "Stop the workers so launchd does not restart old code",
         "run": "for k in 1 2 3; do launchctl bootout gui/$(id -u)/com.local.agent-build-controller.worker.$k; done",
         "gate": "launchctl list | grep agent-build-controller.worker prints nothing"},
        {"step": "Back up the database",
         "run": "sqlite3 ~/.local/state/agent-build-controller/controller.sqlite \".backup "
                "'~/.local/state/agent-build-controller/controller.pre-recovery.sqlite'\"",
         "gate": "PRAGMA integrity_check on the backup is ok"},
        {"step": "Install the code",
         "run": f"git -C ~/Projects/agent-build-controller stash push -u -m {stash}  # the uncommitted runtime, "
                f"identical to {BASELINE}; then: git -C ~/Projects/agent-build-controller merge --ff-only {head}",
         "gate": "git -C ~/Projects/agent-build-controller status --porcelain is empty; HEAD is " + head},
        {"step": "Update config.toml and policy.json",
         "run": "add [roles.recovery_operator] model = \"gpt-5.6-terra\" and [resources]; merge recovery and "
                "environment blocks from config-new.toml/policy-new.json in the plan, with recovery.authorizations",
         "gate": "buildctl doctor passes"},
        {"step": "Record the release",
         "run": "buildctl release-install --note 'recovery-coordinator " + head + "'",
         "gate": f"buildctl workers shows installed_release {release}; drain is null"},
        {"step": "Start the workers",
         "run": "for k in 1 2 3; do launchctl bootstrap gui/$(id -u) "
                "~/Library/LaunchAgents/com.local.agent-build-controller.worker.$k.plist; done",
         "gate": "buildctl workers lists three live workers of the new release; the first open migrated the "
                 "database (schema 3)"},
        {"step": "Canary", "run": "one small submit; then recovery-migrate --preview for each BLOCKED task, "
                                  "--apply only with the user's go-ahead",
         "gate": "the canary is accepted with no recovery calls"},
        {"step": "Install the skills",
         "run": "cp release/skills/build-router/SKILL.md ~/.codex/skills/build-router/SKILL.md; "
                "cp release/skills/build-operator/SKILL.md ~/.codex/skills/build-operator/SKILL.md",
         "gate": "after the canary; the previous files are in the plan's skills.diff"},
        {"step": "Rollback (if a gate fails after install)",
         "run": f"drain; bootout the workers; git -C ~/Projects/agent-build-controller reset --hard 9c8db11 and "
                f"git stash apply the {stash} entry (by its sha); restore the previous config.toml/policy.json; "
                "start the workers",
         "gate": "the old release reads the migrated database (verified by plan step 5); migrations are additive, "
                 "so no restore of the backup is needed unless integrity_check fails"},
    ]


def markdown(report: dict[str, Any]) -> str:
    lines = ["# Recovery release plan", "", f"Generated {report['generated_at']}. Nothing live was changed.", "",
             f"**All gates pass: {report['all_gates_pass']}**", "", "## Gates", ""]
    lines += [f"- {'PASS' if ok else 'FAIL'} — {name}" for name, ok in report["gates"].items()]
    ident = report["identity"]
    lines += ["", "## Identity", "",
              f"- new: release `{ident['new']['release_id']}`, source `{ident['new']['source_hash']}`, db schema "
              f"{ident['new']['db_schema']}, head `{ident['new']['repository_head']}`",
              f"- old (live checkout): head `{ident['old']['head']}` + {ident['old']['uncommitted_paths']} uncommitted "
              f"paths, source `{ident['old']['source_hash']}`",
              f"- audited baseline `{ident['baseline']['commit']}`: source `{ident['baseline']['source_hash']}`",
              "", "## Database", "",
              f"- backup schema {report['backup']['user_version']}, integrity {report['backup']['integrity']}; "
              f"migrated copy schema {report['migrated_copy']['user_version']}, integrity "
              f"{report['migrated_copy']['integrity']}",
              "", "## Migration previews (read-only, on the copy)", ""]
    for task, preview in report["migration_previews"].items():
        episode = preview.get("proposed_episode") or {}
        lines.append(f"- {task}: apply_allowed={preview['apply_allowed']}, episode {episode.get('component')} "
                     f"({episode.get('owner')}), manual specs "
                     f"{[(m['id'], m['proposed']) for m in preview.get('manual_specs') or []]}, qualifying cycles "
                     f"proven {preview['qualifying_cycles_proven']}; refusals {preview['refusals']}")
    lines += ["", "## Live procedure", ""]
    for number, step in enumerate(report["procedure"], 1):
        lines += [f"{number}. **{step['step']}**: `{step['run']}`", f"   Gate: {step['gate']}"]
    lines += ["", f"Operator action: {report['config']['operator_action']}.", ""]
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("plan")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--live-state", type=Path, default=LIVE_STATE)
    p.add_argument("--live-config", type=Path, default=LIVE_CONFIG)
    p.add_argument("--live-checkout", type=Path, default=LIVE_CHECKOUT)
    p.add_argument("--baseline", default=BASELINE)
    sub.add_parser("procedure")
    args = parser.parse_args()
    if args.command == "procedure":
        for number, step in enumerate(procedure_steps(), 1):
            print(f"{number}. {step['step']}\n   run:  {step['run']}\n   gate: {step['gate']}")
        return 0
    report = plan(args.out, args.live_state.expanduser(), args.live_config.expanduser(),
                  args.live_checkout.expanduser(), args.baseline)
    print(json.dumps({"all_gates_pass": report["all_gates_pass"], "gates": report["gates"], "out": report["out"]},
                     indent=2))
    return 0 if report["all_gates_pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
