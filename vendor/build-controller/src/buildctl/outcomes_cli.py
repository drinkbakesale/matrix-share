"""Inspect evidence-based outcomes and preserve finding follow-up references."""
import json
import click
from . import outcomes
from .util import BuildctlError


def register(main):
    from .cli import _ctrl, _errors

    @main.group('outcomes')
    def group():
        pass

    @group.command('status')
    @click.argument('task_id')
    @click.pass_context
    @_errors
    def status(ctx, task_id):
        click.echo(json.dumps(outcomes.status(_ctrl(ctx, read_only=True), task_id), sort_keys=True))

    @group.command('link-finding')
    @click.argument('task_id')
    @click.argument('finding_id')
    @click.argument('successor_task_id')
    @click.argument('successor_finding_id')
    @click.option('--reason', required=True)
    @click.pass_context
    @_errors
    def link(ctx, task_id, finding_id, successor_task_id, successor_finding_id, reason):
        ctrl = _ctrl(ctx)
        _, frozen, _ = ctrl.contract(ctrl.task(successor_task_id))
        try:
            outcomes.link_successor(ctrl, task_id, finding_id, successor_finding_id,
                                    successor_task_id=successor_task_id,
                                    contract_hash=frozen['contract_hash'], evidence={'reason': reason})
        except ValueError as exc:
            raise BuildctlError(str(exc)) from exc
        click.echo(json.dumps({'linked': True, 'source_status_unchanged': True}))
