"""Durable integration queue. A receipt names the exact combined commit checked.

Git repository locks serialize integration, SQLite records intentions, and Git CAS
fences the effect. A dead process releases the OS lock; its successor reconciles
APPLYING before attempting anything else. No model calls run in this queue.
"""
from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import re
import sys
import time
from contextlib import contextmanager
from typing import Any

from . import integration
from .faults import maybe_crash
from .store import add_event
from .util import BuildctlError, new_id, sha256_json, sha256_file, utc_now, atomic_write_text
from .workspace import git_text, git

ACTIVE = ('QUEUED', 'PREPARING', 'VERIFYING', 'APPLYING')
TERMINAL = {'INTEGRATED', 'FAILED', 'CANCELLED'}
MAX_ATTEMPTS = 3


def _paused(ctrl):
    return bool(ctrl.store.one("SELECT 1 FROM controller_flags WHERE name IN ('reliable_paused','drain')"))


def _spec(raw):
    if not isinstance(raw, dict) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}', str(raw.get('id', ''))):
        raise BuildctlError('every enrolled check needs a safe id and argv')
    argv = raw.get('argv')
    if not isinstance(argv, list) or not argv or not all(isinstance(x, str) and x for x in argv):
        raise BuildctlError('every enrolled check needs id and argv')
    parser = raw.get('result_parser')
    ids = raw.get('expected_test_ids')
    if parser not in {'junit_xml', 'json_assertions'} or not isinstance(ids, list) or not ids or not all(isinstance(x, str) and x for x in ids):
        raise BuildctlError('integration checks require a result_parser and nonempty expected_test_ids; exit zero alone is not evidence')
    timeout = raw.get('timeout_seconds', 300)
    if not isinstance(timeout, (int, float)) or not 0 < timeout <= 3600:
        raise BuildctlError('check timeout_seconds must be between 0 and 3600')
    spec = {'requirement_ids': [], 'kind': 'regression', 'cwd': 'candidate', 'timeout_seconds': timeout,
            'expected_exit_codes': [0], 'environment_profile': 'local', 'network_policy': 'none',
            'allowed_skips': [], 'artifact_paths': [], 'oracle_state': 'frozen', 'materialize_paths': [],
            'oracle_artifact_ids': [], 'prose_oracle': '', **raw}
    if parser == 'json_assertions' and not spec['artifact_paths']:
        raise BuildctlError('JSON assertion checks require artifact_paths')
    if spec['cwd'] not in {'candidate', 'oracle'}:
        raise BuildctlError('check cwd must be candidate or oracle')
    return spec


def enroll(ctrl, repo_path, destination_ref, checks, *, environment_identity='local',
           destination_kind='local_branch', authority=None, note=''):
    repo = Path(repo_path).resolve()
    if destination_kind != 'local_branch' or not destination_ref.startswith('refs/heads/'):
        raise BuildctlError('integration requires an explicit refs/heads/... local destination')
    git(['check-ref-format', destination_ref], repo)
    git(['rev-parse', '--verify', destination_ref + '^{commit}'], repo)
    if not isinstance(checks, list) or not checks or len(checks) > 100:
        raise BuildctlError('destination enrollment requires at least one executable check (maximum 100)')
    checks = [_spec(x) for x in checks]
    if len({x['id'] for x in checks}) != len(checks):
        raise BuildctlError('duplicate integration check ids')
    if not isinstance(environment_identity, str) or not environment_identity.strip():
        raise BuildctlError('environment identity is required')
    now, eid = utc_now(), new_id('enrl')
    with ctrl.store.tx() as con:
        con.execute('INSERT INTO delivery_enrollments VALUES (?,?,?,?,?,?,?,?,?,?)',
                    (eid, str(repo), destination_ref, destination_kind, environment_identity,
                     json.dumps(checks, sort_keys=True), json.dumps(authority or {}), 'active', now, now))
        add_event(con, None, 'destination_enrolled', {'enrollment_id': eid, 'repo': str(repo),
                                                     'destination_ref': destination_ref, 'note': note[:1000]})
    return {'enrollment_id': eid, 'repo_path': str(repo), 'destination_ref': destination_ref,
            'environment_identity': environment_identity}


