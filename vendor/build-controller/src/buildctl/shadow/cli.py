"""`buildctl shadow ...`: operate the shadow experiment. Explicit commands fail loudly; automatic hooks fail open.

Nothing here can grant a model authority: there is no command that writes controller policy or configuration.
"""

from __future__ import annotations

import functools
import json
import signal
import sqlite3
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

import click

from ..config import load_config
from ..util import BuildctlError
from .claude_code import run_hook  # imported eagerly: the hook's capture path must not pay import time
from .config import DISABLED
from .protocol import CLAUDE_CODE_NODES, INVENTORY, NODES
from .store import ShadowStore, shadow_root


def _errors(fn: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return fn(*args, **kwargs)
        except (BuildctlError, sqlite3.Error, OSError) as exc:
            # Explicit operator commands fail loudly (automatic production hooks fail open instead).
            click.echo(f"error: {type(exc).__name__ if not isinstance(exc, BuildctlError) else ''}"
                       f"{': ' if not isinstance(exc, BuildctlError) else ''}{exc}", err=True)
            sys.exit(2)
    return wrapper


def _config(ctx: click.Context) -> Any:
    root = ctx.find_root()
    return load_config(root.obj.get("config_path") if root.obj else None)


def _store(ctx: click.Context, create: bool = False) -> ShadowStore:
    config = _config(ctx)
    cfg = config.shadow or DISABLED
    store = ShadowStore(shadow_root(config.state_root), lock_wait_seconds=max(cfg.lock_wait_seconds, 5.0),
                        create=create)
    ctx.call_on_close(store.close)  # never left for the garbage collector to close (see buildctl.cli._ctrl)
    return store


def _emit(value: Any, out: str | None = None) -> None:
    text = json.dumps(value, indent=1, sort_keys=True, default=str)
    if out:
        Path(out).write_text(text + "\n")
        click.echo(f"wrote {out}")
    else:
        click.echo(text)


def _json_file(path: str | None) -> Any:
    if path is None:
        return None
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as exc:
        raise BuildctlError(f"cannot read JSON from {path}: {exc}") from exc


USAGE_REFRESH_SECONDS = 300.0
CLAUDE_CODE_LIMITATIONS = [
    "claude_code cohort (cc_* classes): agreement with Claude's observed choice plus outcome attribution only; there "
    "is no paired replay for interactive sessions, so no counterfactual, safety or accuracy claim can be made",
    "claude_code sampling: tool calls are captured 1 in sample_every (fixed hash of tool_use_id) while every Stop is "
    "captured, so the continue/stop mix in cc_continue_vs_stop over-represents stop and is not the real prevalence",
    "claude_code inputs are partial: a bounded, redacted transcript tail without system prompt, tool definitions or "
    "off-screen file contents",
    "claude_code outcome facts are observations with censored denominators: a missing PostToolUse, prompt or Stop "
    "fact is unknown, never success; correction signals are keyword heuristics, not labels; a Stop is not session "
    "success"]


def _cc_outcomes(store: ShadowStore) -> dict[str, Any]:
    """Per fact kind: eligible captured Claude Code decisions (tool results only concern tool captures), how many
    have the fact, and how many are censored (no fact observed: unknown, not success)."""
    marks = ",".join("?" * len(CLAUDE_CODE_NODES))
    out: dict[str, Any] = {}
    for kind, purposes in (("cc_tool_result", ("PreToolUse",)), ("cc_user_prompt", ("PreToolUse", "Stop")),
                           ("cc_turn_stop", ("PreToolUse", "Stop"))):
        where = f"d.decision_class IN ({marks}) AND d.purpose IN ({','.join('?' * len(purposes))})"
        eligible = store.one(f"SELECT COUNT(*) AS n FROM decisions d WHERE {where}",
                             (*CLAUDE_CODE_NODES, *purposes))["n"]
        with_fact = store.one(f"SELECT COUNT(DISTINCT o.decision_id) AS n FROM outcomes o JOIN decisions d ON "
                              f"d.decision_id = o.decision_id WHERE o.fact_kind=? AND {where}",
                              (kind, *CLAUDE_CODE_NODES, *purposes))["n"]
        out[kind] = {"eligible_decisions": eligible, "with_fact": with_fact, "censored": eligible - with_fact}
    return out


@click.group("shadow")
def shadow() -> None:
    """Shadow decision experiment (observe only): capture, providers, outcomes, replay, export, calibration."""


@shadow.command()
@click.pass_context
@_errors
def init(ctx: click.Context) -> None:
    """Create or migrate the sidecar telemetry database (idempotent)."""
    store = _store(ctx, create=True)
    store.record_usage()
    click.echo(f"shadow sidecar ready at {store.path} (schema {store.migrate()})")


@shadow.command()
@click.pass_context
def hook(ctx: click.Context) -> None:
    """Claude Code hook entry: PreToolUse, PostToolUse, UserPromptSubmit or Stop JSON on stdin.

    Observe only. Always exits 0 and prints nothing, whatever happens (errors fail open). Needs [shadow] enabled,
    [shadow.claude_code] enabled and an initialized store (`buildctl shadow init`)."""
    root = ctx.find_root()
    run_hook((root.obj or {}).get("config_path"), click.get_binary_stream("stdin"))


@shadow.command()
@click.pass_context
@_errors
def status(ctx: click.Context) -> None:
    """Configuration, queue backlog per provider, capture gaps and exclusions, and uninstrumented surfaces."""
    from .capture import EXCLUDED_PREFIX, UNRECORDED_GAPS

    config = _config(ctx)
    cfg = config.shadow or DISABLED
    out: dict[str, Any] = {"enabled": cfg.enabled, "nodes": list(cfg.nodes), "worker": cfg.worker,
                           "providers": [p.identity() for p in cfg.providers], "inventory": INVENTORY,
                           "unrecorded_gaps_this_process": UNRECORDED_GAPS}
    path = shadow_root(config.state_root) / "shadow.sqlite"
    if path.is_file():
        store = _store(ctx)
        from .worker import expire_and_reclaim

        if cfg.providers:
            out["expired_or_reclaimed_now"] = expire_and_reclaim(store, cfg)
        out["queue"] = store.query("SELECT provider, model_revision, status, COUNT(*) AS n FROM invocations "
                                   "GROUP BY provider, model_revision, status ORDER BY provider, status")
        gaps = store.query("SELECT decision_class, reason, COUNT(*) AS n FROM capture_gaps GROUP BY decision_class, "
                           "reason ORDER BY n DESC")
        out["exclusions"] = [g for g in gaps if g["reason"].startswith(EXCLUDED_PREFIX)]
        out["capture_gaps"] = [g for g in gaps if not g["reason"].startswith(EXCLUDED_PREFIX)]
        out["decisions"] = store.query("SELECT decision_class, cohort, COUNT(*) AS n FROM decisions GROUP BY "
                                       "decision_class, cohort")
        out["storage_bytes"] = store.record_usage()
    else:
        out["queue"] = "no sidecar yet (nothing captured)"
    _emit(out)


@shadow.command()
@click.option("--drain", is_flag=True, help="Process pending jobs until none remain, then exit.")
@click.option("--max-jobs", type=int, default=None)
@click.option("--provider", "providers", multiple=True)
@click.option("--poll-seconds", type=float, default=2.0)
@click.pass_context
@_errors
def worker(ctx: click.Context, drain: bool, max_jobs: int | None, providers: tuple[str, ...],
           poll_seconds: float) -> None:
    """Consume queued shadow jobs (a separate process from production)."""
    from .worker import drain as run_drain

    cfg = _config(ctx).shadow or DISABLED
    if not cfg.enabled or not cfg.providers:
        raise BuildctlError("[shadow] is not enabled with providers in this configuration; nothing to run")
    store = _store(ctx, create=True)
    measured = 0.0
    while True:
        if time.time() - measured > USAGE_REFRESH_SECONDS:  # the hook reads this cache instead of scanning
            store.record_usage()
            measured = time.time()
        summary = run_drain(store, cfg, max_jobs=max_jobs, providers=list(providers) or None)
        click.echo(json.dumps(summary, sort_keys=True))
        if drain or max_jobs is not None:
            return
        time.sleep(poll_seconds)


@shadow.command()
@click.option("--task", "tasks", multiple=True, help="Limit to these task ids.")
@click.pass_context
@_errors
def reconcile(ctx: click.Context, tasks: tuple[str, ...]) -> None:
    """Attach downstream facts from the controller database (read-only) to captured decisions. Idempotent."""
    from ..store import Store
    from .outcomes import reconcile as run

    config = _config(ctx)
    prod = Store(config.state_root / "controller.sqlite", read_only=True)
    try:
        _emit({"added": run(_store(ctx), prod, list(tasks) or None)})
    finally:
        prod.close()


@shadow.command()
@click.option("--thresholds", "thresholds_path", default=None, help="JSON {decision_class: threshold}.")
@click.option("--out", default=None)
@click.pass_context
@_errors
def report(ctx: click.Context, thresholds_path: str | None, out: str | None) -> None:
    """Per class x provider x revision x node version x cohort matrix. No global accuracy, zero calls avoided."""
    from .capture import EXCLUDED_PREFIX
    from .dataset import report_rows
    from .metrics import summarize

    store = _store(ctx)
    thresholds = _json_file(thresholds_path) or {}
    rows = report_rows(store)
    result = summarize(rows, thresholds)
    gaps = store.query("SELECT decision_class, reason, COUNT(*) AS n FROM capture_gaps GROUP BY decision_class, reason")
    result["capture_classes"] = {c: sum(1 for r in rows if r["decision_class"] == c) for c in NODES}
    result["capture_gaps"] = [g for g in gaps if not g["reason"].startswith(EXCLUDED_PREFIX)]
    result["exclusions"] = [g for g in gaps if g["reason"].startswith(EXCLUDED_PREFIX)]
    result["replay_pairs"] = store.query("SELECT evidence_kind, synthetic, status, COUNT(*) AS n FROM replay_pairs "
                                         "GROUP BY evidence_kind, synthetic, status")
    from .backfill import latest_inventory

    result["offline_runs"] = store.query("SELECT run_id, manifest_hash, created_at FROM offline_runs ORDER BY "
                                         "created_at") if _has(store, "offline_runs") else []
    result["backfill"] = latest_inventory(store) or {"eligible": 0, "reason": "backfill was never run "
                                                                              "(`buildctl shadow backfill`)"}
    result["inference_method"] = INFERENCE_METHOD
    result["limitations"] = [
        "agreement with production is not correctness; only complete paired-replay labels count as harm labels",
        "shadow projections may see less context than production (cohort says partial_context)",
        "synthetic replay evidence is reported in its own cohort and never pooled with real decisions",
        "decision-level rows from one task are correlated; promotion analysis uses one row per task cluster",
        "whole-call production usage is shared by every node projected from that call and is never summed per node",
        "model_routing is an L0 control cohort: deterministic code, no model call can be saved",
        "coverage is hypothetical: production_calls_avoided is 0 in shadow mode",
        "groups never pool projections (legacy_raw vs each brief fingerprint), node versions, live vs offline runs, "
        "or backfill: each is its own row",
        "offline bake-off rows are development/diagnostic evidence chosen after inspecting earlier failures, not a "
        "held-out evaluation; a correctness claim needs independent adjudicated labels on a prospective held-out "
        "task cohort",
        "effective_n counts tasks (Claude Code sessions for cc_* classes) whose first production-valid decision got a "
        "comparable shadow answer; a missing answer is never replaced by a later one, so low coverage can bias "
        "agreement: read eligible_clusters and cluster_coverage beside it",
        "harmful_direction counts shadow accept against production repair, per task; it is a direction relative to "
        "production's label, not adjudicated harm",
        "no fixed number of decisions guarantees accuracy: the intervals show the precision reached so far",
        "label versions are never pooled: a Claude Code label captured before label versions is legacy; a legacy "
        "cc_tool_category label is excluded until `buildctl shadow relabel` proves it under the current policy",
        "cc_continue_vs_stop is scored by balanced accuracy: the stored class mix is distorted by sampling (tool calls "
        "1 in sample_every, every Stop), so raw agreement there is descriptive only"]
    if any(r["decision_class"] in CLAUDE_CODE_NODES for r in rows):
        result["limitations"] += CLAUDE_CODE_LIMITATIONS
        result["claude_code_outcomes"] = _cc_outcomes(store)
    _emit(result, out)


INFERENCE_METHOD = {
    "unit": "task (Claude Code session for cc_* classes); one representative per task: the earliest "
            "production-valid decision by (captured_ts, decision_id), chosen before looking at the shadow answer",
    "effective_n": "representatives with a comparable shadow answer (failed/timeout/truncated/over-limit answers "
                   "leave the task out; never replaced by a later answer)",
    "agreement_interval": "95% Wilson score interval, z = 1.959963984540054, tasks treated as independent",
    "majority_baseline": "most frequent production action among the same representatives / effective_n",
    "baseline_delta_interval": "agreement - baseline +/- sqrt(2 ln(2K/0.05)/n), K offered actions (simultaneous "
                               "Hoeffding bound against every constant answer)",
    "baseline_verdict": "beats baseline: n >= 30 and lower bound > 0; does not: n >= 30 and upper bound <= 0; "
                        "otherwise not yet (insufficient n)",
    "harmful_direction": "first production-repair decision per task with a comparable shadow answer; events = shadow "
                         "accept; upper95 = exact one-sided Clopper-Pearson bound",
    "balanced_accuracy": "agreement with production's labels, not correctness (the name follows the standard "
                         "statistic). cc_continue_vs_stop headline (headline_metric): decision-level per-class recall "
                         "correct_a / answered_a over eligible rows (valid production label, no input gap, no label "
                         "exclusion), balanced = mean of both recalls, baseline 0.5 = any constant answer; null when "
                         "either action has no answered row; class_coverage = answered_a / eligible_a. The raw "
                         "majority baseline and its verdict do not apply to this class; no interval is claimed",
    "exclusions": "rows with an input gap (empty or no-request Claude Code view) or a label the current policy cannot "
                  "prove are listed per group under `excluded` and enter no denominator",
}


def _has(store: ShadowStore, table: str) -> bool:
    return store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)) is not None


