"""Click commands for delivery; the root CLI may register this group."""
from __future__ import annotations
import json
import click
from . import delivery

def register(main):
    from .cli import _errors
    @main.group("delivery")
    def group(): pass
    @group.command("status")
    @click.argument("task_id")
    @click.pass_context
    @_errors
    def show(ctx, task_id):
        from .cli import _ctrl
        click.echo(json.dumps(delivery.status(_ctrl(ctx, read_only=True),task_id),sort_keys=True))
    @group.command("tick")
    @click.pass_context
    @_errors
    def tick(ctx):
        from .cli import _ctrl
        click.echo(json.dumps(delivery.tick(_ctrl(ctx)),sort_keys=True))
    @group.command("enroll")
    @click.option("--repo", required=True)
    @click.option("--destination-ref", required=True)
    @click.option("--checks-json", required=True, type=click.Path(exists=True, dir_okay=False))
    @click.option("--environment", "environment_identity", default="local")
    @click.pass_context
    @_errors
    def enroll_cmd(ctx, repo, destination_ref, checks_json, environment_identity):
        from .cli import _ctrl
        try:
            with open(checks_json, encoding="utf-8") as handle:
                checks = json.load(handle)
        except (OSError, ValueError) as exc:
            raise delivery.BuildctlError(f"invalid checks file: {exc}") from exc
        click.echo(json.dumps(delivery.enroll(_ctrl(ctx),repo,destination_ref,checks,environment_identity=environment_identity),sort_keys=True))
    @group.command("enqueue")
    @click.argument("task_id")
    @click.option("--enrollment-id", required=True)
    @click.pass_context
    @_errors
    def enqueue_cmd(ctx, task_id, enrollment_id):
        from .cli import _ctrl
        click.echo(json.dumps(delivery.enqueue(_ctrl(ctx),task_id,enrollment_id),sort_keys=True))
    @group.command("revoke")
    @click.argument("enrollment_id")
    @click.pass_context
    @_errors
    def revoke_cmd(ctx, enrollment_id):
        from .cli import _ctrl
        ctrl=_ctrl(ctx)
        with ctrl.store.tx() as con:
            con.execute("UPDATE delivery_enrollments SET status='revoked',updated_at=? WHERE enrollment_id=?",(delivery.utc_now(),enrollment_id))
        click.echo(json.dumps({"enrollment_id":enrollment_id,"status":"revoked"}))
    @group.command("cancel")
    @click.argument("delivery_id")
    @click.pass_context
    @_errors
    def cancel_cmd(ctx, delivery_id):
        from .cli import _ctrl
        click.echo(json.dumps(delivery.cancel(_ctrl(ctx), delivery_id), sort_keys=True))
    return group
