"""Durable, atomic task coordination for declared shared resources."""
from __future__ import annotations

import json
import sqlite3
import time
import uuid
import posixpath
from pathlib import Path
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Iterable

from .coordination_schema import COORDINATION_DDL
from .util import BuildctlError, utc_now


class CoordinationError(BuildctlError):
    pass


@dataclass(frozen=True)
class Claim:
    resource: str
    mode: str = "read"


@dataclass(frozen=True)
class Lease:
    task_id: str
    lease_id: str
    generation: int
    expires_ts: float
    claims: tuple[Claim, ...]


def canonical_claims(claims: Iterable[Claim | dict[str, Any] | tuple[str, str]]) -> tuple[Claim, ...]:
    merged: dict[str, str] = {}
    for raw in claims:
        if isinstance(raw, Claim):
            resource, mode = raw.resource, raw.mode
        elif isinstance(raw, dict):
            resource, mode = str(raw.get("resource", "")), str(raw.get("mode", "read"))
        else:
            resource, mode = str(raw[0]), str(raw[1])
        resource = resource.strip()
        if resource.startswith("file:"):
            resource = "file:" + str(Path(resource[5:]).expanduser().resolve())
        elif resource.startswith(("/", "~/")):
            resource = "file:" + str(Path(resource).expanduser().resolve())
        else:
            resource = posixpath.normpath(resource)
        if not resource or resource == "." or mode not in {"read", "write"}:
            raise CoordinationError("claims require a non-empty resource and mode read or write")
        merged[resource] = "write" if mode == "write" or merged.get(resource) == "write" else "read"
    return tuple(Claim(k, merged[k]) for k in sorted(merged))


def _conn(db: Any) -> sqlite3.Connection:
    return db.conn() if hasattr(db, "conn") else db

def _get(row: Any, key: str, index: int = 0) -> Any:
    return row[key] if isinstance(row, dict) or hasattr(row, "keys") else row[index]


@contextmanager
def _tx(db: Any):
    if hasattr(db, "tx"):
        with db.tx() as conn:
            yield conn
    else:
        conn = _conn(db)
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
        except BaseException:
            conn.rollback()
            raise
        conn.commit()


def ensure_schema(db: Any) -> None:
    conn = _conn(db)
    for statement in COORDINATION_DDL.split(";"):
        if statement.strip():
            conn.execute(statement)
    conn.commit()


def validate_dependencies(task_id: str, dependencies: Iterable[str], all_tasks: Iterable[str] | None = None) -> tuple[str, ...]:
    deps = tuple(sorted(set(dependencies)))
    if task_id in deps:
        raise CoordinationError(f"dependency cycle: {task_id} depends on itself")
    if all_tasks is not None:
        missing = sorted(set(deps) - set(all_tasks))
        if missing:
            raise CoordinationError(f"missing dependencies: {missing}")
    return deps


def _check_graph(conn: sqlite3.Connection, task_id: str, deps: tuple[str, ...]) -> None:
    graph: dict[str, set[str]] = {}
    for row in conn.execute("SELECT task_id, depends_on FROM coordination_dependencies"):
        graph.setdefault(_get(row, "task_id"), set()).add(_get(row, "depends_on", 1))
    graph[task_id] = set(deps)
    seen: set[str] = set()
    active: set[str] = set()
    def visit(node: str) -> None:
        if node in active:
            raise CoordinationError(f"dependency cycle involving {node}")
        if node in seen:
            return
        active.add(node)
        for child in graph.get(node, ()):
            visit(child)
        active.remove(node); seen.add(node)
    for node in graph:
        visit(node)


def register(db: Any, task_id: str, claims: Iterable[Any] = (), dependencies: Iterable[str] = ()) -> dict[str, Any]:
    canonical = canonical_claims(claims)
    with _tx(db) as conn:
        active = conn.execute("SELECT 1 FROM coordination_leases WHERE task_id=? AND expires_ts>?", (task_id, time.time())).fetchone()
        known = {_get(r, "task_id") for r in conn.execute("SELECT task_id FROM tasks")} if _table(conn, "tasks") else set()
        if _table(conn, "tasks") and task_id not in known:
            raise CoordinationError(f"unknown task: {task_id}")
        deps = validate_dependencies(task_id, dependencies, known if _table(conn, "tasks") else None)
        _check_graph(conn, task_id, deps)
        existing_claims = tuple(Claim(_get(r, "resource"), _get(r, "mode", 1)) for r in conn.execute("SELECT resource,mode FROM coordination_claims WHERE task_id=? ORDER BY resource", (task_id,)))
        existing_deps = tuple(sorted(_get(r, "depends_on") for r in conn.execute("SELECT depends_on FROM coordination_dependencies WHERE task_id=?", (task_id,))))
        if active and (existing_claims != canonical or existing_deps != deps):
            raise CoordinationError("cannot change claims while a lease is active")
        if active:
            return {"task_id": task_id, "claims": [c.__dict__ for c in canonical], "dependencies": list(deps)}
        conn.execute("DELETE FROM coordination_claims WHERE task_id=?", (task_id,))
        conn.execute("DELETE FROM coordination_dependencies WHERE task_id=?", (task_id,))
        for c in canonical:
            conn.execute("INSERT INTO coordination_claims VALUES (?,?,?,?)", (task_id, c.resource, c.mode, utc_now()))
        for dep in deps:
            conn.execute("INSERT INTO coordination_dependencies VALUES (?,?,?)", (task_id, dep, utc_now()))
    return {"task_id": task_id, "claims": [c.__dict__ for c in canonical], "dependencies": list(deps)}

def sync_contract(db: Any, task_id: str, contract: dict[str, Any]) -> dict[str, Any]:
    """Register optional contract coordination fields without imposing a contract shape."""
    claims = contract.get("resource_claims", contract.get("claims", ()))
    deps = contract.get("depends_on", contract.get("dependencies", ()))
    return register(db, task_id, claims, deps)