def _enrollment(ctrl, eid):
    en = ctrl.store.one('SELECT * FROM delivery_enrollments WHERE enrollment_id=?', (eid,))
    if not en or en['status'] != 'active':
        raise BuildctlError('destination enrollment is missing or revoked')
    authority = json.loads(en['authority_json'] or '{}')
    if authority.get('expires_ts') is not None and float(authority['expires_ts']) <= time.time():
        raise BuildctlError('destination enrollment authorization expired')
    return en


def _enrollment_hash(en):
    return sha256_json({k: en[k] for k in ('enrollment_id', 'repo_path', 'destination_ref', 'destination_kind',
                                         'environment_id', 'checks_json', 'authority_json')})


def enqueue(ctrl, task_id, enrollment_id):
    if _paused(ctrl):
        raise BuildctlError('delivery queue is paused')
    task = ctrl.task(task_id)
    if not task.get('candidate_commit'):
        raise BuildctlError('cannot deliver a task with no candidate commit')
    if task['state'] != 'ACCEPTED':
        raise BuildctlError('only an accepted candidate may enter the integration queue')
    en = _enrollment(ctrl, enrollment_id)
    if Path(en['repo_path']).resolve() != Path(task['repo_path']).resolve():
        raise BuildctlError('enrollment repository does not match task')
    contract, frozen, _ = ctrl.contract(task)
    checks = [_spec(x) for x in json.loads(en['checks_json'])]
    if not checks:
        raise BuildctlError('destination enrollment has no checks')
    destination = sha256_json({'repo': en['repo_path'], 'ref': en['destination_ref'], 'kind': en['destination_kind']})
    plan = {'enrollment_id': enrollment_id, 'enrollment_hash': _enrollment_hash(en), 'checks': checks,
            'contract_version': task['contract_version'], 'task_version': task['version']}
    now = utc_now()
    with ctrl.store.tx() as con:
        existing = con.execute('SELECT delivery_id FROM delivery_records WHERE task_id=? AND candidate_commit=? '
                               'AND destination_identity=? AND environment_identity=?',
                               (task_id, task['candidate_commit'], destination, en['environment_id'])).fetchone()
        if not existing:
            did = new_id('dlv')
            con.execute('INSERT INTO delivery_records VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                        (did, task_id, task['candidate_commit'], frozen['contract_hash'], destination,
                         en['environment_id'], en['destination_ref'], en['destination_kind'], en['repo_path'],
                         task['base_commit'], json.dumps(plan, sort_keys=True), sha256_json(plan), 'QUEUED',
                         0, None, None, None, now, now))
            add_event(con, task_id, 'delivery_queued', {'delivery_id': did, 'candidate_commit': task['candidate_commit']})
    ctrl.notify()
    return status(ctrl, task_id)


def delivery_for_task(ctrl, task_id):
    row = ctrl.store.one('SELECT * FROM delivery_records WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1', (task_id,))
    if row:
        row['plan'] = json.loads(row['plan_json'])
    return row


def status(ctrl, task_id):
    row = delivery_for_task(ctrl, task_id)
    if not row:
        return {'task_id': task_id, 'delivery': 'candidate' if ctrl.task(task_id).get('candidate_commit') else 'none', 'state': None}
    receipt = ctrl.store.one('SELECT * FROM delivery_receipts WHERE delivery_id=?', (row['delivery_id'],))
    return {k: row[k] for k in ('task_id', 'delivery_id', 'state', 'candidate_commit', 'attempts', 'detail', 'error_class')} | {
        'destination_ref': row['destination_ref'], 'environment_identity': row['environment_identity'], 'receipt': receipt}


def _fail(ctrl, row, detail, error_class='permanent'):
    with ctrl.store.tx() as con:
        con.execute("UPDATE delivery_records SET state='FAILED',detail=?,error_class=?,updated_at=? "
                    "WHERE delivery_id=? AND state NOT IN ('INTEGRATED','CANCELLED')",
                    (str(detail)[:2000], error_class, utc_now(), row['delivery_id']))
        add_event(con, row['task_id'], 'delivery_failed', {'delivery_id': row['delivery_id'],
                  'error_class': error_class, 'detail': str(detail)[:500]}, key='delivery_failed:' + row['delivery_id'])


