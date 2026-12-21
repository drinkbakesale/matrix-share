#!/usr/bin/env python3
"""Stage, activate or roll back an immutable local controller release.

Rollback changes code and service launch paths, never restores an old task database.
The receipt directory contains the original launch files and a consistent DB backup.
"""
from __future__ import annotations

import argparse
import fcntl
import functools
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib


def run(argv, **kw):
    return subprocess.run([str(x) for x in argv], check=True, capture_output=True, text=True, **kw).stdout.strip()


def atomic(path, data, mode=0o600):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(name, mode)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def save(receipt, body):
    atomic(receipt / 'receipt.json', (json.dumps(body, indent=2) + '\n').encode())


def backup(source, target):
    source = Path(source)
    if not source.is_file():
        raise RuntimeError(f'database does not exist: {source}')
    Path(target).parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True) as src:
        with sqlite3.connect(target) as dst:
            src.backup(dst)
            if dst.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise RuntimeError('database backup failed integrity check')


def code(python, program, *args):
    return run([python, '-c', program, *args])


def identity(python):
    return json.loads(code(python, 'import json; from buildctl.release import identity; print(json.dumps(identity()))'))


def stage(repo, receipt, cli, config, launch_dir, releases):
    receipt = receipt.resolve()
    if receipt.exists():
        raise RuntimeError('receipt directory already exists; choose a new directory')
    old_python = Path(cli.read_text().splitlines()[0].removeprefix('#!'))
    if not old_python.is_absolute() or not old_python.is_file():
        raise RuntimeError('existing buildctl must have an absolute Python shebang')
    if old_python.name != 'python' or not (old_python.parent.parent / 'lib').is_dir():
        raise RuntimeError('existing buildctl must use a virtualenv Python with installed dependencies')
    # Only a committed, reproducible source tree may become a release.
    dirty = run(['git', 'status', '--porcelain', '--untracked-files=normal'], cwd=repo)
    if dirty:
        raise RuntimeError('release source must be clean and committed')
    commit = run(['git', 'rev-parse', 'HEAD'], cwd=repo)
    release = releases / ('reliable-' + commit[:12])
    if release.exists():
        raise RuntimeError('release directory already exists')
    receipt.mkdir(parents=True)
    release.mkdir(parents=True)
    archive_path = receipt / 'source.tar'
    subprocess.run(['git', 'archive', '-o', str(archive_path), commit], cwd=repo, check=True)
    with tarfile.open(archive_path) as archive:
        archive.extractall(release / 'src-tree', filter='data')
    # Copy the installed dependencies offline, replace only the controller package.
    shutil.copytree(old_python.parent.parent, release / 'venv', symlinks=True)
    sites = list((release / 'venv/lib').glob('python*/site-packages'))
    if len(sites) != 1:
        raise RuntimeError('expected one Python site-packages directory')
    site = sites[0]
    shutil.rmtree(site / 'buildctl', ignore_errors=True)
    shutil.copytree(release / 'src-tree/src/buildctl', site / 'buildctl', ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    new_python = release / 'venv/bin/python'
    new = identity(new_python)
    old = identity(old_python)
    cfg = tomllib.loads(config.read_text())
    state = Path(os.path.expandvars(cfg.get('state_root', '~/.local/state/agent-build-controller'))).expanduser()
    if not state.is_absolute():
        state = config.parent / state
    db = state / 'controller.sqlite'
    backup(db, receipt / 'staging.sqlite')
    # Verify new migration and old reader compatibility without touching live state.
    code(new_python, 'import sys; from buildctl.store import Store; s=Store(sys.argv[1]); print(s.one("PRAGMA integrity_check")); s.close()', receipt / 'staging.sqlite')
    code(old_python, 'import sys; from buildctl.store import Store; s=Store(sys.argv[1],read_only=True); print(s.one("SELECT count(*) AS n FROM tasks")); s.close()', receipt / 'staging.sqlite')
    files = []
    for path in [cli, *sorted(launch_dir.glob('com.local.agent-build-controller.*.plist'))]:
        data = path.read_bytes()
        if path != cli and str(old_python).encode() not in data:
            continue  # independent shadow services keep their existing runtime
        name = str(len(files)) + '-' + path.name
        atomic(receipt / name, data, path.stat().st_mode & 0o777)
        files.append({'path': str(path), 'backup': name, 'mode': path.stat().st_mode & 0o777,
                      'sha256': hashlib.sha256(data).hexdigest(), 'service': path.suffix == '.plist'})
    # Extend the installed skills without replacing their existing local instructions.
    for name in ('build-router', 'build-operator'):
        skill = Path.home() / '.codex/skills' / name / 'SKILL.md'
        guidance = release / 'src-tree/release/reliable-guidance' / (name + '.md')
        if skill.is_file() and guidance.is_file():
            data = skill.read_bytes()
            backup_name = str(len(files)) + '-' + name + '-SKILL.md'
            forward_name = backup_name + '.next'
            atomic(receipt / backup_name, data, skill.stat().st_mode & 0o777)
            atomic(receipt / forward_name, data + guidance.read_bytes(), skill.stat().st_mode & 0o777)
            files.append({'path': str(skill), 'backup': backup_name, 'forward': forward_name,
                          'mode': skill.stat().st_mode & 0o777, 'sha256': hashlib.sha256(data).hexdigest(),
                          'service': False})
    body = {'status': 'staged', 'commit': commit, 'release': str(release), 'config': str(config),
            'config_sha256': hashlib.sha256(config.read_bytes()).hexdigest(), 'db': str(db),
            'old_python': str(old_python), 'new_python': str(new_python), 'old_identity': old,
            'new_identity': new, 'files': files, 'created_at': time.time()}
    save(receipt, body)
    shutil.copy2(Path(__file__), receipt / 'release.py')
    return body


def ctl(body, python, *args):
    return run([python, '-m', 'buildctl', '--config', body['config'], *args], timeout=65)


def services(body, action):
    domain = 'gui/' + str(os.getuid())
    for entry in body['files']:
        if not entry['service']:
            continue
        path = Path(entry['path'])
        label = plistlib.loads(path.read_bytes())['Label']
        if action == 'stop':
            result = subprocess.run(['launchctl', 'bootout', domain + '/' + label], capture_output=True, text=True)
            if result.returncode and 'Could not find service' not in result.stderr and 'No such process' not in result.stderr:
                raise RuntimeError(f'cannot stop {label}: {result.stderr.strip()}')
        else:
            run(['launchctl', 'bootstrap', domain, path])


def pause_new_work(body):
    with sqlite3.connect(body['db']) as c:
        c.execute("INSERT OR REPLACE INTO controller_flags(name,value,set_at) VALUES('reliable_paused','rollback',datetime('now'))")


def serialized_switch(fn):
    @functools.wraps(fn)
    def guarded(receipt, *args, **kwargs):
        body = json.loads((receipt / 'receipt.json').read_text())
        lock = Path(body['db']).parent / 'reliable-release.lock'
        with lock.open('a') as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise RuntimeError('another controller release switch is in progress') from exc
            try:
                return fn(receipt, *args, **kwargs)
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)
    return guarded