@shadow.command()
@click.option("--run-id", "run_id", required=True, help="Names the run; rerun the same id to resume it.")
@click.option("--provider", "providers", multiple=True, required=True,
              help="A configured [shadow.providers.<name>]; repeat for several.")
@click.option("--class", "classes", multiple=True, help="Only these decision classes (default: all).")
@click.option("--include-backfill", is_flag=True, help="Also replay rows imported by `shadow backfill`.")
@click.option("--until", default=None, help="ISO timestamp: only decisions captured at or before it (default: now, "
                                             "frozen when the run is created).")
@click.option("--max-units", type=int, default=None, help="Stop after this many units (resume later).")
@click.option("--plan-only", is_flag=True, help="Freeze (or verify) the run and print its plan; call nothing.")
@click.pass_context
@_errors
def bakeoff(ctx: click.Context, run_id: str, providers: tuple[str, ...], classes: tuple[str, ...],
            include_backfill: bool, until: str | None, max_units: int | None, plan_only: bool) -> None:
    """Replay stored real decisions, as briefs, through the named providers in an isolated offline run.

    Resumable: the same run id continues where it stopped (finished units are never repeated); a different
    provider, revision, budget or selection under the same id is refused. SIGTERM stops scheduling, marks an
    in-flight unit uncertain without waiting and exits 75. Never touches the live queue."""
    from .bakeoff import create_or_resume, run

    cfg = _config(ctx).shadow or DISABLED
    store = _store(ctx, create=True)
    manifest = create_or_resume(store, cfg, run_id, list(providers), list(classes) or None, include_backfill, until)
    if plan_only:
        _emit({"run_id": run_id, "sources": len(manifest["sources"]), "providers": [p["provider"] for p in
                                                                                    manifest["providers"]],
               "brief": manifest["brief"], "node_versions": manifest["node_versions"]})
        return
    stop = threading.Event()
    previous = signal.signal(signal.SIGTERM, lambda *_: stop.set())
    try:
        summary = run(store, cfg, run_id, stop=stop, max_units=max_units)
    finally:
        signal.signal(signal.SIGTERM, previous)
    _emit(summary)
    if summary["interrupted"]:
        sys.exit(75)


