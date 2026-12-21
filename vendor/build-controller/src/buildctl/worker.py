"""Worker loop: one lease per task, heartbeats, FIFO wakeups. Idle means blocked in select(), not polling."""

from __future__ import annotations

import os
import select
import socket
import threading
import uuid
from pathlib import Path

from . import resources, coordination
from .budget import record_time
from .controller import Controller
from .store import ACTIVE_STATES, add_event, claim_lease, release_lease, renew_lease
from .util import now_ts

FIFO_NAME = "wake.fifo"


def notify(state_root: Path) -> None:
    try:
        fd = os.open(state_root / FIFO_NAME, os.O_WRONLY | os.O_NONBLOCK)
    except OSError:
        return  # no worker is listening; a starting worker scans the database first
    try:
        os.write(fd, b"w")
    except OSError:
        pass
    finally:
        os.close(fd)


class WakeChannel:
    def __init__(self, state_root: Path):
        path = state_root / FIFO_NAME
        try:
            os.mkfifo(path, 0o600)
        except FileExistsError:
            pass
        self.rfd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        self.wfd = os.open(path, os.O_WRONLY | os.O_NONBLOCK)  # held open so select() never sees EOF

    def wait(self, timeout: float) -> bool:
        ready, _, _ = select.select([self.rfd], [], [], timeout)
        if ready:
            try:
                while os.read(self.rfd, 4096):
                    pass
            except BlockingIOError:
                pass
        return bool(ready)

    def close(self) -> None:
        os.close(self.rfd)
        os.close(self.wfd)


