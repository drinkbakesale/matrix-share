"""Release identity: exactly which controller source, schemas, prompts and database schema this process loaded.

Recorded on every call and every worker registration, so mixed-release execution is visible and refusable, and a
report can say which code produced which evidence. Computed once per process from the loaded package files, not from
Git (the installed checkout may carry uncommitted changes that HEAD does not describe).
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Any

from . import __version__
from .util import sha256_file, sha256_json

PACKAGE = Path(__file__).resolve().parent


@lru_cache(maxsize=1)
def identity() -> dict[str, Any]:
    from .prompts import TEMPLATES, prompt_fingerprint
    from .schemas import SCHEMAS, schema_fingerprint
    from .store import MIGRATIONS

    sources = {p.relative_to(PACKAGE).as_posix(): sha256_file(p) for p in sorted(PACKAGE.rglob("*.py"))}
    source_hash = sha256_json(sources)
    prompts = {role: prompt_fingerprint(role) for role in sorted(TEMPLATES)}
    schemas = {name: schema_fingerprint(name) for name in sorted(SCHEMAS)}
    body = {"version": __version__, "source_hash": source_hash, "db_schema": len(MIGRATIONS),
            "prompt_hash": sha256_json(prompts), "schema_hash": sha256_json(schemas)}
    return {**body, "release_id": "rel-" + sha256_json(body).split(":", 1)[1][:16], "files": len(sources)}