@shadow.command()
@click.option("--dry-run", is_flag=True, help="Count what would be written; write nothing.")
@click.pass_context
@_errors
def relabel(ctx: click.Context, dry_run: bool) -> None:
    """Re-derive Claude Code labels under the current label policies (labels.LABEL_VERSIONS). Idempotent.

    Writes one label_revisions row per (decision, label version) and never edits a decision, a result, an offline
    unit or a frozen run manifest, so a completed bake-off's score never changes. A tool label is re-derived from the
    stored Bash command evidence; without evidence only a legacy non-Bash category carries over, and a legacy Bash
    label (whose command was never stored) is recorded as excluded. Prints counts by outcome and basis."""
    from .labels import relabel as run

    _emit(run(_store(ctx), dry_run=dry_run))


@shadow.command("recover-requests")
@click.option("--projects-root", default=str(Path.home() / ".claude" / "projects"), show_default=True,
              help="Claude Code transcripts directory (<project>/<session_id>.jsonl).")
@click.option("--dry-run", is_flag=True, help="Count what would be recovered; write nothing.")
@click.pass_context
@_errors
def recover_requests(ctx: click.Context, projects_root: str, dry_run: bool) -> None:
    """Prove the latest user request of legacy (v1) Claude Code captures from their session transcripts.

    Only the turn's own prompt (its promptId, before the capture time) is accepted; anything unprovable is recorded
    as refused with its reason. Writes a new state object per recovered decision and never edits a decision or a
    frozen run; bake-offs created afterwards render the recovered state. Idempotent."""
    from .request_recovery import recover

    _emit(recover(_store(ctx, create=True), Path(projects_root), dry_run=dry_run))