@contextmanager
def _lock(repo):
    path = integration.git_common_dir(repo) / 'buildctl-integration.lock'
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    held = False
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            held = True
        except BlockingIOError:
            pass
        yield held
    finally:
        if held:
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _validate(ctrl, row):
    if _paused(ctrl):
        raise BuildctlError('delivery paused before apply')
    latest = ctrl.store.one('SELECT state FROM delivery_records WHERE delivery_id=?', (row['delivery_id'],))
    if latest['state'] == 'CANCELLED':
        raise BuildctlError('delivery cancelled')
    task = ctrl.task(row['task_id'])
    plan = json.loads(row['plan_json'])
    if sha256_json(plan) != row['plan_hash']:
        raise BuildctlError('delivery plan hash changed')
    if task['state'] != 'ACCEPTED' or task['candidate_commit'] != row['candidate_commit'] or task['contract_version'] != plan['contract_version']:
        raise BuildctlError('candidate cancelled or changed after enqueue')
    en = _enrollment(ctrl, plan['enrollment_id'])
    if _enrollment_hash(en) != plan['enrollment_hash']:
        raise BuildctlError('destination enrollment changed after enqueue')
    contract, frozen, _ = ctrl.contract(task)
    if frozen['contract_hash'] != row['contract_hash']:
        raise BuildctlError('frozen contract changed after enqueue')
    return task, contract, frozen


def _complete(ctrl, row, op):
    with ctrl.store.tx() as con:
        con.execute("UPDATE delivery_operations SET state='APPLIED',updated_at=? WHERE operation_id=?", (utc_now(), op['operation_id']))
        con.execute('INSERT OR IGNORE INTO delivery_receipts VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                    (new_id('rcpt'), op['operation_id'], row['delivery_id'], row['task_id'], op['target_ref'],
                     op['expected_old_sha'], op['integration_sha'], row['candidate_commit'], op['evidence_hash'], 0, utc_now()))
        con.execute("UPDATE delivery_records SET state='INTEGRATED',detail=?,updated_at=? WHERE delivery_id=?",
                    (op['integration_sha'], utc_now(), row['delivery_id']))
        add_event(con, row['task_id'], 'delivery_integrated', {'delivery_id': row['delivery_id'],
                  'candidate_commit': row['candidate_commit'], 'integration_commit': op['integration_sha']},
                  key='delivery_integrated:' + row['delivery_id'])
    ctrl.write_report(row['task_id'])


