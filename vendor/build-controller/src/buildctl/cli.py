"""buildctl command line."""

from __future__ import annotations

import functools
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Callable

import click

from . import budget, decisions
from .certification import certify, suspend
from .config import load_config
from .controller import Controller
from .policy import load_policy
from .procutil import raise_open_file_limit
from .prompts import prompt_fingerprint
from .util import BuildctlError


def _errors(fn: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return fn(*args, **kwargs)
        except BuildctlError as exc:
            click.echo(f"error: {exc}", err=True)
            sys.exit(2)
    return wrapper


def _ctrl(ctx: click.Context, read_only: bool = False, config: Any = None) -> Controller:
    """A controller for this command. Its database connection is closed when the command's context closes: an
    unclosed sqlite3 connection sits in a reference cycle with its statement cache, so only a full garbage collection
    would close it, at an arbitrary later point (inside another bounded operation in a long-lived process)."""
    ctrl = Controller(config if config is not None else load_config(ctx.obj["config_path"]), read_only=read_only)
    ctx.call_on_close(ctrl.store.close)
    return ctrl


@click.group()
@click.option("--config", "config_path", default=None,
              help="Config TOML (default $BUILDCTL_CONFIG or ~/.config/agent-build-controller/config.toml).")
@click.pass_context
def main(ctx: click.Context, config_path: str | None) -> None:
    """Astra architecture -> Claude build -> independent checks -> GPT review -> selective Astra escalation."""
    ctx.ensure_object(dict)
    ctx.obj["config_path"] = config_path
    raise_open_file_limit()


@main.group("gpt-migrate")
def gpt_migrate() -> None:
    """Explicit Project Ruth GPT handover (fixed scope; local receipt journal)."""


@gpt_migrate.command("preview")
@click.option("--task-id", "task_ids", multiple=True, help="Restrict the immutable preview to these cancelled Ruth tasks.")
@click.pass_context
@_errors
def gpt_migrate_preview(ctx: click.Context, task_ids: tuple[str, ...]) -> None:
    from .gpt_migration import preview
    click.echo(json.dumps(preview(_ctrl(ctx), task_ids=task_ids), sort_keys=True))


@gpt_migrate.command("apply")
@click.option("--preview-id", required=True)
@click.pass_context
@_errors
def gpt_migrate_apply(ctx: click.Context, preview_id: str) -> None:
    from .gpt_migration import apply
    click.echo(json.dumps(apply(_ctrl(ctx), preview_id), sort_keys=True))


@gpt_migrate.command("status")
@click.option("--preview-id", required=True)
@click.pass_context
@_errors
def gpt_migrate_status(ctx: click.Context, preview_id: str) -> None:
    from .gpt_migration import status
    click.echo(json.dumps(status(_ctrl(ctx), preview_id), sort_keys=True))


@main.command()
@click.option("--live-smoke", is_flag=True, help="Make small real model calls: access, structured output, resume.")
@click.pass_context
@_errors
def doctor(ctx: click.Context, live_smoke: bool) -> None:
    """Check executables, flags, authentication, configuration and policy."""
    from .doctor import live_smoke as run_smoke, static_checks

    checks, config = static_checks(ctx.obj["config_path"])
    for check in checks:
        click.echo(f"[{check.status}] {check.name}: {check.detail}")
    failed = any(c.status == "FAIL" for c in checks)
    if live_smoke:
        if config is None:
            raise BuildctlError("live smoke needs a valid configuration")
        results = run_smoke(config)
        click.echo(json.dumps(results["summary"], indent=2))
        click.echo(f"full results: {results['path']}")
        failed = failed or not results["all_passed"]
    sys.exit(1 if failed else 0)


@main.command()
@click.option("--repo", required=True, type=click.Path(exists=True, file_okay=False))
@click.option("--request-file", required=True, type=click.Path(exists=True, dir_okay=False))
@click.option("--base", default=None, help="Committed base ref. Required when the checkout has uncommitted changes.")
@click.option("--context-file", default=None, help="JSON manifest: referenced_proposals, selected_base, decisions...")
@click.option("--parent", default=None, help="Earlier task this request continues (its branch becomes the base).")
@click.option("--builder", type=click.Choice(["worker", "session"]), default="worker", show_default=True,
              help="session: this chat owns the build - its questions and stops come back here - and the workers "
                   "build while it watches (`check --wait-only`). Add --chat-builds to edit the worktree in the chat.")
@click.option("--chat-builds", is_flag=True,
              help="Session build only: the chat edits the worktree itself (build-packet, then check).")
@click.pass_context
@_errors
def submit(ctx: click.Context, repo: str, request_file: str, base: str | None, context_file: str | None,
           parent: str | None, builder: str, chat_builds: bool) -> None:
    """Queue a request for Astra architecture."""
    from .chat import this_chat
    from .intake import submit as do_submit

    linked_chat = this_chat(_warn) if builder == "session" else None
    ctrl = _ctrl(ctx)
    if chat_builds and builder != "session":
        raise BuildctlError("--chat-builds applies to --builder session only")
    task_id, dirty = do_submit(ctrl, repo, request_file, base, context_file=context_file, parent=parent,
                               builder=builder, session_builder="chat" if chat_builds else "worker")
    _link_this_chat(ctrl, task_id, "submit", linked_chat)
    if dirty:
        click.echo(f"note: {len(dirty)} uncommitted change(s) in the checkout are not part of this task", err=True)
    click.echo(task_id)


@main.command("import-plan")
@click.option("--repo", required=True, type=click.Path(exists=True, file_okay=False))
@click.option("--bundle", required=True, type=click.Path(exists=True, file_okay=False))
@click.option("--base", required=True)
@click.option("--handoff", "hand_off", is_flag=True,
              help="After import, hand this terminal from Codex to `buildctl follow` (docs/OPERATIONS.md).")
@click.option("--builder", type=click.Choice(["worker", "session"]), default="worker", show_default=True,
              help="session: this chat owns the build - its questions and stops come back here - and the workers "
                   "build while it watches (`check --wait-only`). Add --chat-builds to edit the worktree in the chat.")
@click.option("--chat-builds", is_flag=True,
              help="Session build only: the chat edits the worktree itself (build-packet, then check).")
@click.pass_context
@_errors
def import_plan(ctx: click.Context, repo: str, bundle: str, base: str, hand_off: bool, builder: str,
                chat_builds: bool) -> None:
    """Enqueue an Astra-authored bundle (request.md, architecture.md, contract.json, oracle/) without replanning."""
    from .intake import import_plan as do_import

    if hand_off and builder == "session":
        raise BuildctlError("--handoff ends the session that would build; a session build stays in its chat")
    from .chat import this_chat

    linked_chat = this_chat(_warn) if builder == "session" else None
    ctrl = _ctrl(ctx)
    if chat_builds and builder != "session":
        raise BuildctlError("--chat-builds applies to --builder session only")
    task_id = do_import(ctrl, repo, bundle, base, builder=builder,
                        session_builder="chat" if chat_builds else "worker")
    _link_this_chat(ctrl, task_id, "import-plan", linked_chat)
    click.echo(task_id)
    if hand_off:
        _handoff(ctx, ctrl, task_id)


@main.command("delegate-build")
@click.argument("task_id")
@click.option("--force", is_flag=True, help="The chat that took this turn's build packet has stopped editing.")
@click.pass_context
@_errors
def delegate_build(ctx: click.Context, task_id: str, force: bool) -> None:
    """Session build: let the workers build it from now on, while this chat watches and answers its questions."""
    from .session import delegate

    ctrl = _ctrl(ctx)
    click.echo(json.dumps(delegate(ctrl, task_id, force=force)))


@main.command("build-packet")
@click.argument("task_id")
@click.pass_context
@_errors
def build_packet(ctx: click.Context, task_id: str) -> None:
    """Session build: print what the chat must build (the builder's exact instructions, findings, report schema)."""
    from .chat import this_chat
    from .session import packet
    from .waiting import program_name

    ctrl = _ctrl(ctx)
    text = packet(ctrl, task_id, program_name(ctx.obj["config_path"]))
    _link_this_chat(ctrl, task_id, "build-packet", this_chat(_warn))  # the chat that takes the packet builds it
    click.echo(text)


@main.command()
@click.argument("task_id")
@click.option("--report", "report_path", default=None, type=click.Path(dir_okay=False),
              help="The chat's builder report (JSON). Delivers the build to verification, then waits.")
@click.option("--wait-only", is_flag=True, help="Only wait for the next thing the chat must act on.")
@click.option("--timeout", "timeout_seconds", type=click.FloatRange(min=0), default=3000.0, show_default=True,
              help="Give up waiting after this long (exit 30); 0 = no limit.")
@click.option("--poll-seconds", type=click.FloatRange(min=0.05), default=2.0, show_default=True)
@click.option("--worker-grace", type=click.FloatRange(min=0), default=45.0, show_default=True,
              help="Fail if no worker holds any task lease for this long while the task is active (0 = no check).")
@click.pass_context
@_errors
def check(ctx: click.Context, task_id: str, report_path: str | None, wait_only: bool, timeout_seconds: float,
          poll_seconds: float, worker_grace: float) -> None:
    """Session build: hand the chat's build to the controller's checks and reviews; exit on the chat's next step.
    Exit 0 accepted · 10 your turn to build (findings printed) · 20 the user must decide · 30 still running ·
    1 cancelled · 2 error or rejected report."""
    from .session import EXIT_FOR, deliver, wait_for_turn
    from .waiting import program_name

    if bool(report_path) == wait_only:
        raise BuildctlError("give exactly one of --report FILE or --wait-only")
    prog = program_name(ctx.obj["config_path"])
    if report_path:
        from .chat import this_chat

        ctrl = _ctrl(ctx)
        errors = deliver(ctrl, task_id, report_path)
        _link_this_chat(ctrl, task_id, "check", this_chat(_warn))
        if errors:
            click.echo("builder report rejected; nothing changed. Fix the report (or the build) and run check again:")
            for error in errors:
                click.echo(f"  - {error}")
            sys.exit(2)
        click.echo(f"delivered: {task_id} is verifying the candidate")
    reader = _ctrl(ctx, read_only=True)
    sys.exit(wait_for_turn(reader, task_id, timeout=timeout_seconds, poll_seconds=poll_seconds,
                           worker_grace=worker_grace, prog=prog, emit=click.echo))


def _warn(line: str) -> None:
    click.echo(line, err=True)


def _link_this_chat(ctrl: Controller, task_id: str, source: str, link: dict[str, str] | None) -> None:
    """Record the Claude Code chat driving a session build, so the dashboard can reopen it. Written only when it
    changes: a chat that takes a build over replaces the link, and repeated commands add nothing."""
    from . import chat

    if link is None or ctrl.task(task_id)["builder"] != "session" or chat.linked(ctrl, task_id) == link:
        return
    with ctrl.store.tx() as conn:
        chat.record(conn, task_id, link, source)


@main.command("link-chat")
@click.argument("task_id")
@click.option("--provider", type=click.Choice(["claude", "codex"]), default="claude", show_default=True)
@click.option("--session", "session_id", required=True, help="The chat session/thread id (Matrix codex- prefix is accepted for Codex).")
@click.option("--cwd", required=True, type=click.Path(exists=True, file_okay=False),
              help="The directory that chat was started in.")
@click.pass_context
@_errors
def link_chat(ctx: click.Context, task_id: str, session_id: str, cwd: str, provider: str) -> None:
    """Record which chat is driving a build, for builds submitted before links were recorded."""
    from .chat import link_chat as do_link

    click.echo(json.dumps(do_link(_ctrl(ctx), task_id, session_id, cwd, provider=provider)))


@main.command()
@click.option("--port", type=click.IntRange(min=0, max=65535), default=8799, show_default=True)
@click.option("--hours", type=click.FloatRange(min=0), default=24.0, show_default=True,
              help="Also list builds that finished within this many hours.")
@click.option("--open", "open_browser", is_flag=True, help="Open the page in the default browser.")
@click.pass_context
@_errors
def dashboard(ctx: click.Context, port: int, hours: float, open_browser: bool) -> None:
    """The build inbox as a local web page: cancel, answer, resume with grants, reopen a build's chat."""
    from .dashboard import Dashboard

    try:
        dash = Dashboard(ctx.obj["config_path"], port=port, hours=hours)
    except OSError as exc:
        raise BuildctlError(f"cannot listen on 127.0.0.1:{port}: {exc}") from exc
    click.echo(f"build dashboard: {dash.url}  (Ctrl-C stops it)")
    if open_browser:
        import webbrowser

        webbrowser.open(dash.url)
    try:
        dash.serve_forever()
    except KeyboardInterrupt:
        dash.close()


def _handoff(ctx: click.Context, ctrl: Controller, task_id: str) -> None:
    from .handoff import handoff as do_handoff
    from .waiting import program_name

    message = do_handoff(ctrl, task_id, prog=program_name(ctx.obj["config_path"]),
                         emit=lambda line: click.echo(line, err=True))
    click.echo(message, err=True)


@main.command()
@click.argument("task_id")
@click.pass_context
@_errors
def handoff(ctx: click.Context, task_id: str) -> None:
    """End the planning Codex session after import (closes it under the codex shell function)."""
    _handoff(ctx, _ctrl(ctx), task_id)


@main.command()
@click.option("--hours", type=click.FloatRange(min=0), default=24.0, show_default=True,
              help="Also list builds that finished within this many hours.")
@click.option("--json", "as_json", is_flag=True)
@click.option("--watch", is_flag=True, help="Keep redrawing until Ctrl-C.")
@click.option("--every", "every_seconds", type=click.FloatRange(min=5), default=120.0, show_default=True,
              help="Seconds between redraws with --watch.")
@click.pass_context
@_errors
def inbox(ctx: click.Context, hours: float, as_json: bool, watch: bool, every_seconds: float) -> None:
    """Every build on one screen: what needs you, what is running, what finished. Read-only."""
    import shutil

    from .inbox import entries, render
    from .inbox import watch as redraw
    from .waiting import program_name

    ctrl = _ctrl(ctx, read_only=True)
    # `buildctl` is on PATH for the installed config; name the config explicitly only when one was passed.
    prog = program_name(ctx.obj["config_path"]) if ctx.obj["config_path"] else "buildctl"
    if as_json:
        click.echo(json.dumps(entries(ctrl, hours, prog), indent=2))
        return
    color = sys.stdout.isatty() and not os.environ.get("NO_COLOR")

    def show() -> list[str]:
        width = shutil.get_terminal_size((120, 40)).columns
        return render(entries(ctrl, hours, prog), hours, color=color, width=width)

    if watch:
        redraw(show, every_seconds, click.echo, clear=sys.stdout.isatty())
        return
    click.echo("\n".join(show()))


@main.command("seal-bundle")
@click.argument("bundle", type=click.Path(exists=True, file_okay=False))
@_errors
def seal_bundle(bundle: str) -> None:
    """Fill request_hash, architecture_artifact_id and oracle sha256 fields from the bundle's files."""
    from .intake import seal_bundle as do_seal

    click.echo(json.dumps(do_seal(Path(bundle)), indent=2))


@main.command()
@click.option("--once", is_flag=True, help="Process ready work until none is ready, then exit.")
@click.option("--max-steps", type=int, default=None)
@click.pass_context
@_errors
def worker(ctx: click.Context, once: bool, max_steps: int | None) -> None:
    """Run the worker. Without --once it waits for events without model calls."""
    import signal

    from . import workers
    from .worker import Worker

    ctrl = _ctrl(ctx)
    ctrl.config.require_ready()
    runner = Worker(ctrl)
    from .lesson_drafts import export_all_pending

    export_all_pending(ctrl)  # drafts a crash left unexported on a task's last transition
    if not once:
        def graceful(_signum: int, _frame: Any) -> None:  # launchd bootout: finish the current step, then exit
            runner.stop_reason = workers.SIGNAL
            runner.stop()

        signal.signal(signal.SIGTERM, graceful)
    steps = runner.run(once=once, max_steps=max_steps)
    click.echo(f"worker processed {steps} stage step(s); stopped: {runner.stop_reason}")


@main.command()
@click.option("--note", default="", help="Why (recorded with the request).")
@click.option("--wait", "wait_seconds", type=float, default=0.0, help="Wait up to this long for workers to exit.")
@click.option("--clear", is_flag=True, help="End a drain without installing a release.")
@click.pass_context
@_errors
def drain(ctx: click.Context, note: str, wait_seconds: float, clear: bool) -> None:
    """Stop workers claiming work (before an upgrade). Each finishes the step it is in, then exits."""
    from . import workers

    ctrl = _ctrl(ctx)
    if clear:
        click.echo(json.dumps({"drain_cleared": workers.clear_drain(ctrl)}))
        return
    request = workers.request_drain(ctrl, note)
    deadline = time.time() + wait_seconds
    remaining = workers.live(ctrl.store)
    while remaining and time.time() < deadline:
        time.sleep(0.25)
        remaining = workers.live(ctrl.store)
    summary = [{k: w[k] for k in ("worker_id", "release_id", "pid", "started_at", "heartbeat_at")} for w in remaining]
    click.echo(json.dumps({"drain": request, "live_workers": summary}, indent=2))
    if wait_seconds and remaining:
        raise BuildctlError(f"{len(remaining)} worker(s) still running after {wait_seconds:.0f}s; they finish their "
                            "current step first. Nothing was killed.")


@main.command("release-install")
@click.option("--note", required=True, help="What was installed (for example the release commit).")
@click.pass_context
@_errors
def release_install(ctx: click.Context, note: str) -> None:
    """Record the code this command loaded as the installed release, and end the drain."""
    from . import workers

    click.echo(json.dumps(workers.install_release(_ctrl(ctx), note), indent=2))


@main.command("workers")
@click.pass_context
@_errors
def workers_command(ctx: click.Context) -> None:
    """Installed release, drain request and running workers."""
    from . import workers
    from .release import identity

    ctrl = _ctrl(ctx)
    installed = workers.installed_release(ctrl.store)
    click.echo(json.dumps({
        "installed_release": {k: installed[k] for k in ("release_id", "installed_at", "installed_by")}
        if installed else None,
        "this_command_release": identity()["release_id"], "drain": workers.drain_request(ctrl.store),
        "live_workers": [{k: w[k] for k in ("worker_id", "release_id", "pid", "started_at", "heartbeat_at")}
                         for w in workers.live(ctrl.store)]}, indent=2))


def _recovery_status(ctrl: Controller, task: dict[str, Any], state: Any) -> dict[str, Any] | None:
    """Pools, clocks and episodes of a coordinated task; None for a legacy task (its counters are above)."""
    from .episodes import summary

    if not state.coordinated:
        return None
    return {"budget_pools": {"normal": {"used": state.normal_calls_used, "limit": state.normal_calls_limit},
                             "recovery_reserve": {"used": state.reserve_calls_used, "limit": state.reserve_calls_limit},
                             "dependency_probes": state.probe_calls},
            "time": {"active_seconds": round(state.active_seconds, 1), "active_limit": state.active_limit,
                     "lifetime_seconds": round(state.lifetime_seconds, 1), "lifetime_limit": state.lifetime_limit,
                     "user_wait_seconds": round(state.user_wait_seconds, 1)},
            "waiting": task["ctx"].get("waiting") if task["state"] == "WAITING_DEPENDENCY" else None,
            "episodes": summary(ctrl.store.conn(), task["task_id"])}


def _status(ctrl: Controller, task_id: str) -> dict[str, Any]:
    from .stages.repairs import repair_grants
    from .presentation import outcome

    task = ctrl.task(task_id)
    state = budget.state(ctrl.store, task, ctrl.policy(task))
    decision = None
    if task["pending_decision_id"]:
        row = ctrl.store.one("SELECT * FROM decisions WHERE decision_id=?", (task["pending_decision_id"],))
        decision = {"decision_id": row["decision_id"], "kind": row["kind"],
                    "question": json.loads(row["question_json"]),
                    "file": str(ctrl.paths(task_id).decisions / f"{row['decision_id']}.json")}
    return {
        "task_id": task_id, "state": task["state"], "builder": task["builder"], "blocked_reason": task["blocked_reason"],
        "blocked_detail": task["blocked_detail"], "resume_state": task["resume_state"], "pending_decision": decision,
        "accepted_by": task["accepted_by"], "candidate_commit": task["candidate_commit"],
        "outcome": outcome(ctrl, task_id),
        "contract_version": task["contract_version"], "branch": task["branch"], "worktree": task["worktree_path"],
        "counters": {**{k: task[k] for k in ("repairs_since_review", "review_repair_rounds", "astra_diagnostics_used",
                                             "format_retries_used")}, "repair_grants": repair_grants(task, ctrl.policy(task))},
        "budget": {"calls_used": state.calls_used, "calls_limit": state.calls_limit,
                   "tokens_known": state.tokens_known, "calls_with_unknown_usage": state.unknown_usage_calls,
                   "seconds_to_deadline": int(state.deadline_ts - time.time())},
        "recovery": _recovery_status(ctrl, task, state),
        "external_jobs": [{k: r[k] for k in ("idempotency_key", "verification_id", "status", "attempts", "last_result")}
                          for r in ctrl.store.query("SELECT * FROM external_jobs WHERE task_id=? ORDER BY created_at",
                                                    (task_id,))],
        "open_findings": [f["finding_id"] for f in ctrl.open_findings(task_id)],
        "diagnosis": _diagnosis_status(ctrl, task_id),
        "recent_events": [f"{e['created_at']} {e['type']}" for e in ctrl.store.events(task_id)[-10:]],
        "report": str(ctrl.paths(task_id).report),
    }


def _diagnosis_status(ctrl: Controller, task_id: str) -> dict[str, Any]:
    """Confirmed, exploratory and rejected diagnoses stay separate counts (details: `buildctl diagnosis status`)."""
    from .diagnosis_report import summary

    data = summary(ctrl, task_id)
    return {"confirmed": data["confirmed"], "exploratory": data["exploratory"],
            "rejected_proposals": data["rejected_proposals"],
            "active_receipts": [r["subject_id"] for r in data["receipts"] if r["status"] == "active"]}


@main.command()
@click.argument("task_id")
@click.option("--json", "as_json", is_flag=True)
@click.pass_context
@_errors
def status(ctx: click.Context, task_id: str, as_json: bool) -> None:
    """Show task state, pending decision, counters and budget."""
    info = _status(_ctrl(ctx), task_id)
    if as_json:
        click.echo(json.dumps(info, indent=2))
        return
    for key, value in info.items():
        click.echo(f"{key}: {json.dumps(value) if isinstance(value, (dict, list)) else value}")


@main.command()
@click.argument("task_id")
@click.pass_context
@_errors
def report(ctx: click.Context, task_id: str) -> None:
    """Regenerate and print the task report."""
    ctrl = _ctrl(ctx)
    ctrl.write_report(task_id, raise_errors=True)
    click.echo(ctrl.paths(task_id).report.read_text(encoding="utf-8"))


@main.command()
@click.argument("task_id")
@click.option("--follow", is_flag=True)
@click.pass_context
@_errors
def events(ctx: click.Context, task_id: str, follow: bool) -> None:
    """Print the controller event stream for a task (JSON lines)."""
    ctrl = _ctrl(ctx)
    ctrl.task(task_id)
    seen = 0
    while True:
        rows = ctrl.store.query("SELECT * FROM events WHERE task_id=? AND seq>? ORDER BY seq", (task_id, seen))
        for row in rows:
            click.echo(json.dumps({"seq": row["seq"], "at": row["created_at"], "type": row["type"],
                                   "payload": json.loads(row["payload_json"])}))
            seen = row["seq"]
        if not follow:
            return
        time.sleep(1.0)


@main.command()
@click.argument("task_id")
@click.option("--after", type=click.IntRange(min=0), default=None,
              help="Report the first milestone after this event sequence number (the `next:` line of a previous "
                   "wait). Default: the next milestone from now.")
@click.option("--timeout", "timeout_seconds", type=click.FloatRange(min=0), default=1200.0, show_default=True,
              help="Return `status: waiting` after this many seconds without a milestone (0 = no limit).")
@click.option("--poll-seconds", type=click.FloatRange(min=0.05), default=1.0, show_default=True)
@click.option("--worker-grace", type=click.FloatRange(min=0), default=45.0, show_default=True,
              help="Fail if no worker holds any task lease for this long while the task is active (0 = no check).")
@click.pass_context
@_errors
def wait(ctx: click.Context, task_id: str, after: int | None, timeout_seconds: float, poll_seconds: float,
         worker_grace: float) -> None:
    """Block until the task's next milestone, streaming readable agent activity meanwhile. Read-only."""
    from .waiting import Waiter, program_name

    ctrl = _ctrl(ctx, read_only=True)
    Waiter(ctrl, task_id, after=after, timeout=timeout_seconds, poll_seconds=poll_seconds, worker_grace=worker_grace,
           emit=click.echo, prog=program_name(ctx.obj["config_path"])).run()


@main.command()
@click.argument("task_id")
@click.option("--grant-calls", type=int, default=0, help="Explicitly grant additional model calls.")
@click.option("--grant-seconds", type=float, default=0.0, help="Explicitly extend the wall-time budget.")
@click.option("--grant-repairs", type=int, default=0,
              help="Explicitly authorize N more repair attempts for a task blocked by repair_limit.")
@click.pass_context
@_errors
def resume(ctx: click.Context, task_id: str, grant_calls: int, grant_seconds: float, grant_repairs: int) -> None:
    """Resume a task blocked for a resumable reason."""
    click.echo(f"resumed into {decisions.resume(_ctrl(ctx), task_id, grant_calls, grant_seconds, grant_repairs)}")


@main.command()
@click.argument("task_id")
@click.option("--after", type=click.IntRange(min=0), default=None,
              help="Start after this event sequence number. Default: from now (a stopped task is reported at once).")
@click.option("--poll-seconds", type=click.FloatRange(min=0.05), default=1.0, show_default=True)
@click.option("--worker-grace", type=click.FloatRange(min=0), default=45.0, show_default=True,
              help="Fail if no worker holds any task lease for this long while the task is active (0 = no check).")
@click.option("--assistant", default="codex", show_default=True,
              help="Command that opens a fresh session to discuss a blocked task; the prompt is its last argument.")
@click.pass_context
@_errors
def follow(ctx: click.Context, task_id: str, after: int | None, poll_seconds: float, worker_grace: float,
           assistant: str) -> None:
    """Follow a task in this terminal with no model in the loop; decide here when it blocks."""
    import shlex

    from .follow import EXIT_STATUS, Follower
    from .waiting import program_name

    argv = shlex.split(assistant)
    if not argv:
        raise BuildctlError("--assistant must name a command")
    reader = _ctrl(ctx, read_only=True)
    status = Follower(reader, lambda: _ctrl(ctx), task_id, after=after, poll_seconds=poll_seconds,
                      worker_grace=worker_grace, prog=program_name(ctx.obj["config_path"]), assistant=argv).run()
    sys.exit(EXIT_STATUS[status])


@main.command()
@click.argument("task_id")
@click.option("--file", "answer_file", required=True, type=click.Path(exists=True, dir_okay=False))
@click.pass_context
@_errors
def answer(ctx: click.Context, task_id: str, answer_file: str) -> None:
    """Answer the pending decision: JSON {"decision_id", "choice", "text"}."""
    click.echo(f"answered {decisions.answer(_ctrl(ctx), task_id, Path(answer_file))} decision")


@main.command()
@click.argument("task_id")
@click.argument("reason", required=False, default="")
@click.option("--by-user", is_flag=True, required=True,
              help="Required: you, the owner, accept this build on your own authority.")
@click.option("--candidate", default=None, help="Accept this commit instead of the build's latest candidate.")
@click.pass_context
@_errors
def accept(ctx: click.Context, task_id: str, reason: str, by_user: bool, candidate: str | None) -> None:
    """Accept a build now, from any state, whatever its checks, findings, budget or earlier answers say."""
    click.echo(json.dumps(decisions.accept_by_user(_ctrl(ctx), task_id, reason, candidate), indent=2))


@main.command()
@click.argument("task_id")
@click.pass_context
@_errors
def cancel(ctx: click.Context, task_id: str) -> None:
    """Cancel a task and stop its owned processes."""
    click.echo(json.dumps(decisions.cancel(_ctrl(ctx), task_id)))


@main.command("restore-environment")
@click.argument("task_id")
@click.option("--profile", required=True)
@click.option("--note", required=True, help="Record the operator's authorization.")
@click.pass_context
@_errors
def restore_environment(ctx: click.Context, task_id: str, profile: str, note: str) -> None:
    """Restore an existing profile for a blocked task; preserve frozen policy and checks."""
    from .environments import restore

    restore(_ctrl(ctx), task_id, profile, note)
    click.echo(f"restored {profile}; task remains blocked pending answer or resume")


@main.command("provision")
@click.argument("task_id")
@click.option("--spec", "spec_id", required=True, help="Verification spec id, e.g. V-live.")
@click.option("--file", "files", multiple=True, help="REL=SOURCE: copy SOURCE to {artifact_dir}/REL each run.")
@click.option("--file-env", "file_env", multiple=True, help="NAME=REL: set NAME to that file's path in the run.")
@click.option("--set", "set_env", multiple=True, help="NAME=VALUE: a non-secret variable (stored on the task).")
@click.option("--pass", "pass_env", multiple=True, help="NAME: pass this variable from the worker environment.")
@click.option("--note", required=True, help="Record the operator's authorization.")
@click.pass_context
@_errors
def provision_command(ctx: click.Context, task_id: str, spec_id: str, files: tuple[str, ...],
                      file_env: tuple[str, ...], set_env: tuple[str, ...], pass_env: tuple[str, ...],
                      note: str) -> None:
    """Provision run configuration (files and variables) for every run of one verification spec."""
    from .provisioning import provision

    record = provision(_ctrl(ctx), task_id, spec_id, list(files), list(file_env), list(set_env),
                       list(pass_env), note)
    click.echo(json.dumps({"spec_id": spec_id, **record}, indent=2))


@main.command("rebind-policy")
@click.argument("task_id")
@click.option("--note", required=True, help="Record the operator's authorization.")
@click.pass_context
@_errors
def rebind_policy(ctx: click.Context, task_id: str, note: str) -> None:
    """Move a blocked task onto the installed policy; checks rerun before its next review."""
    old, new = decisions.rebind_policy(_ctrl(ctx), task_id, note)
    click.echo(f"{task_id}: policy {old} -> {new}; task remains blocked pending answer or resume")


@main.command("recovery-migrate")
@click.argument("task_id")
@click.option("--preview", "mode", flag_value="preview", default=True, help="Read-only report (default).")
@click.option("--apply", "mode", flag_value="apply", help="Move the blocked task onto the recovery coordinator.")
@click.option("--note", default="", help="The operator's authorization (required with --apply).")
@click.pass_context
@_errors
def recovery_migrate(ctx: click.Context, task_id: str, mode: str, note: str) -> None:
    """Preview or apply moving a legacy blocked task onto the recovery coordinator (acceptance criteria unchanged)."""
    from . import migration

    if mode == "apply":
        report = migration.apply(_ctrl(ctx), task_id, note)
    else:
        config = load_config(ctx.obj["config_path"])
        report = migration.preview(_ctrl(ctx, read_only=True, config=config), task_id)
    click.echo(json.dumps(report, indent=2, sort_keys=True))


@main.command("certify-reviewer")
@click.option("--evidence", type=click.Path(exists=True, dir_okay=False), default=None)
@click.option("--show-binding", is_flag=True, help="Print the model/prompt/policy identity evidence must bind to.")
@click.option("--list", "list_certs", is_flag=True)
@click.option("--suspend", "suspend_id", default=None)
@click.option("--reason", default="operator suspension")
@click.pass_context
@_errors
def certify_reviewer(ctx: click.Context, evidence: str | None, show_binding: bool, list_certs: bool,
                     suspend_id: str | None, reason: str) -> None:
    """Operator-only certification of the routine reviewer from a frozen evaluation report."""
    ctrl = _ctrl(ctx)
    config = ctrl.config
    if show_binding:
        click.echo(json.dumps({"reviewer_model": config.routine_reviewer_model,
                               "prompt_fingerprint": prompt_fingerprint("routine_reviewer"),
                               "policy_hash": load_policy(config.policy_file).hash}, indent=2))
    elif list_certs:
        for row in ctrl.store.query("SELECT * FROM reviewer_certifications ORDER BY created_at"):
            click.echo(json.dumps({k: row[k] for k in ("cert_id", "reviewer_model", "status", "status_reason",
                                                       "task_classes_json", "approved_by", "created_at")}))
    elif suspend_id:
        suspend(ctrl.store, suspend_id, reason)
        click.echo(f"suspended {suspend_id}")
    elif evidence:
        config.require_ready()
        cert_id, stats = certify(ctrl.store, config.state_root, Path(evidence),
                                 reviewer_model=config.routine_reviewer_model,
                                 prompt_fingerprint=prompt_fingerprint("routine_reviewer"),
                                 policy_hash=load_policy(config.policy_file).hash)
        click.echo(json.dumps({"cert_id": cert_id, **stats}, indent=2))
        click.echo("note: routine acceptance also requires policy routine_auto_accept=true", err=True)
    else:
        raise BuildctlError("give --evidence FILE, --show-binding, --list, or --suspend CERT_ID")


@main.command("resolve-disagreement")
@click.argument("disagreement_id")
@click.option("--resolution", required=True,
              type=click.Choice(["confirmed_false_accept", "reviewer_correct", "ambiguous"]))
@click.option("--material", is_flag=True)
@click.option("--note", required=True)
@click.pass_context
@_errors
def resolve_disagreement(ctx: click.Context, disagreement_id: str, resolution: str, material: bool,
                         note: str) -> None:
    """Record the final resolution of a routine-vs-Astra disagreement (against source/evidence)."""
    decisions.resolve_disagreement(_ctrl(ctx), disagreement_id, resolution, material, note)
    click.echo(f"resolved {disagreement_id}: {resolution}")


@main.command("report-defect")
@click.argument("task_id")
@click.option("--material", is_flag=True)
@click.option("--note", required=True)
@click.pass_context
@_errors
def report_defect(ctx: click.Context, task_id: str, material: bool, note: str) -> None:
    """Record a defect found after acceptance; a material one suspends the accepting certification."""
    click.echo(json.dumps({"suspended": decisions.report_defect(_ctrl(ctx), task_id, material, note)}))


@main.command()
@click.option("--json", "as_json", is_flag=True)
@click.option("--notify", "send", is_flag=True,
              help="Notify new problems, remind hourly while they last, and say when they clear (the watchdog).")
@click.pass_context
@_errors
def health(ctx: click.Context, as_json: bool, send: bool) -> None:
    """Check that everything which should be progressing is: workers, active builds, the GPU queue. No model."""
    from .health import problems as find
    from .health import watch_once

    ctrl = _ctrl(ctx, read_only=True)
    result = watch_once(ctrl) if send else {"problems": find(ctrl), "sent": [], "failures": []}
    if as_json:
        click.echo(json.dumps(result, indent=2))
    elif result["problems"]:
        click.echo("\n".join(f"✗ {p['message']}" for p in result["problems"]))
    else:
        click.echo("✓ everything that should be progressing is")
    if result["failures"]:
        raise BuildctlError("notification failed, so the user was not alerted: " + "; ".join(result["failures"]))


@main.command()
@click.argument("task_id")
@click.argument("reason", required=False, default="")
@click.option("--by-user", is_flag=True, help="Accept the build on your own authority first, if it is not accepted.")
@click.pass_context
@_errors
def land(ctx: click.Context, task_id: str, reason: str, by_user: bool) -> None:
    """Merge an accepted build into the repository's current branch (refuses if your own edits would collide)."""
    from .workspace import land as do_land

    ctrl = _ctrl(ctx)
    if by_user and ctrl.task(task_id)["state"] != "ACCEPTED":
        click.echo(json.dumps(decisions.accept_by_user(ctrl, task_id, reason), indent=2))
    click.echo(json.dumps(do_land(ctrl, task_id, manual_exception=by_user), indent=2))


@main.command("reconcile-land")
@click.argument("task_id")
@click.argument("reason", required=False, default="")
@click.option("--commit", required=True, help="The commit on --into that holds the build you merged yourself.")
@click.option("--into", required=True, help="The branch you merged it into.")
@click.option("--by-user", is_flag=True, required=True, help="Required: you merged it and say it is done.")
@click.pass_context
@_errors
def reconcile_land_cmd(ctx: click.Context, task_id: str, reason: str, commit: str, into: str, by_user: bool) -> None:
    """Record a build you merged yourself as finished (accepting it first if needed). Nothing is merged again."""
    from .workspace import reconcile_land

    click.echo(json.dumps(reconcile_land(_ctrl(ctx), task_id, commit, into, reason), indent=2))


@main.command("launchd-plist")
@click.option("--instance", type=click.IntRange(min=1), default=None,
              help="Worker instance number: its own launchd job, label and log suffixed .N. Install several "
                   "instances to build tasks in parallel (each worker runs one task at a time).")
@click.option("--watchdog", is_flag=True,
              help="Print the watchdog job instead: `health --notify` every two minutes.")
@click.pass_context
@_errors
def launchd_plist(ctx: click.Context, instance: int | None, watchdog: bool) -> None:
    """Print a launchd plist for a persistent worker or the watchdog. Installing it is an explicit, separate step."""
    from xml.sax.saxutils import escape

    config = load_config(ctx.obj["config_path"])
    if watchdog and instance:
        raise BuildctlError("--watchdog and --instance are separate jobs; pass one")
    suffix = f".{instance}" if instance else ""
    name = "watchdog" if watchdog else f"worker{suffix}"
    log = config.state_root / f"{name}.log"
    path = os.environ.get("PATH")
    if not path:
        raise BuildctlError("PATH is empty: the worker needs it to find codex, claude, git and python")
    command = "<string>health</string><string>--notify</string>" if watchdog else "<string>worker</string>"
    schedule = ("<key>StartInterval</key><integer>120</integer>" if watchdog
                else "<key>KeepAlive</key><true/>")
    click.echo(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.local.agent-build-controller.{name}</string>
  <key>ProgramArguments</key><array>
    <string>{sys.executable}</string><string>-m</string><string>buildctl</string>
    <string>--config</string><string>{config.path}</string>{command}
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>{escape(path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  {schedule}
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict></plist>""")


from .diagnosis_cli import diagnosis_group  # noqa: E402  (registered after main exists)

main.add_command(diagnosis_group)

from .shadow.cli import shadow as _shadow_group  # noqa: E402  (registered last: a self-contained command group)

main.add_command(_shadow_group)


from .delivery_cli import register as _register_delivery
_register_delivery(main)
from .coordination_cli import main as _coordination_group
main.add_command(_coordination_group, name="coordination")
from .efficiency_cli import efficiency as _efficiency_group
main.add_command(_efficiency_group)

from .effects_cli import main as _effects_group
main.add_command(_effects_group, name="effects")

from .outcomes_cli import register as _register_outcomes
_register_outcomes(main)
