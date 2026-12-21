"""Worker registry, drain and the release handshake.

Upgrading under running workers is how mixed-release execution happens: old code keeps claiming tasks against a
database and state tree the new code has changed. Here every worker registers the release it loaded. The installed
release is recorded in the database (`buildctl release-install`, run after the new code is in place). A worker only
claims work while no drain is requested and its release is the installed one; otherwise it finishes the step it is in
(its owned processes complete and its lease is released normally), claims nothing more and exits. A worker whose code
is not the installed release refuses to start.
"""

from __future__ import annotations

import json
import os
import socket
from typing import Any

from .procutil import owned_process_alive, process_start_time
from .release import identity
from .util import BuildctlError, utc_now

DRAINED, SUPERSEDED, SIGNAL, IDLE, STOPPED, MAX_STEPS = (
    "drained", "release_superseded", "signal", "idle", "stopped", "max_steps")


def installed_release(store: Any) -> dict[str, Any] | None:
    return store.one("SELECT release_id, identity_json, installed_at, installed_by FROM controller_releases "
                     "WHERE current=1")


def drain_request(store: Any) -> dict[str, Any] | None:
    row = store.one("SELECT value FROM controller_flags WHERE name='drain'")
    return json.loads(row["value"]) if row else None


def register(ctrl: Any, worker_id: str) -> dict[str, Any]:
    """Record this worker, or refuse to start it. The first worker on a database without a recorded release records
    its own (a fresh install); after that only `release-install` changes the installed release."""
    mine = identity()
    drain = drain_request(ctrl.store)
    if drain is not None:
        raise BuildctlError(f"the controller is draining (requested {drain['requested_at']}: {drain.get('note', '')}); "
                            "install the release with `buildctl release-install`, which ends the drain, or run "
                            "`buildctl drain --clear`")
    with ctrl.store.tx() as conn:
        current = conn.execute("SELECT release_id FROM controller_releases WHERE current=1").fetchone()
        if current is None:
            _record_release(conn, mine, "first worker on this database")
        elif current["release_id"] != mine["release_id"]:
            raise BuildctlError(f"this worker loaded release {mine['release_id']} but the installed release is "
                                f"{current['release_id']}; it will not run beside it. Install this code with "
                                "`buildctl release-install`, or start the worker from the installed release")
        now = utc_now()
        conn.execute("INSERT INTO workers(worker_id, release_id, pid, proc_start, host, started_at, heartbeat_at) "
                     "VALUES (?,?,?,?,?,?,?)", (worker_id, mine["release_id"], os.getpid(),
                                                process_start_time(os.getpid()) or "", socket.gethostname(), now, now))
    return mine


def halt_reason(ctrl: Any, worker_id: str, release_id: str) -> str | None:
    """Checked between steps: why this worker must stop claiming work, if it must."""
    row = ctrl.store.one("SELECT (SELECT 1 FROM controller_flags WHERE name='drain') AS draining, "
                         "(SELECT release_id FROM controller_releases WHERE current=1) AS installed")
    with ctrl.store.tx() as conn:
        conn.execute("UPDATE workers SET heartbeat_at=? WHERE worker_id=?", (utc_now(), worker_id))
    if row["draining"]:
        return DRAINED
    if row["installed"] and row["installed"] != release_id:
        return SUPERSEDED
    return None


def stopped(ctrl: Any, worker_id: str, reason: str, steps: int) -> None:
    with ctrl.store.tx() as conn:
        conn.execute("UPDATE workers SET stopped_at=?, stop_reason=?, steps=? WHERE worker_id=? AND stopped_at IS NULL",
                     (utc_now(), reason, steps, worker_id))


def live(store: Any) -> list[dict[str, Any]]:
    """Registered workers on this host whose process is still the one that registered."""
    rows = store.query("SELECT * FROM workers WHERE stopped_at IS NULL ORDER BY started_at")
    host = socket.gethostname()
    return [r for r in rows if r["host"] != host or owned_process_alive(r["pid"], r["proc_start"])]


def request_drain(ctrl: Any, note: str) -> dict[str, Any]:
    from .worker import notify

    value = {"requested_at": utc_now(), "note": note}
    with ctrl.store.tx() as conn:
        conn.execute("INSERT OR REPLACE INTO controller_flags(name, value, set_at) VALUES ('drain', ?, ?)",
                     (json.dumps(value), value["requested_at"]))
    notify(ctrl.config.state_root)  # wakes idle workers so they see the drain now, not at their next timeout
    return value


def clear_drain(ctrl: Any) -> bool:
    with ctrl.store.tx() as conn:
        return conn.execute("DELETE FROM controller_flags WHERE name='drain'").rowcount > 0


def _record_release(conn: Any, release: dict[str, Any], by: str) -> None:
    conn.execute("UPDATE controller_releases SET current=0 WHERE current=1")
    conn.execute("INSERT INTO controller_releases(release_id, identity_json, installed_at, installed_by, current) "
                 "VALUES (?,?,?,?,1) ON CONFLICT(release_id) DO UPDATE SET current=1, installed_at=excluded.installed_at, "
                 "installed_by=excluded.installed_by", (release["release_id"], json.dumps(release, sort_keys=True),
                                                        utc_now(), by))


def install_release(ctrl: Any, note: str) -> dict[str, Any]:
    """Record the loaded code as the installed release and end the drain. Refused while a worker of another release is
    still running: it could claim work under the new release's state."""
    mine = identity()
    others = [w for w in live(ctrl.store) if w["release_id"] != mine["release_id"]]
    if others:
        raise BuildctlError(f"{len(others)} worker(s) of another release are still running "
                            f"({[(w['worker_id'], w['release_id']) for w in others]}); drain them first "
                            "(`buildctl drain --wait 600`)")
    with ctrl.store.tx() as conn:
        _record_release(conn, mine, note)
        conn.execute("DELETE FROM controller_flags WHERE name='drain'")
    return mine
