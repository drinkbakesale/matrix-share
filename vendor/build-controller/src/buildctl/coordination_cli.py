"""Resource claim and lease commands."""
from __future__ import annotations
import json
import click
from .cli import _ctrl, _errors
from .coordination import Lease, register, acquire, release, worker_ready

@click.group()
@click.option("--config", "config_path", required=False, type=click.Path(dir_okay=False), hidden=True)
@click.pass_context
def main(ctx, config_path):
    ctx.ensure_object(dict)
    if config_path:
        ctx.obj["config_path"] = config_path

@main.command("register")
@click.argument("task_id")
@click.option("--claim", "claims", multiple=True, help="resource=read|write")
@click.option("--depends-on", "deps", multiple=True)
@click.pass_context
@_errors
def register_cmd(ctx, task_id, claims, deps):
    parsed = []
    for value in claims:
        resource, sep, mode = value.rpartition("=")
        if not sep: raise click.ClickException("--claim must be resource=read|write")
        parsed.append({"resource": resource, "mode": mode})
    click.echo(json.dumps(register(_ctrl(ctx).store, task_id, parsed, deps), sort_keys=True))

@main.command("ready")
@click.argument("task_id")
@click.pass_context
@_errors
def ready(ctx, task_id):
    from .coordination import worker_ready
    click.echo(json.dumps({"task_id": task_id, "ready": worker_ready(_ctrl(ctx).store, task_id)}))

@main.command("acquire")
@click.argument("task_id")
@click.option("--ttl", type=float, default=60.0)
@click.pass_context
@_errors
def acquire_cmd(ctx, task_id, ttl):
    click.echo(json.dumps(acquire(_ctrl(ctx).store, task_id, ttl).__dict__, default=lambda o: o.__dict__, sort_keys=True))

@main.command("release")
@click.argument("task_id")
@click.argument("lease_id")
@click.option("--generation", type=int, default=0)
@click.pass_context
@_errors
def release_cmd(ctx, task_id, lease_id, generation):
    release(_ctrl(ctx).store, Lease(task_id, lease_id, generation, 0.0, ()))
    click.echo(json.dumps({"released": lease_id, "task_id": task_id}, sort_keys=True))

if __name__ == "__main__": main()
