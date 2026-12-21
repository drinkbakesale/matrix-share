"""The controller's source reader for reviewers: numbered lines of a candidate file and the reference to cite.

    python -m buildctl.cite <snapshot_dir> <repo-relative path> [<start> [<end>]]

Reviewers built `file:<path>:L<a>-L<b>` references by hand, often from unnumbered `sed` output, and 59 of 61 rejected
references (2026-09-26..10-02) ended past the end of a real file. This reader gives the numbering and the exact
reference, and refuses a range that does not exist instead of printing a shorter one. It reads only the snapshot it is
pointed at: no database, no config, no writes. The controller still validates every reference it receives.
"""

from __future__ import annotations

import sys
from pathlib import Path

MAX_LINES = 400


def cite(snapshot: Path, rel: str, start: int | None, end: int | None) -> tuple[int, str]:
    root = snapshot.resolve()
    target = (root / rel).resolve()
    if root != target and root not in target.parents:
        return 2, f"REFUSED: {rel} is outside the candidate snapshot"
    if not target.is_file():
        return 2, f"REFUSED: {rel} is not a file in the candidate (paths are repo-relative)"
    data = target.read_bytes()
    total = data.count(b"\n") + (0 if not data or data.endswith(b"\n") else 1)
    if start is None:
        return 0, f"{rel}: {total} lines\nCITE AS: file:{rel}"
    end = start if end is None else end
    if not 1 <= start <= end <= total:
        return 2, (f"REFUSED: L{start}-L{end} does not exist; {rel} has {total} lines "
                   f"(valid ranges fall inside L1-L{total})")
    lines = data.decode("utf-8", errors="replace").splitlines()
    shown = lines[start - 1:end]
    body = "\n".join(f"{start + i:>6}  {text}" for i, text in enumerate(shown[:MAX_LINES]))
    if len(shown) > MAX_LINES:
        body += f"\n        ... ({len(shown) - MAX_LINES} more lines in this range not shown)"
    return 0, f"{rel}: {total} lines\n{body}\nCITE AS: file:{rel}:L{start}-L{end}"


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3, 4):
        print("usage: python -m buildctl.cite <snapshot_dir> <repo-relative path> [<start> [<end>]]", file=sys.stderr)
        return 2
    try:
        numbers = [int(a.lstrip("L")) for a in argv[2:]]
    except ValueError:
        print(f"REFUSED: line numbers must be integers, got {argv[2:]}", file=sys.stderr)
        return 2
    code, text = cite(Path(argv[0]), argv[1], *(numbers + [None, None])[:2])
    print(text, file=sys.stderr if code else sys.stdout)
    return code


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
