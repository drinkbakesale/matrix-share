"""Small JSON CLI for inspecting efficiency metrics and capsules."""

from __future__ import annotations

import json
import click

from .efficiency import capsule, metrics
from .cli import _errors


@click.group()
def efficiency():
    """Inspect bounded repair and delivery efficiency metrics."""
    pass


@efficiency.command("metrics")
@click.argument("task_id")
@click.pass_context
@_errors
def metrics_cmd(ctx, task_id):
    from .cli import _ctrl
    click.echo(json.dumps(metrics(_ctrl(ctx, read_only=True), task_id), sort_keys=True))


@efficiency.command("capsule")
@click.argument("task_id")
@click.pass_context
@_errors
def capsule_cmd(ctx, task_id):
    from .cli import _ctrl
    click.echo(json.dumps(capsule(_ctrl(ctx, read_only=True), task_id), sort_keys=True))
