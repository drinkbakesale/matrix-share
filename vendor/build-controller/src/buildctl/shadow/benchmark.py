"""Opt-in provider benchmark over a fixed JSONL fixture. Reports only what it measured; the rest is null (unknown).

Fixture lines: {"decision_class": "...", "state": "..."} where state is a raw captured state. Each state goes through
the same brief renderer, redaction and budget rule as live and offline runs (briefs.render_brief): a provider is shown
only the brief, a state with no admissible brief is a recorded no-call gap, and the projection fingerprints are
reported. Provider admission (input limits) applies as everywhere. The first request per provider is the cold sample,
the rest warm. Memory is measured only when the operator names the sidecar's pid (`--pid name=1234`) and `ps` can read it;
otherwise memory fields are null with a reason. A provider whose calls fail is reported as failed, never averaged in.
"""

from __future__ import annotations

import hashlib
import json
import platform
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from ..util import BuildctlError, utc_now
from .config import ShadowConfig
from .briefs import OVER_BUDGET, render_brief
from .metrics import _latency
from .protocol import NODES, build_request
from .providers import make_provider

OK = {"ok", "truncated", "abstained"}


def rss_bytes(pid: int) -> int | None:
    try:
        out = subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True, timeout=5)
        return int(out.stdout.strip()) * 1024 if out.returncode == 0 and out.stdout.strip() else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def run_benchmark(cfg: ShadowConfig, fixture: Path, providers: list[str] | None = None,
                  pids: dict[str, int] | None = None, repeat: int = 1) -> dict[str, Any]:
    data = fixture.read_bytes()
    items = [json.loads(line) for line in data.decode().splitlines() if line.strip()]
    if not items:
        raise BuildctlError(f"benchmark fixture {fixture} is empty")
    for item in items:
        if item.get("decision_class") not in NODES or not isinstance(item.get("state"), str):
            raise BuildctlError("fixture lines need a known decision_class and a string state")
    selected = [p for p in cfg.providers if providers is None or p.name in providers]
    if not selected:
        raise BuildctlError("no configured shadow provider matches")
    briefs = [render_brief(item["decision_class"], item["state"], budget_tokens=cfg.brief_max_tokens) for item in items]
    gaps: dict[str, int] = {}
    for b in briefs:
        if b["status"] != "ok":
            code = OVER_BUDGET if b["reason"] == OVER_BUDGET else "brief_unavailable"
            gaps[code] = gaps.get(code, 0) + 1
    report: dict[str, Any] = {
        "created_at": utc_now(), "fixture": str(fixture), "fixture_sha256": "sha256:" + hashlib.sha256(data).hexdigest(),
        "host": {"platform": platform.platform(), "machine": platform.machine(), "python": sys.version.split()[0]},
        "note": "measured on this host and fixture only; not a quality or accuracy measurement", "providers": {},
        "projection": {"budget": cfg.brief_max_tokens,
                       "fingerprints": sorted({b["fingerprint"] for b in briefs if b["status"] == "ok"}),
                       "no_call_gaps": gaps, "admitted": sum(1 for b in briefs if b["status"] == "ok")}}
    failed = []
    for p in selected:
        provider = make_provider(p)
        samples, statuses, sizes = [], {}, []
        pid = (pids or {}).get(p.name)
        rss_before = rss_bytes(pid) if pid else None
        peak = rss_before
        for _ in range(repeat):
            for item, brief in zip(items, briefs):
                if brief["status"] != "ok":  # no admissible brief: a recorded gap, never a call, never raw input
                    code = OVER_BUDGET if brief["reason"] == OVER_BUDGET else "brief_unavailable"
                    statuses[code] = statuses.get(code, 0) + 1
                    continue
                request = build_request(NODES[item["decision_class"]], brief["text"], {})
                started = time.perf_counter()
                result = provider.decide(request, p.deadline_seconds, cfg.max_response_bytes)
                samples.append(((time.perf_counter() - started) * 1000, result.status))
                statuses[result.status] = statuses.get(result.status, 0) + 1
                sizes.append(len(brief["text"].encode()))
                if pid:
                    now = rss_bytes(pid)
                    peak = max(v for v in (peak, now) if v is not None) if (peak or now) else None
        good = [ms for ms, status in samples if status in OK]
        cold = samples[0][0] if samples and samples[0][1] in OK else None
        entry = {"identity": p.identity(), "requests": len(samples), "status_counts": statuses,
                 "cold_ms": cold, "warm_ms": _latency([ms for ms, s in samples[1:] if s in OK]),
                 "all_ms": _latency(good),
                 "brief_bytes": {"min": min(sizes), "max": max(sizes)} if sizes else None,
                 "rss_bytes_before": rss_before, "rss_bytes_peak": peak,
                 "memory_note": None if pid and rss_before is not None else
                 "unknown: no readable sidecar pid supplied (--pid name=PID)",
                 "unified_memory_peak": None, "model_load_ms": None,
                 "model_load_note": "unknown: measure by restarting the sidecar; cold_ms includes no load time "
                                    "unless the server loads lazily"}
        if not good:
            failed.append(p.name)
            entry["failed"] = True
        report["providers"][p.name] = entry
    report["failed_providers"] = failed
    return report