def _prepare(ctrl, row, work, task, contract, frozen):
    from .verification import VerifyContext, environment_fingerprint, run_spec, run_setup
    repo = Path(row['repo_path'])
    target = git_text(['rev-parse', '--verify', row['destination_ref']], repo)
    # Old incomplete preparation is disposable: no intention to mutate the destination exists yet.
    wt = work / 'integration'
    integration.cleanup_integration_worktree(repo, wt)
    wt = integration.create_integration_worktree(repo, target, work)
    merged = integration.merge_candidate(wt, row['candidate_commit'], row['task_id'])
    if not merged['success']:
        raise BuildctlError('combined merge failed: ' + merged['detail'])
    sha = merged['integration_commit']
    maybe_crash('delivery_after_prepare')
    policy = ctrl.policy(task)
    plan = json.loads(row['plan_json'])
    required_ids = {vid for req in contract['requirements'] if req['criticality'] == 'required' for vid in req['verification_ids']}
    specs = {s['id']: s for s in contract['verification_specs'] if s['id'] in required_ids and s['kind'] != 'review_evidence'}
    for spec in plan['checks']:
        if spec['id'] in specs and spec != specs[spec['id']]:
            raise BuildctlError('enrolled check conflicts with a frozen contract check')
        specs[spec['id']] = spec
    if not specs:
        raise BuildctlError('no executable combined checks')
    run_dir = work / ('checks-' + str(row['attempts']))
    run_dir.mkdir(parents=True, exist_ok=True)
    for profile_name in sorted({s['environment_profile'] for s in specs.values()}):
        profile = policy.profile(profile_name)
        if not profile or not profile['available']:
            raise BuildctlError('integration environment unavailable: ' + profile_name)
        setup = run_setup(profile_name, profile, wt, run_dir)
        if setup.get('ran') and not setup.get('ok'):
            raise BuildctlError('integration environment setup failed: ' + str(setup))
    env_hash, env_detail = environment_fingerprint(policy, contract, wt)
    binding = {'candidate_commit': sha, 'contract_hash': row['contract_hash'], 'suite_hash': frozen['suite_hash'],
               'environment_hash': env_hash, 'policy_hash': task['policy_hash']}
    ctx = VerifyContext(wt, Path(frozen['dir_path']) / 'oracle', run_dir, binding, policy, lambda *_: None)
    results = {}
    with ctrl.store.tx() as con:
        con.execute("UPDATE delivery_records SET state='VERIFYING',updated_at=? WHERE delivery_id=?", (utc_now(), row['delivery_id']))
    for sid, spec in specs.items():
        results[sid] = run_spec(spec, ctx)
        result = results[sid]
        with ctrl.store.tx() as con:
            con.execute('INSERT OR REPLACE INTO delivery_checks VALUES (?,?,?,?,?,?,?,?)',
                        (row['delivery_id'], sid, json.dumps(spec['argv']), str(wt), spec['timeout_seconds'],
                         result['status'], json.dumps(result, sort_keys=True), sha256_json(result)))
    if any(r['status'] != 'passed' for r in results.values()):
        raise BuildctlError('required combined check failed: ' + ', '.join(k for k, r in results.items() if r['status'] != 'passed'))
    if git_text(['rev-parse', 'HEAD'], wt) != sha or git(['status', '--porcelain', '--untracked-files=no'], wt).strip():
        raise BuildctlError('check changed the integration artifact')
    if environment_fingerprint(policy, contract, wt)[0] != env_hash:
        raise BuildctlError('integration environment changed during checks')
    _validate(ctrl, row)
    artifacts = {}
    for result in results.values():
        for key in ('report_artifact', 'stdout_artifact', 'stderr_artifact'):
            if result.get(key):
                path = Path(result[key])
                if not path.is_file():
                    raise BuildctlError('missing integration artifact: ' + str(path))
                artifacts[str(path)] = sha256_file(path)
    evidence = {'candidate': row['candidate_commit'], 'target': target, 'integration': sha,
                'contract': row['contract_hash'], 'destination': row['destination_identity'],
                'environment': env_hash, 'environment_detail': env_detail, 'checks': results,
                'artifacts': artifacts, 'plan_hash': row['plan_hash']}
    atomic_write_text(work / 'evidence.json', json.dumps(evidence, sort_keys=True))
    now = utc_now()
    with ctrl.store.tx() as con:
        con.execute('INSERT INTO delivery_operations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                    (new_id('op'), row['delivery_id'], row['task_id'], row['destination_ref'], target, sha,
                     row['candidate_commit'], row['contract_hash'], env_hash, sha256_json(evidence), 'APPLYING', None, now, now))
        con.execute("UPDATE delivery_records SET state='APPLYING',updated_at=? WHERE delivery_id=?", (now, row['delivery_id']))
    return ctrl.store.one('SELECT * FROM delivery_operations WHERE delivery_id=?', (row['delivery_id'],))


def _advance(ctrl, row):
    repo = Path(row['repo_path'])
    work = ctrl.config.state_root / 'delivery' / row['task_id'] / row['delivery_id']
    op = ctrl.store.one('SELECT * FROM delivery_operations WHERE delivery_id=?', (row['delivery_id'],))
    # Reconcile an effect even after cancellation or authorization expiry: report what happened, don't repeat it.
    if op:
        rec = integration.reconcile_destination(repo, op['target_ref'], op['expected_old_sha'], op['integration_sha'])
        if rec['status'] == 'success':
            _complete(ctrl, row, op)
            return
        if rec['status'] != 'unchanged':
            raise BuildctlError('destination moved; pending integration must be reviewed/requeued')
    task, contract, frozen = _validate(ctrl, row)
    if not op:
        if row['attempts'] >= MAX_ATTEMPTS:
            raise BuildctlError('integration preparation retry limit reached')
        with ctrl.store.tx() as con:
            con.execute("UPDATE delivery_records SET state='PREPARING',attempts=attempts+1,updated_at=? WHERE delivery_id=?",
                        (utc_now(), row['delivery_id']))
        row['attempts'] += 1
        op = _prepare(ctrl, row, work, task, contract, frozen)
    evidence = json.loads((work / 'evidence.json').read_text())
    if sha256_json(evidence) != op['evidence_hash']:
        raise BuildctlError('integration evidence changed')
    for path, digest in evidence['artifacts'].items():
        if not Path(path).is_file() or sha256_file(Path(path)) != digest:
            raise BuildctlError('integration evidence artifact changed: ' + path)
    if git_text(['rev-parse', 'HEAD'], work / 'integration') != op['integration_sha'] or git(['status', '--porcelain', '--untracked-files=no'], work / 'integration').strip():
        raise BuildctlError('prepared integration artifact changed')
    from .verification import environment_fingerprint
    if environment_fingerprint(ctrl.policy(task), contract, work / 'integration')[0] != op['environment_identity']:
        raise BuildctlError('integration environment changed before apply')
    # Prevent controller cancellation/revocation between validation and the Git mutation.
    with ctrl.store.tx() as con:
        _validate(ctrl, row)
        if integration.ref_checked_out_anywhere(repo, row['destination_ref']):
            raise BuildctlError('destination is checked out; use a dedicated integration branch to preserve working edits')
        result = integration.apply_ref_update(repo, row['destination_ref'], op['expected_old_sha'], op['integration_sha'])
        if not result['success']:
            raise BuildctlError('destination CAS rejected: ' + result['reason'])
        maybe_crash('delivery_after_ref_update')
    _complete(ctrl, row, op)
    integration.cleanup_integration_worktree(repo, work / 'integration')