def check_installed(body, allowed):
    with sqlite3.connect(Path(body['db']).resolve().as_uri() + '?mode=ro', uri=True) as conn:
        row = conn.execute('SELECT release_id FROM controller_releases WHERE current=1').fetchone()
    if row and row[0] not in allowed:
        raise RuntimeError('another release was installed; refusing to overwrite its state')


def switch(receipt, body, forward, manage_services=True):
    current = body['old_python'] if forward else body['new_python']
    target = body['new_python'] if forward else body['old_python']
    ctl(body, current, 'drain', '--note', 'reliable architecture release switch', '--wait', '55')
    services_stopped = False
    if manage_services:
        services(body, 'stop')
        services_stopped = True
    if forward:
        backup(Path(body['db']), receipt / 'pre-activation.sqlite')
    else:
        pause_new_work(body)
    current_files = {entry['path']: Path(entry['path']).read_bytes() for entry in body['files']}
    try:
        for entry in body['files']:
            original = (receipt / entry['backup']).read_bytes()
            data = ((receipt / entry['forward']).read_bytes() if entry.get('forward') else
                    original.replace(body['old_python'].encode(), body['new_python'].encode())) if forward else original
            atomic(entry['path'], data, entry['mode'])
        # install_release requires no live workers and migrates additively on first open.
        ctl(body, target, 'release-install', '--note', 'reliable architecture ' + ('activate' if forward else 'rollback'))
    except Exception:
        # Activation is a switch, so a failure before service restart must leave the old executable/config path usable.
        # Restore only launch files; the database and pending rows remain untouched.
        for entry in body['files']:
            atomic(entry['path'], current_files[entry['path']], entry['mode'])
        # A failed install must leave the old launch paths usable and the services running.  Preserve the
        # original failure if a recovery bootstrap also fails; the receipt remains resumable for rollback.
        if services_stopped:
            try:
                services(body, 'start')
            except Exception:
                pass
        raise
    if forward:
        with sqlite3.connect(body['db']) as c:
            c.execute("DELETE FROM controller_flags WHERE name='reliable_paused'")
    if manage_services:
        services(body, 'start')
    body['status'] = 'active' if forward else 'rolled_back'
    body['switched_at'] = time.time()
    save(receipt, body)
    return body


