"""Shared helpers: canonical hashing, atomic writes, glob matching, ids, time."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import tempfile
import time
import uuid
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any


class BuildctlError(Exception):
    """An error reported to the operator with a precise message."""


class IntegrityError(BuildctlError):
    """Controller-owned evidence no longer matches its recorded hash."""


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


def sha256_json(value: Any) -> str:
    return sha256_text(canonical_json(value))


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return "sha256:" + digest.hexdigest()


def tree_manifest(root: str | Path) -> dict[str, str]:
    """Map every regular file under root (relative posix path) to its hash."""
    root = Path(root)
    manifest: dict[str, str] = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            manifest[path.relative_to(root).as_posix()] = "symlink:" + os.readlink(path)
        elif path.is_file():
            manifest[path.relative_to(root).as_posix()] = sha256_file(path)
    return manifest


def tree_hash(root: str | Path) -> str:
    return sha256_json(tree_manifest(root))


def atomic_write_bytes(path: str | Path, data: bytes) -> str:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise
    return sha256_bytes(data)


def atomic_write_text(path: str | Path, text: str) -> str:
    return atomic_write_bytes(path, text.encode("utf-8"))


def atomic_write_json(path: str | Path, value: Any) -> str:
    return atomic_write_text(path, json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n")


def read_json(path: str | Path) -> Any:
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def now_ts() -> float:
    return time.time()


def new_task_id() -> str:
    return "t-" + time.strftime("%Y%m%d") + "-" + secrets.token_hex(4)


def new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


@lru_cache(maxsize=512)
def _glob_regex(pattern: str) -> re.Pattern[str]:
    out = []
    i = 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    return re.compile("^" + "".join(out) + "$")


def glob_match(path: str, pattern: str) -> bool:
    """Match a repository-relative posix path. A pattern without '/' also matches the basename."""
    if _glob_regex(pattern).match(path):
        return True
    if "/" not in pattern:
        return bool(_glob_regex(pattern).match(path.rsplit("/", 1)[-1]))
    return False


def any_glob(path: str, patterns: list[str]) -> bool:
    return any(glob_match(path, pattern) for pattern in patterns)


def schema_error_lines(validator: Any, value: Any) -> list[str]:
    """`location: reason` for each schema violation, at the field that is actually wrong.

    An anyOf/oneOf failure is reported through the alternative that came closest (an object branch, not "is not of
    type 'null'"), down to its leaf errors, and no message echoes the rejected value: jsonschema's own anyOf message
    starts with the whole instance, so a 300-character cut showed the model its own prose and never the reason
    (t-20261016-45f09209 retried one diagnosis nine times on 'candidate/diff.patch' in diagnosis.evidence_refs)."""
    lines = []
    for error in sorted(validator.iter_errors(value), key=lambda e: list(e.absolute_path)):
        for leaf in _leaf_errors(error):
            location = "/".join(str(p) for p in leaf.absolute_path) or "<root>"
            message = leaf.message
            if len(message) > 300:
                message = f"fails {leaf.validator} {json.dumps(leaf.validator_value, default=str)[:160]}"
            lines.append(f"{location}: {message}")
    return list(dict.fromkeys(lines))


def _leaf_errors(error: Any) -> list[Any]:
    if not error.context:
        return [error]
    branches: dict[Any, list[Any]] = {}
    for sub in error.context:
        branches.setdefault(sub.relative_schema_path[0], []).append(sub)
    # A branch that failed only on the value's own type is the wrong alternative, not the problem.
    real = [subs for subs in branches.values()
            if not all(s.validator == "type" and not s.relative_path for s in subs)]
    chosen = min(real or list(branches.values()), key=len)
    return [leaf for sub in chosen for leaf in _leaf_errors(sub)]


def tail_bytes(path: str | Path, limit: int) -> tuple[str, bool]:
    """Return the last `limit` bytes of a file and whether it was truncated."""
    path = Path(path)
    if not path.exists():
        return "", False
    size = path.stat().st_size
    with open(path, "rb") as handle:
        if size > limit:
            handle.seek(size - limit)
        data = handle.read(limit)
    return data.decode("utf-8", errors="replace"), size > limit
