"""Durable, revision-aware external effects for explicitly enrolled adapters."""
from __future__ import annotations
import contextlib, fcntl, hashlib, json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable
from .effects_schema import EFFECTS_DDL
from .util import BuildctlError, atomic_write_json, canonical_json, read_json, utc_now

class EffectError(BuildctlError): pass
def _conn(db): return db.conn() if hasattr(db, "conn") else db
def ensure_schema(db):
    c = _conn(db)
    for s in EFFECTS_DDL.split(';'):
        if s.strip(): c.execute(s)
    c.commit()
def _hash(v): return "sha256:" + hashlib.sha256(canonical_json(v).encode()).hexdigest()

@dataclass(frozen=True)
class EffectResult:
    key: str; state: str; attempts: int
    receipt: dict[str, Any] | None = None; readback: dict[str, Any] | None = None

class LocalFileAdapter:
    name = 'local-file'
    def __init__(self, path): self.path = Path(path).resolve()
    @contextlib.contextmanager
    def effect_lock(self, key):
        lock = self.path.with_name(self.path.name + '.lock'); lock.parent.mkdir(parents=True, exist_ok=True)
        with open(lock, 'a+') as h:
            fcntl.flock(h.fileno(), fcntl.LOCK_EX)
            try: yield
            finally: fcntl.flock(h.fileno(), fcntl.LOCK_UN)
    def read(self):
        if not self.path.exists(): return {'revision': '0', 'state': None}
        v = read_json(self.path); return {'revision': str(v.get('revision', '0')), 'state': v.get('state')}
    def mutate(self, state, expected_revision=None, fencing=None):
        if fencing is not None:
            if hasattr(fencing, 'assert_fresh'): fencing.assert_fresh()
            elif callable(fencing): fencing()
        cur = self.read()
        if expected_revision is not None and str(cur['revision']) != str(expected_revision):
            raise EffectError(f"stale expected revision: expected {expected_revision}, observed {cur['revision']}")
        rev = str(int(cur['revision']) + 1); atomic_write_json(self.path, {'revision': rev, 'state': state})
        return {'revision': rev, 'state': state}
    def verify(self, requested, observed): return observed.get('state') == requested

@contextlib.contextmanager
def _tx(db):
    if hasattr(db, 'tx'):
        with db.tx() as c: yield c
    else:
        c = _conn(db); c.execute('BEGIN IMMEDIATE')
        try: yield c
        except BaseException: c.rollback(); raise
        else: c.commit()

def _verify(adapter, requested, observed, reconcile):
    if reconcile: return bool(reconcile(observed))
    verify = getattr(adapter, 'verify', None)
    if not callable(verify): raise EffectError('adapter must provide independent verify/readback')
    return bool(verify(requested, observed))
def _journey(fn, requested, observed):
    if fn is None: return True, None
    result = fn(requested, observed)
    if isinstance(result, bool): return result, {'ok': result}
    if not isinstance(result, dict): return False, {'ok': False, 'result': str(result)}
    return bool(result.get('ok')), result