@serialized_switch
def activate(receipt, manage_services=True):
    body = json.loads((receipt / 'receipt.json').read_text())
    if body['status'] != 'staged':
        raise RuntimeError('only a staged receipt can be activated')
    if hashlib.sha256(Path(body['config']).read_bytes()).hexdigest() != body['config_sha256']:
        raise RuntimeError('configuration changed after staging; restage')
    if identity(body['new_python']) != body['new_identity'] or identity(body['old_python']) != body['old_identity']:
        raise RuntimeError('release source identity changed after staging')
    for entry in body['files']:
        if hashlib.sha256(Path(entry['path']).read_bytes()).hexdigest() != entry['sha256']:
            raise RuntimeError('launch file changed after staging: ' + entry['path'])
    check_installed(body, {body['old_identity']['release_id']})
    body['status'] = 'activating'
    save(receipt, body)
    try:
        return switch(receipt, body, True, manage_services)
    except Exception as exc:
        body['error'] = str(exc)
        save(receipt, body)
        # Leave a resumable receipt, preserving DB and pending work. rollback handles partial switches.
        raise RuntimeError(f'activation stopped: {exc}; rollback with {receipt}/release.py rollback --receipt {receipt}') from exc


@serialized_switch
def rollback(receipt, manage_services=True):
    body = json.loads((receipt / 'receipt.json').read_text())
    if body['status'] == 'rolled_back':
        return body
    if body['status'] not in {'active', 'activating'}:
        raise RuntimeError('receipt has never been activated')
    if identity(body['old_python']) != body['old_identity']:
        raise RuntimeError('previous release changed; refusing an unverified rollback')
    check_installed(body, {body['old_identity']['release_id'], body['new_identity']['release_id']})
    return switch(receipt, body, False, manage_services)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('action', choices=['stage', 'activate', 'rollback'])
    p.add_argument('--receipt', required=True, type=Path)
    p.add_argument('--repo', type=Path, default=Path(__file__).resolve().parents[1])
    p.add_argument('--cli', type=Path, default=Path.home()/'.local/bin/buildctl')
    p.add_argument('--config', type=Path, default=Path.home()/'.config/agent-build-controller/config.toml')
    p.add_argument('--launch-dir', type=Path, default=Path.home()/'Library/LaunchAgents')
    p.add_argument('--releases', type=Path, default=Path.home()/'.local/share/agent-build-controller/releases')
    args = p.parse_args()
    if args.action == 'stage':
        body = stage(args.repo, args.receipt, args.cli, args.config, args.launch_dir, args.releases)
    elif args.action == 'activate':
        body = activate(args.receipt)
    else:
        body = rollback(args.receipt)
    print(json.dumps({k: body[k] for k in ('status','commit','release','old_python','new_python')}, indent=2))


if __name__ == '__main__':
    main()
