"""Controller-owned identity fields in model output: the controller writes them, the model never has to.

Task ids, commits, contract hashes and verification bindings are values the controller already holds when it starts
a call. Asking a model to copy them back proves nothing — the controller binds the call to its candidate and checks
the reviewed tree itself — and one dropped hex digit used to fail an otherwise sound result. t-20261001-fd2fb349 lost
three routine-review attempts and stopped for the user because a reviewer transcribed a 64-character
environment_fingerprint with 63 characters; each retry was shown its own corrupted answer as the thing to correct.

So the controller stamps these fields onto the parsed output before validation, and keeps what the model wrote only as
an audit note. Staleness is still enforced where it can really occur — a review bound to a candidate that later
changed (gates.py), or a session report written against an older contract version (session.py) — by comparing the
controller's own records, not a model's copy of them.
"""

from __future__ import annotations

import copy
from typing import Any


def stamp(output: Any, fields: dict[str, Any]) -> list[str]:
    """Overwrite controller-owned `fields` on a parsed model output in place.

    Returns the dotted names of fields the model had wrong or missing (for the audit event). A non-dict output is left
    alone: structural validation reports it."""
    if not isinstance(output, dict):
        return []
    corrected: list[str] = []
    for key, value in fields.items():
        had = output.get(key, _MISSING)
        if had == value:
            continue
        if isinstance(value, dict) and isinstance(had, dict):
            corrected += [f"{key}.{k}" for k in sorted(set(value) | set(had)) if had.get(k, _MISSING) != value.get(k)]
        else:
            corrected.append(key)
        output[key] = copy.deepcopy(value)
    return corrected


class _Missing:
    def __repr__(self) -> str:
        return "<missing>"


_MISSING = _Missing()
