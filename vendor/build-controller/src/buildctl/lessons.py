"""Known lessons: mistakes this repository has already shipped once, pinned to the files they live in.

The registry is `<repo>/.claude/lessons.jsonl`, written by `~/.claude/hooks/lessons.py` (the in-chat tooling that
also shows lessons at edit time and runs their checks on Stop). The architect receives an index of every lesson for
the repository as task data (id, paths, rule, check), and the full records, with the concrete incident behind each,
are copied into the task where it can read them. A design that touches those files is made knowing what went wrong
there before, and a lesson that carries a detector becomes an executable verification in the frozen contract.

It is read from the live checkout, not the base commit: the list is a running record and may be uncommitted. An
unreadable registry stops planning rather than being skipped, because a skipped registry is indistinguishable from
a repository with no history. An index too large for the prompt is refused, never truncated.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

from .util import BuildctlError

REGISTRY = Path(".claude") / "lessons.jsonl"
# Drafts the controller appends after a repair that fixed something (lesson_drafts.py).
DRAFTS_FILE = Path(".claude") / "lesson-drafts.jsonl"
# Running records kept in the live checkout and normally uncommitted. They are never user work a build could lose
# or an edit made before a diagnosis, so every "is the repository clean?" check ignores them
# (workspace.user_changes).
RUNNING_RECORDS = frozenset({REGISTRY.as_posix(), DRAFTS_FILE.as_posix()})
REQUIRED = ("id", "paths", "trigger", "rule", "example", "origin")
INDEX_KEYS = ("id", "paths", "symbols", "rule", "check", "check_proven")
MAX_INDEX_CHARS = 40000


def load(repo: Path) -> list[dict[str, Any]]:
    path = repo / REGISTRY
    if not path.is_file():
        return []
    lessons, errors = [], []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except ValueError as exc:
            errors.append(f"line {number}: not JSON ({exc})")
            continue
        if not isinstance(item, dict):
            errors.append(f"line {number}: not an object")
            continue
        missing = [key for key in REQUIRED if not item.get(key)]
        if missing or not isinstance(item.get("paths"), list):
            errors.append(f"line {number}: missing or invalid {missing or ['paths']}")
            continue
        lessons.append(item)
    if errors:
        raise BuildctlError(f"lessons registry {path} is malformed; fix it (python3 ~/.claude/hooks/lessons.py "
                            f"lint --repo {repo}) and resume:\n" + "\n".join(errors))
    return lessons


def snapshot(repo: Path, task_root: Path) -> tuple[str | None, Path | None]:
    """(index text for the architect's task data, directory holding the full records), or (None, None)."""
    lessons = load(repo)
    if not lessons:
        return None, None
    target = task_root / "lessons"
    target.mkdir(parents=True, exist_ok=True)
    full = target / "lessons.jsonl"
    shutil.copyfile(repo / REGISTRY, full)
    body = "\n".join(json.dumps({k: item[k] for k in INDEX_KEYS if k in item}, ensure_ascii=False)
                     for item in lessons)
    if len(body) > MAX_INDEX_CHARS:
        raise BuildctlError(f"lessons registry {repo / REGISTRY} indexes to {len(body)} characters, over the "
                            f"{MAX_INDEX_CHARS} the architect prompt carries; merge or retire lessons rather than "
                            f"truncating them silently")
    text = (f"KNOWN LESSONS ({len(lessons)}) — mistakes already made in this repository, one JSON object per line; "
            f"`paths` are repo-relative globs, `check` is a shell command run at the checkout root that exits 0 when "
            f"the mistake is absent. The full record of each (the incident, the trigger, its origin) is in {full}; "
            f"read it for every lesson whose paths you expect to change:\n{body}")
    return text, target