class Worker:
    def __init__(self, ctrl: Controller, worker_id: str | None = None):
        self.ctrl = ctrl
        self.worker_id = worker_id or f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:6]}"
        self.scans = 0
        self.steps = 0
        self.waits = 0
        self.deferred = 0
        self.stop_reason = ""
        self._stop = threading.Event()

    def stop(self) -> None:
        self._stop.set()
        notify(self.ctrl.config.state_root)

    def ready(self) -> list[str]:
        """Active tasks, and parked tasks whose scheduled dependency probe is due, that no live lease holds. A session
        build's BUILDING stage belongs to the chat that submitted it, never to a worker."""
        self.scans += 1
        states = sorted(ACTIVE_STATES)
        now = now_ts()
        rows = self.ctrl.store.query(
            f"SELECT t.task_id FROM tasks t LEFT JOIN worker_leases l ON l.task_id=t.task_id "
            f"WHERE (t.state IN ({','.join('?' * len(states))}) OR (t.state='WAITING_DEPENDENCY' AND t.wake_ts<=?)) "
            "AND NOT EXISTS (SELECT 1 FROM gpt_migration_locks ml WHERE ml.task_id=t.task_id) "
            f"AND NOT (t.state='BUILDING' AND t.builder='session' "
            f"AND coalesce(json_extract(t.ctx_json, '$.session_builder'), '') <> 'worker') "
            f"AND (l.task_id IS NULL OR l.expires_ts <= ?) ORDER BY t.created_ts", [*states, now, now])
        return [r["task_id"] for r in rows if coordination.worker_ready(self.ctrl.store, r["task_id"])]

    def next_timeout(self) -> float:
        states = sorted(ACTIVE_STATES)
        row = self.ctrl.store.one(
            f"SELECT MIN(l.expires_ts) AS soonest FROM worker_leases l JOIN tasks t ON t.task_id=l.task_id "
            f"WHERE t.state IN ({','.join('?' * len(states))})", states)
        wake = self.ctrl.store.one("SELECT MIN(wake_ts) AS soonest FROM tasks WHERE state='WAITING_DEPENDENCY' "
                                   "AND wake_ts IS NOT NULL")
        idle = float(self.ctrl.config.worker["idle_max_seconds"])
        candidates = [v for v in ((row or {}).get("soonest"), (wake or {}).get("soonest")) if v]
        soonest = min(candidates) if candidates else None
        if soonest:
            return max(0.05, min(idle, soonest - now_ts() + 0.05))
        return idle

    def step(self, task_id: str) -> bool:
        """Claim the task and advance it one stage. A heavy stage is admitted in the claim's own transaction
        (resources.admit): over a ceiling it waits its turn, which is not a failure and not a question."""
        task = self.ctrl.task(task_id)
        if task.get("contract_version"):
            contract, _, _ = self.ctrl.contract(task)
            if "resource_claims" in contract or "depends_on" in contract:
                coordination.sync_contract(self.ctrl.store, task_id, contract)
        if not coordination.worker_ready(self.ctrl.store, task_id):
            return False
        ttl = float(self.ctrl.config.worker["lease_seconds"])
        row = self.ctrl.store.one("SELECT state FROM tasks WHERE task_id=?", (task_id,))
        reading = None
        if row is not None and row["state"] in resources.HEAVY_STATES:
            reading = resources.read(self.ctrl.config.state_root, self.ctrl.config)  # outside the transaction: slow
        with self.ctrl.store.tx() as conn:
            current = conn.execute("SELECT state FROM tasks WHERE task_id=?", (task_id,)).fetchone()
            if current is None:
                return False
            if current["state"] in resources.HEAVY_STATES and reading is None:
                return False  # it became heavy since the read; the next scan reads the host first
            ok, detail = resources.admit(conn, self.ctrl.config, task_id, current["state"], reading, now_ts())
            if not ok:
                self.deferred += 1
                # One event per task per ten minutes of waiting, not one per scan.
                add_event(conn, task_id, "admission_deferred", detail,
                          key=f"admission_deferred:{task_id}:{int(now_ts() // 600)}")
                return False
            claimed = claim_lease(conn, task_id, self.worker_id, ttl, now_ts())
        if not claimed:
            return False
        resource_lease = None
        try:
            resource_lease = coordination.acquire(self.ctrl.store, task_id, ttl=ttl)
        except coordination.CoordinationError:
            with self.ctrl.store.tx() as conn:
                release_lease(conn, task_id, self.worker_id)
            self.deferred += 1
            return False
        except BaseException:
            with self.ctrl.store.tx() as conn:
                release_lease(conn, task_id, self.worker_id)
            raise
        cancel_event, stop = threading.Event(), threading.Event()
        heartbeat = threading.Thread(target=self._heartbeat, args=(task_id, cancel_event, stop, resource_lease), daemon=True)
        heartbeat.start()
        started = now_ts()
        try:
            self.ctrl.advance(task_id, cancel_event)
        finally:
            stop.set()
            heartbeat.join()
            coordination.release(self.ctrl.store, resource_lease)
            with self.ctrl.store.tx() as conn:
                release_lease(conn, task_id, self.worker_id)
                # Active work, measured apart from time queued, parked or waiting for the user.
                record_time(conn, task_id, "active", now_ts() - started, f"worker {self.worker_id}")
        self.steps += 1
        return True

    def _heartbeat(self, task_id: str, cancel_event: threading.Event, stop: threading.Event, resource_lease=None) -> None:
        store = self.ctrl.store
        ttl = float(self.ctrl.config.worker["lease_seconds"])
        interval = float(self.ctrl.config.worker["heartbeat_seconds"])
        last_renew = now_ts()
        try:
            while not stop.wait(min(0.5, interval)):
                if now_ts() - last_renew >= interval:
                    with store.tx() as conn:
                        if not renew_lease(conn, task_id, self.worker_id, ttl, now_ts()):
                            cancel_event.set()
                    if resource_lease is not None and resource_lease.claims:
                        try:
                            resource_lease = coordination.renew(store, resource_lease, ttl=ttl)
                        except coordination.CoordinationError:
                            cancel_event.set()
                    last_renew = now_ts()
                row = store.one("SELECT state FROM tasks WHERE task_id=?", (task_id,))
                if row is None or row["state"] == "CANCELLED":
                    cancel_event.set()
        finally:
            store.close()

    def run(self, once: bool = False, max_steps: int | None = None) -> int:
        """Claim and advance tasks until idle (--once), stopped, drained or superseded by a newer installed release.
        Those checks run between steps only: a step in progress always finishes and releases its lease."""
        from . import workers

        release = workers.register(self.ctrl, self.worker_id)["release_id"]
        self.stop_reason = workers.IDLE if once else workers.STOPPED
        channel = None if once else WakeChannel(self.ctrl.config.state_root)
        try:
            while not self._stop.is_set():
                halt = workers.halt_reason(self.ctrl, self.worker_id, release)
                if halt:
                    self.stop_reason = halt
                    break
                progressed = False
                for task_id in self.ready():
                    if self.step(task_id):
                        progressed = True
                        break
                if not progressed:
                    from .delivery import tick
                    if not self.ctrl.store.one("SELECT 1 FROM controller_flags WHERE name='reliable_paused'"):
                        delivered = tick(self.ctrl)
                        if delivered is not None:
                            self.steps += 1
                            progressed = True
                if max_steps is not None and self.steps >= max_steps:
                    self.stop_reason = workers.MAX_STEPS
                    break
                if progressed:
                    continue
                if once:
                    break
                assert channel is not None
                self.waits += 1
                channel.wait(self.next_timeout())
            return self.steps
        finally:
            workers.stopped(self.ctrl, self.worker_id, self.stop_reason, self.steps)
            if channel is not None:
                channel.close()