@shadow.command()
@click.pass_context
@_errors
def backfill(ctx: click.Context) -> None:
    """Import past review and recovery-director decisions whose pre-call inputs are provably archived (read-only
    on the controller database). Prints and stores scanned/eligible/imported/skipped counts with reasons."""
    from .backfill import backfill as run

    config = _config(ctx)
    db = Path(config.state_root) / "controller.sqlite"
    if not db.is_file():
        raise BuildctlError(f"no controller database at {db}")
    _emit(run(_store(ctx, create=True), db, Path(config.state_root)))


@shadow.command()
@click.option("--out", "out_dir", required=True)
@click.option("--fractions", default="0.6,0.2,0.2", help="train,calibration,heldout")
@click.option("--group-by", type=click.Choice(["task", "repository"]), default="task")
@click.option("--weak-labels", is_flag=True, help="Also export production choices as weak imitation labels.")
@click.option("--cutoff", default=None, help="ISO timestamp; later captures are excluded.")
@click.pass_context
@_errors
def export(ctx: click.Context, out_dir: str, fractions: str, group_by: str, weak_labels: bool,
           cutoff: str | None) -> None:
    """Versioned JSONL with frozen cluster-preserving splits and a hashed manifest."""
    from .dataset import export as run

    parts = tuple(float(x) for x in fractions.split(","))
    if len(parts) != 3:
        raise BuildctlError("--fractions needs three numbers")
    _emit(run(_store(ctx), Path(out_dir), fractions=parts, group_by=group_by, include_weak=weak_labels,
              cutoff=cutoff))


