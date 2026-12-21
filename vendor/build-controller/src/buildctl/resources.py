"""Host resource preflight and admission for heavy stages (BUILDING, VERIFYING).

Two thresholds, from the `[resources]` configuration (the host's, not a task's):
- pressure (free disk below `min_free_bytes`, or free memory below `min_free_memory_percent`): the worker admits at
  most `max_heavy_under_pressure` heavy tasks at once; the rest wait for a later scan. Nothing fails.
- critical (free disk below `critical_free_bytes`, or the temp directory is not writable): a heavy stage would fail in
  a way no code repair can fix, so it does not start; the fault goes to recovery (Terra's cleanup and temp runbooks).
An unreadable memory figure is recorded as unknown and never counts as pressure or as healthy headroom.

Ceilings without pressure (the admission governor, 2026-10-25): at most `max_heavy` heavy tasks at once, and of those
at most `max_concurrent_builds` in BUILDING, the stage that runs a Claude builder on the user's subscription. A load
average above `max_load_per_cpu` per logical CPU counts as pressure. Admission is decided in the same transaction as
the lease claim (`admit`), so two workers cannot both pass the check for the last slot.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

HEAVY_STATES = {"BUILDING", "VERIFYING"}
DEFAULTS = {"min_free_bytes": 10 * 2**30, "critical_free_bytes": 1 * 2**30, "min_free_memory_percent": 10.0,
            "max_heavy_under_pressure": 1, "max_heavy": 3, "max_concurrent_builds": 2, "max_load_per_cpu": 1.0}

_disk_usage = shutil.disk_usage  # module-level so tests can simulate a full disk


def memory_free_percent() -> tuple[float | None, str]:
    """(percent of memory available, how it was read) or (None, why it could not be)."""
    try:
        if sys.platform == "darwin":
            out = subprocess.run(["sysctl", "-n", "kern.memorystatus_level"], capture_output=True, text=True,
                                 timeout=5)
            if out.returncode == 0 and out.stdout.strip().isdigit():
                return float(out.stdout.strip()), "sysctl kern.memorystatus_level"
            return None, f"sysctl kern.memorystatus_level exited {out.returncode}: {out.stderr.strip()[:200]}"
        meminfo = Path("/proc/meminfo")
        if meminfo.is_file():
            values = {line.split(":")[0]: int(line.split()[1]) for line in meminfo.read_text().splitlines()
                      if line.split()[1:2] and line.split()[1].isdigit()}
            if values.get("MemTotal") and "MemAvailable" in values:
                return 100.0 * values["MemAvailable"] / values["MemTotal"], "/proc/meminfo MemAvailable"
        return None, f"no memory probe for platform {sys.platform}"
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError) as exc:
        return None, f"memory probe failed: {type(exc).__name__}: {exc}"


@dataclass
class Reading:
    free_bytes: int
    temp_dir: str
    temp_writable: bool
    memory_free_percent: float | None
    memory_source: str
    load_per_cpu: float | None = None
    pressure: list[str] = field(default_factory=list)
    critical: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def limits(config: Any) -> dict[str, float]:
    return {**DEFAULTS, **(getattr(config, "resources", None) or {})}


def read(state_root: Path, config: Any) -> Reading:
    bounds = limits(config)
    root = Path(state_root)
    probe_root = root if root.exists() else root.parent
    free = int(_disk_usage(probe_root).free)
    temp_dir = tempfile.gettempdir()
    writable, temp_error = True, ""
    try:
        with tempfile.NamedTemporaryFile(prefix="bc-preflight-", dir=temp_dir) as handle:
            handle.write(b"ok")
            handle.flush()
    except OSError as exc:
        writable, temp_error = False, f"{type(exc).__name__}: {exc}"
    memory, source = memory_free_percent()
    try:
        averages = os.getloadavg()
        cpus = max(1, os.cpu_count() or 1)
        # The 1-minute figure, or the 5-minute one when it is higher: a machine that has been busy for minutes is still
        # busy during a short dip, so admission does not flap (2026-11-05: load 20 on 10 cores timed tests out).
        load = max(averages[0], averages[1] * 0.9) / cpus
    except (OSError, AttributeError):
        load = None
    reading = Reading(free, temp_dir, writable, memory, source, load)
    if free < bounds["critical_free_bytes"]:
        reading.critical.append(f"{free} bytes free under {probe_root}, below the critical floor "
                                f"{int(bounds['critical_free_bytes'])}")
    if not writable:
        reading.critical.append(f"the temp directory {temp_dir} is not writable ({temp_error})")
    if free < bounds["min_free_bytes"]:
        reading.pressure.append(f"{free} bytes free under {probe_root} (pressure below {int(bounds['min_free_bytes'])})")
    if memory is not None and memory < bounds["min_free_memory_percent"]:
        reading.pressure.append(f"{memory:.0f}% memory available (pressure below "
                                f"{bounds['min_free_memory_percent']:.0f}%)")
    if load is not None and load > bounds["max_load_per_cpu"]:
        reading.pressure.append(f"load average {load:.2f} per CPU (pressure above {bounds['max_load_per_cpu']:.2f})")
    reading.pressure.extend(c for c in reading.critical if c not in reading.pressure)
    return reading


def admit(conn: Any, config: Any, task_id: str, state: str, reading: Reading | None, now: float
          ) -> tuple[bool, dict[str, Any]]:
    """Whether a heavy stage of `task_id` may start now, read inside the caller's lease transaction. Light stages
    always may. Returns (admitted, detail) where detail names the running tasks and the limit that applied."""
    if state not in HEAVY_STATES:
        return True, {}
    bounds = limits(config)
    states = sorted(HEAVY_STATES)
    rows = conn.execute(f"SELECT t.task_id, t.state, t.ctx_json FROM worker_leases l JOIN tasks t ON t.task_id=l.task_id "
                        f"WHERE l.expires_ts>? AND t.state IN ({','.join('?' * len(states))}) AND t.task_id<>? "
                        f"ORDER BY t.task_id", [now, *states, task_id]).fetchall()
    heavy = [r["task_id"] for r in rows]
    building = [r["task_id"] for r in rows if r["state"] == "BUILDING"]
    from .parallel import running_units

    # A parallel build's running units each hold a build slot (parallel.py), not one for the whole build.
    build_slots = sum(running_units(json.loads(r["ctx_json"] or "{}")) for r in rows if r["state"] == "BUILDING")
    pressure = bool(reading and reading.pressure)
    limit = int(bounds["max_heavy_under_pressure"] if pressure else bounds["max_heavy"])
    detail = {"state": state, "running_heavy": heavy, "limit": limit, "pressure": pressure,
              "reading": reading.as_dict() if reading else None}
    if len(heavy) >= limit:
        return False, {**detail, "why": "heavy stages at their limit"}
    if state == "BUILDING" and build_slots >= int(bounds["max_concurrent_builds"]):
        return False, {**detail, "running_builds": building, "limit": int(bounds["max_concurrent_builds"]),
                       "why": "concurrent builds at their limit"}
    return True, detail