def run(db, task_id: str, adapter: Any, idempotency_key: str, requested_state: Any,
        expected_revision: str | None = None, max_attempts: int = 3,
        reconcile: Callable[[Any], bool] | None = None, fencing: Any = None,
        before_receipt: Callable[[], None] | None = None,
        binding: dict[str, Any] | None = None,
        journey: Callable[[Any, Any], Any] | None = None) -> EffectResult:
    c = _conn(db); binding = dict(binding or {})
    if hasattr(db, 'one') and db.one("SELECT 1 FROM controller_flags WHERE name IN ('drain','reliable_paused')"):
        raise EffectError('external effects are paused')
    if not hasattr(adapter, 'effect_lock'): raise EffectError('adapter must provide an interprocess effect_lock')
    target = str(getattr(adapter, 'path', getattr(adapter, 'target', '')))
    if not target: raise EffectError('adapter target is required')
    bound = {'task_id': task_id, 'target': target, **binding}
    if bound['task_id'] != task_id or bound['target'] != target: raise EffectError('effect binding cannot override task or target')
    if not isinstance(max_attempts, int) or not 1 <= max_attempts <= 100:
        raise EffectError('max_attempts must be between 1 and 100')
    # The retry budget is part of the immutable operation identity.  A replay
    # cannot silently turn a terminal operation into an unlimited one.
    params = _hash({'requested_state': requested_state, 'binding': bound,
                    'expected_revision': expected_revision, 'max_attempts': max_attempts})
    with adapter.effect_lock(idempotency_key):
        with _tx(db) as tx:
            row = tx.execute('SELECT * FROM external_effects WHERE idempotency_key=?', (idempotency_key,)).fetchone()
            if row and row['parameter_hash'] != params: raise EffectError('duplicate idempotency key with parameter mismatch')
            if not row:
                tx.execute('INSERT INTO external_effects VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', (idempotency_key, task_id, adapter.name, params, json.dumps(bound, sort_keys=True), expected_revision, 'pending', 0, None, None, None, utc_now(), utc_now()))
                row = tx.execute('SELECT * FROM external_effects WHERE idempotency_key=?', (idempotency_key,)).fetchone()
            attempts = int(row['attempts']); prior = json.loads(row['effect_receipt_json']) if row['effect_receipt_json'] else None
        try:
            observed = adapter.read()
            matched = _verify(adapter, requested_state, observed, reconcile)
        except BaseException as exc:
            # A cached observed receipt is not proof that the remote is still
            # in the requested state.  Make the uncertainty durable before
            # surfacing the read failure so operators must reconcile it.
            with _tx(db) as tx:
                tx.execute("UPDATE external_effects SET status='reconciliation_required',last_error=?,updated_at=? WHERE idempotency_key=?",
                           (str(exc), utc_now(), idempotency_key))
            raise
        if matched:
            if row['status'] == 'no_op': return EffectResult(idempotency_key, 'no_op', attempts, prior, observed)
            if attempts:
                ok, jr = _journey(journey, requested_state, observed)
                if bound.get('scope') == 'deployment' and journey is None:
                    ok = False
                readback = {**observed, 'journey': jr}; state = 'observed' if ok else 'effect_applied_unverified'
                with _tx(db) as tx: tx.execute('UPDATE external_effects SET status=?,readback_json=?,updated_at=? WHERE idempotency_key=?', (state, json.dumps(readback), utc_now(), idempotency_key))
                return EffectResult(idempotency_key, state, attempts, prior, readback)
            with _tx(db) as tx: tx.execute("UPDATE external_effects SET status='no_op',readback_json=?,updated_at=? WHERE idempotency_key=?", (json.dumps(observed), utc_now(), idempotency_key))
            return EffectResult(idempotency_key, 'no_op', attempts, prior, observed)
        if row['status'] == 'failed':
            with _tx(db) as tx:
                tx.execute("UPDATE external_effects SET status='reconciliation_required',updated_at=? WHERE idempotency_key=?", (utc_now(), idempotency_key))
            raise EffectError('effect failed; reconciliation required before retry')
        if attempts >= max_attempts:
            with _tx(db) as tx:
                tx.execute("UPDATE external_effects SET status='reconciliation_required',updated_at=? WHERE idempotency_key=?", (utc_now(), idempotency_key))
            raise EffectError(f'effect attempts exhausted ({attempts}/{max_attempts})')
        attempts += 1
        # Commit the durable intention before the remote mutation: a process kill leaves running work to reconcile.
        with _tx(db) as tx: tx.execute("UPDATE external_effects SET attempts=?,status='running',updated_at=? WHERE idempotency_key=?", (attempts, utc_now(), idempotency_key))
        try:
            receipt = adapter.mutate(requested_state, expected_revision=expected_revision, fencing=fencing)
            if before_receipt: before_receipt()
            observed = adapter.read(); matched = _verify(adapter, requested_state, observed, reconcile)
        except EffectError as exc:
            # A revision/fencing rejection is terminal for this intent; retrying it can only
            # repeat a stale mutation attempt against a changed remote.
            with _tx(db) as tx:
                tx.execute("UPDATE external_effects SET status='failed',last_error=?,updated_at=? WHERE idempotency_key=?", (str(exc), utc_now(), idempotency_key))
            raise
        except BaseException:
            raise
        ok, jr = _journey(journey, requested_state, observed) if matched else (False, None)
        if bound.get('scope') == 'deployment' and journey is None:
            ok = False
        readback = {**observed, 'journey': jr}; state = 'observed' if matched and ok else 'effect_applied_unverified'
        with _tx(db) as tx: tx.execute('UPDATE external_effects SET status=?,effect_receipt_json=?,readback_json=?,updated_at=? WHERE idempotency_key=?', (state, json.dumps(receipt), json.dumps(readback), utc_now(), idempotency_key))
        return EffectResult(idempotency_key, state, attempts, receipt, readback)