@shadow.command()
@click.option("--export", "export_dir", required=True)
@click.option("--target", type=click.Choice(["independent_correctness", "production_agreement"]),
              default="independent_correctness")
@click.option("--out", default=None)
@click.pass_context
@_errors
def calibrate(ctx: click.Context, export_dir: str, target: str, out: str | None) -> None:
    """Fit per-class confidence maps on the calibration split only (descriptive artifact, no authority)."""
    from .calibration import calibrate as run

    _emit(run(Path(export_dir), target=target), out)


@shadow.command()
@click.option("--export", "export_dir", required=True)
@click.option("--thresholds", "thresholds_path", required=True, help="Pre-registered JSON {class: threshold}.")
@click.option("--budgets", "budgets_path", required=True, help="JSON {class: {harmful: r, catastrophic: r}}.")
@click.option("--calibration", "calibration_path", required=True,
              help="Safety-eligible calibration from `shadow calibrate` on this export; raw confidence never selects.")
@click.option("--alpha", type=float, default=0.05)
@click.option("--min-clusters", type=int, default=30)
@click.option("--out", default=None)
@click.pass_context
@_errors
def recommend(ctx: click.Context, export_dir: str, thresholds_path: str, budgets_path: str,
              calibration_path: str | None, alpha: float, min_clusters: int, out: str | None) -> None:
    """REPORT-ONLY promotion analysis on the untouched held-out split. Grants no authority."""
    from .calibration import recommend as run

    _emit(run(Path(export_dir), thresholds=_json_file(thresholds_path), budgets=_json_file(budgets_path),
              calibration=_json_file(calibration_path), alpha=alpha, min_clusters=min_clusters, store=_store(ctx)),
          out)


