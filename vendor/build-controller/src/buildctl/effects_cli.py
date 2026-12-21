"""Offline local-file effect commands for executable verification."""
from __future__ import annotations
import json
from pathlib import Path
import click
from .cli import _ctrl, _errors
from .coordination import acquire, assert_fresh, register, release
from .effects import LocalFileAdapter, run

@click.group()
@click.option("--config", "config_path", required=False, type=click.Path(dir_okay=False), hidden=True)
@click.pass_context
def main(ctx, config_path):
    ctx.ensure_object(dict)
    if config_path:
        ctx.obj["config_path"] = config_path

@main.command("local-apply")
@click.argument("task_id")
@click.option("--file", "path", required=True, type=click.Path(dir_okay=False))
@click.option("--key", required=True)
@click.option("--state", required=True, help="JSON semantic state")
@click.option("--expected-revision", required=True, help="Remote revision observed immediately before mutation")
@click.option("--max-attempts", default=3, type=click.IntRange(1, 10))
@click.pass_context
@_errors
def local_apply(ctx, task_id, path, key, state, expected_revision, max_attempts):
    ctrl = _ctrl(ctx); task = ctrl.task(task_id)
    if not task or not task.get("candidate_commit"):
        raise click.ClickException("task has no current candidate")
    target = str(Path(path).resolve()); contract, frozen, _ = ctrl.contract(task)
    existing = [{"resource": r["resource"], "mode": r["mode"]} for r in ctrl.store.query("SELECT resource,mode FROM coordination_claims WHERE task_id=?", (task_id,))]
    claims = [c for c in existing if c["resource"] != target] + [{"resource": target, "mode": "write"}]
    register(ctrl.store, task_id, claims, [r["depends_on"] for r in ctrl.store.query("SELECT depends_on FROM coordination_dependencies WHERE task_id=?", (task_id,))])
    lease = acquire(ctrl.store, task_id, ttl=float(ctrl.config.worker["lease_seconds"]))
    class Fence:
        def assert_fresh(self): assert_fresh(ctrl.store, lease, resource=target)
    try:
        result = run(ctrl.store, task_id, LocalFileAdapter(target), key, json.loads(state), expected_revision, max_attempts,
                     fencing=Fence(), binding={"candidate": task["candidate_commit"], "contract": frozen["contract_hash"],
                                               "environment": task["policy_hash"], "target": target})
        click.echo(json.dumps(result.__dict__, sort_keys=True))
    finally:
        release(ctrl.store, lease)

@main.command("status")
@click.argument("key")
@click.pass_context
@_errors
def status(ctx, key):
    row = _ctrl(ctx, read_only=True).store.one("SELECT * FROM external_effects WHERE idempotency_key=?", (key,))
    if row is None: raise click.ClickException("unknown effect key")
    click.echo(json.dumps(dict(row), sort_keys=True))

if __name__ == "__main__": main()
