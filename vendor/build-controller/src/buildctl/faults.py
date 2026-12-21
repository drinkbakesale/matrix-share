"""Test-only crash injection. Inert unless BUILDCTL_FAULT names the point in this process
(and BUILDCTL_FAULT_ROLE, when set, names the role of the call)."""

from __future__ import annotations

import os


def maybe_crash(point: str, role: str | None = None) -> None:
    if os.environ.get("BUILDCTL_FAULT") != point:
        return
    wanted = os.environ.get("BUILDCTL_FAULT_ROLE")
    if wanted and wanted != role:
        return
    os._exit(86)