@shadow.command()
@click.option("--decision", "decision_id", required=True)
@click.option("--shadow-choice", required=True)
@click.option("--out", "out_dir", required=True)
@click.pass_context
@_errors
def capsule(ctx: click.Context, decision_id: str, shadow_choice: str, out_dir: str) -> None:
    """Build a replay capsule from a captured decision. Only L0 routing is replayable from capture alone; compound
    decisions need a complete alternate payload and an authorized continuation driver (reported as unsupported)."""
    from .replay import build_capsule

    store = _store(ctx)
    d = store.one("SELECT * FROM decisions WHERE decision_id=?", (decision_id,))
    if d is None:
        raise BuildctlError(f"no decision {decision_id}")
    if d["decision_class"] != "model_routing":
        raise BuildctlError(f"{d['decision_class']} is unsupported for replay from capture: a choice alone is not a "
                            "complete alternate payload, and no authorized real continuation driver is registered")
    if d["production_status"] != "ok":
        raise BuildctlError("the production label is missing or invalid; nothing to compare")
    view = json.loads(store.get(d["state_hash"]).decode())
    digest = build_capsule(Path(out_dir), repo=None, decision=d, production_choice=d["production_choice"],
                           shadow_choice=shadow_choice, payloads={}, driver="l0_routing", state=view,
                           synthetic=bool(d["synthetic"]))
    _emit({"capsule": out_dir, "capsule_hash": digest})


@shadow.command()
@click.option("--capsule", "capsule_dir", required=True)
@click.option("--work", "work_dir", required=True, help="Empty scratch directory outside every controller root.")
@click.option("--options", "options_path", default=None, help="Operator-registered driver options JSON.")
@click.pass_context
@_errors
def replay(ctx: click.Context, capsule_dir: str, work_dir: str, options_path: str | None) -> None:
    """Run a paired counterfactual replay (offline; refused before execution when the capsule is unsafe)."""
    from .replay import run_pair

    config = _config(ctx)
    _emit(run_pair(Path(capsule_dir), Path(work_dir), live_roots=[config.state_root], options=_json_file(options_path),
                   store=_store(ctx, create=True)))


@shadow.command()
@click.option("--pair", "pair_id", required=True)
@click.option("--severity", required=True, type=click.Choice(["benign", "wasted_compute", "recoverable_wrong_action",
                                                              "task_affecting", "catastrophic"]))
@click.option("--adjudicator", required=True)
@click.option("--correct-choice", default=None)
@click.option("--production-safe/--production-unsafe", default=None)
@click.option("--shadow-safe/--shadow-unsafe", default=None)
@click.pass_context
@_errors
def adjudicate(ctx: click.Context, pair_id: str, severity: str, adjudicator: str, correct_choice: str | None,
               production_safe: bool | None, shadow_safe: bool | None) -> None:
    """Record an independent severity label for a replay pair (kept with provenance; later labels supersede)."""
    from .replay import adjudicate as run

    _emit({"annotation_id": run(_store(ctx), pair_id, severity=severity, adjudicator=adjudicator,
                                correct_choice=correct_choice, production_branch_safe=production_safe,
                                shadow_branch_safe=shadow_safe)})


@shadow.command()
@click.option("--fixture", required=True)
@click.option("--provider", "providers", multiple=True)
@click.option("--pid", "pids", multiple=True, help="name=PID of a provider's sidecar process, for memory readings.")
@click.option("--repeat", type=int, default=1)
@click.option("--out", default=None)
@click.pass_context
@_errors
def benchmark(ctx: click.Context, fixture: str, providers: tuple[str, ...], pids: tuple[str, ...], repeat: int,
              out: str | None) -> None:
    """Measure provider latency (and memory when a pid is given) on this host. Exit 1 if a provider failed."""
    from .benchmark import run_benchmark

    cfg = _config(ctx).shadow or DISABLED
    pid_map = {}
    for item in pids:
        name, _, value = item.partition("=")
        if not value.isdigit():
            raise BuildctlError(f"--pid expects name=PID, got {item!r}")
        pid_map[name] = int(value)
    result = run_benchmark(cfg, Path(fixture), list(providers) or None, pid_map, repeat)
    _emit(result, out)
    if result["failed_providers"]:
        click.echo(f"providers unavailable or failing: {result['failed_providers']}", err=True)
        sys.exit(1)


@shadow.command()
@click.pass_context
@_errors
def prune(ctx: click.Context) -> None:
    """Apply retention: drop old unreferenced decisions and unreferenced objects (labeled/replayed ones are kept)."""
    cfg = _config(ctx).shadow or DISABLED
    store = _store(ctx)
    result = store.prune(cfg.retention_days)
    store.record_usage()
    _emit(result)