def _table(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


class _Reader:
    """Read facade for outcome checks inside an existing SQLite transaction."""
    def __init__(self, conn): self._connection = conn
    def one(self, sql, params=()):
        row = self._connection.execute(sql, params).fetchone()
        return dict(row) if row is not None else None
    def query(self, sql, params=()): return [dict(row) for row in self._connection.execute(sql, params).fetchall()]
    def task(self, task_id):
        row = self.one("SELECT * FROM tasks WHERE task_id=?", (task_id,))
        if row is not None:
            row = dict(row)
            row["ctx"] = json.loads(row.get("ctx_json") or "{}")
        return row


def worker_ready(db: Any, task_id: str) -> bool:
    conn = _conn(db)
    deps = conn.execute("SELECT depends_on FROM coordination_dependencies WHERE task_id=?", (task_id,)).fetchall()
    if not deps:
        return True
    if not _table(conn, "tasks"):
        return False
    from .outcomes import status
    reader = db if hasattr(db, "one") else _Reader(conn)
    for dep in deps:
        dep_id = _get(dep, "depends_on")
        task = reader.task(dep_id)
        if not task or task["state"] != "ACCEPTED" or not task.get("candidate_commit"):
            return False
        if status(reader, dep_id).get("quality") != "verified":
            return False
    return True


def acquire(db: Any, task_id: str, ttl: float = 60.0, now: float | None = None) -> Lease:
    now = time.time() if now is None else now
    if not 0 < ttl <= 86400:
        raise CoordinationError("lease ttl must be positive and at most one day")
    lease_id = uuid.uuid4().hex
    with _tx(db) as conn:
        if not worker_ready(conn, task_id): raise CoordinationError("dependencies are not ready")
        claims = [Claim(_get(r, "resource"), _get(r, "mode", 1)) for r in conn.execute("SELECT resource, mode FROM coordination_claims WHERE task_id=? ORDER BY resource", (task_id,))]
        # Expired leases are reclaimed in this same transaction.
        conn.execute("DELETE FROM coordination_leases WHERE expires_ts<=?", (now,))
        for c in claims:
            conflict = conn.execute("SELECT l.task_id, l.mode FROM coordination_leases l WHERE l.resource=? AND l.expires_ts>? AND l.task_id<>? AND (l.mode='write' OR ?='write')", (c.resource, now, task_id, c.mode)).fetchone()
            if conflict: raise CoordinationError(f"resource busy: {c.resource}")
            own = conn.execute("SELECT 1 FROM coordination_leases WHERE resource=? AND task_id=? AND expires_ts>?", (c.resource, task_id, now)).fetchone()
            if own: raise CoordinationError(f"task already holds resource: {c.resource}")
        generations = []
        for c in claims:
            row = conn.execute("SELECT generation FROM coordination_generations WHERE resource=?", (c.resource,)).fetchone()
            current_generation = _get(row, "generation") if row else 0
            # Shared readers may coexist under one generation; a writer advances the fence.
            generation = current_generation + (1 if c.mode == "write" else 0)
            conn.execute("INSERT INTO coordination_generations(resource,generation) VALUES(?,?) ON CONFLICT(resource) DO UPDATE SET generation=excluded.generation", (c.resource, generation))
            conn.execute("INSERT INTO coordination_leases VALUES (?,?,?,?,?,?,?)", (c.resource, task_id, lease_id, c.mode, generation, now + ttl, now))
            generations.append(generation)
    return Lease(task_id, lease_id, max(generations, default=0), now + ttl, tuple(claims))


def _lease_rows(conn: sqlite3.Connection, lease: Lease):
    return conn.execute("SELECT resource,generation,expires_ts FROM coordination_leases WHERE task_id=? AND lease_id=?", (lease.task_id, lease.lease_id)).fetchall()


def renew(db: Any, lease: Lease, ttl: float = 60.0, now: float | None = None) -> Lease:
    if not 0 < ttl <= 86400:
        raise CoordinationError("lease ttl must be positive and at most one day")
    now = time.time() if now is None else now
    with _tx(db) as conn:
        rows = _lease_rows(conn, lease)
        if len(rows) != len(lease.claims) or any(_get(r, "expires_ts", 2) <= now or _get(r, "generation", 1) > lease.generation for r in rows):
            raise CoordinationError("stale or expired lease")
        conn.execute("UPDATE coordination_leases SET expires_ts=? WHERE task_id=? AND lease_id=?", (now + ttl, lease.task_id, lease.lease_id))
    return Lease(lease.task_id, lease.lease_id, lease.generation, now + ttl, lease.claims)


def release(db: Any, lease: Lease) -> None:
    with _tx(db) as conn:
        conn.execute("DELETE FROM coordination_leases WHERE task_id=? AND lease_id=?", (lease.task_id, lease.lease_id))


def assert_fresh(db: Any, lease: Lease, resource: str | None = None, now: float | None = None) -> None:
    now = time.time() if now is None else now
    conn = _conn(db)
    rows = conn.execute("SELECT resource,generation,expires_ts FROM coordination_leases WHERE task_id=? AND lease_id=?", (lease.task_id, lease.lease_id)).fetchall()
    if len(rows) != len(lease.claims):
        raise CoordinationError("incomplete fencing lease")
    resource = canonical_claims([Claim(resource)])[0].resource if resource is not None else None
    wanted = [r for r in rows if resource is None or _get(r, "resource") == resource]
    if not wanted or any(_get(r, "expires_ts", 2) <= now or _get(r, "generation", 1) > lease.generation for r in wanted):
        raise CoordinationError("stale or expired fencing lease")