def tick(ctrl, task_id=None):
    """Advance one unlocked queue item; recover a dead worker without LLM polling."""
    if _paused(ctrl):
        return None
    where = "state IN ('QUEUED','PREPARING','VERIFYING','APPLYING')"
    params = []
    if task_id is not None:
        where += ' AND task_id=?'
        params.append(task_id)
    rows = ctrl.store.query('SELECT * FROM delivery_records WHERE ' + where + ' ORDER BY created_at, rowid LIMIT 64', params)
    for original in rows:
        try:
            with _lock(Path(original['repo_path'])) as held:
                if not held:
                    continue
                row = ctrl.store.one('SELECT * FROM delivery_records WHERE delivery_id=?', (original['delivery_id'],))
                if row['state'] not in ACTIVE:
                    continue
                try:
                    _advance(ctrl, row)
                except Exception as exc:
                    op = ctrl.store.one('SELECT * FROM delivery_operations WHERE delivery_id=?', (row['delivery_id'],))
                    applied = op and integration.reconcile_destination(Path(row['repo_path']), op['target_ref'],
                                op['expected_old_sha'], op['integration_sha'])['status'] == 'success'
                    if applied:
                        # The Git effect happened. Keep it recoverable if receipt/report persistence failed.
                        with ctrl.store.tx() as con:
                            con.execute("UPDATE delivery_records SET detail=?,updated_at=? WHERE delivery_id=?",
                                        ('effect applied; reconciling receipt: ' + str(exc)[:1500], utc_now(), row['delivery_id']))
                    else:
                        _fail(ctrl, row, exc, 'revoked' if any(word in str(exc) for word in ('revoked', 'cancelled', 'expired')) else 'integration_failed')
                return status(ctrl, row['task_id'])
        except OSError as exc:
            _fail(ctrl, original, exc, 'repository_unavailable')
            return status(ctrl, original['task_id'])
    return None


def cancel(ctrl, delivery_id, reason='cancelled'):
    row = ctrl.store.one('SELECT * FROM delivery_records WHERE delivery_id=?', (delivery_id,))
    if not row:
        raise BuildctlError('unknown delivery')
    with _lock(Path(row['repo_path'])) as held:
        if not held:
            raise BuildctlError('delivery is executing; retry cancellation when its repository lock is free')
        op = ctrl.store.one('SELECT * FROM delivery_operations WHERE delivery_id=?', (delivery_id,))
        if op and integration.reconcile_destination(Path(row['repo_path']), op['target_ref'], op['expected_old_sha'], op['integration_sha'])['status'] == 'success':
            _complete(ctrl, row, op)
            return status(ctrl, row['task_id'])
        with ctrl.store.tx() as con:
            con.execute("UPDATE delivery_records SET state='CANCELLED',detail=?,updated_at=? WHERE delivery_id=? AND state NOT IN ('INTEGRATED','FAILED')",
                        (reason[:1000], utc_now(), delivery_id))
        return status(ctrl, row['task_id'])
