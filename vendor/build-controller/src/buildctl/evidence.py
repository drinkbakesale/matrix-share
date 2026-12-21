"""Evidence indexes and compact review packets. Artifacts are saved once and referenced."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

_FILE_REF = re.compile(r"(?P<path>.+?)(?::L(?P<start>\d+)(?:-L?(?P<end>\d+))?)?")


@dataclass
class EvidenceIndex:
    refs: dict[str, str] = field(default_factory=dict)
    files: set[str] = field(default_factory=set)
    line_counts: dict[str, int] = field(default_factory=dict)
    root: Path | None = None

    def _lines(self, path: str) -> int:
        if path not in self.line_counts and self.root is not None:
            data = (self.root / path).read_bytes()
            self.line_counts[path] = data.count(b"\n") + (0 if not data or data.endswith(b"\n") else 1)
        return self.line_counts.get(path, 0)

    def has(self, ref: str, known_findings: set[str] | None = None) -> bool:
        """A reference must name an indexed artifact, an existing file, or an existing line range."""
        return self.problem(ref, known_findings) is None

    def problem(self, ref: str, known_findings: set[str] | None = None) -> str | None:
        """None for a reference that exists; otherwise what is wrong with it, with the fact the reviewer needs to
        correct it (the file's real length). A range is never clipped to fit: a location that does not exist is not
        evidence. 59 of 61 references rejected 2026-09-26..10-02 ended past the end of a file that did exist, and
        "nonexistent evidence" alone gave the correction call nothing to correct with."""
        if ref in self.refs:
            return None
        if ref.startswith("file:"):
            match = _FILE_REF.fullmatch(ref[5:])
            if match is None:
                return "is not a file reference (file:<path>[:L<start>-L<end>])"
            path = match.group("path")
            if path not in self.files:
                if re.search(r":L", path):
                    return "has a malformed line range (use :L<start>-L<end>, digits only)"
                return "names a file that is not in the candidate"
            if match.group("start") is None:
                return None
            start = int(match.group("start"))
            end = int(match.group("end") or start)
            lines = self._lines(path)
            if 1 <= start <= end <= lines:
                return None
            return f"is outside the file: {path} has {lines} lines (cite within L1-L{lines}, or file:{path})"
        if ref.startswith("finding:") and known_findings is not None:
            return None if ref[8:] in known_findings else "names an unknown finding"
        return "is not in the evidence index"

    def inventory(self, paths: list[str]) -> dict[str, int]:
        """Controller-counted line counts for the given candidate files (those that exist), so a reviewer never has to
        estimate where a file ends."""
        return {p: self._lines(p) for p in sorted(set(paths)) if p in self.files}

    def as_dict(self) -> dict[str, Any]:
        return {"refs": self.refs, "file_count": len(self.files),
                "file_ref_format": "file:<repo-relative path>[:L<start>-L<end>] (lines must exist in the file)"}


def build_index(*, snapshot_dir: Path, verification_rows: list[dict[str, Any]], manifest_path: Path,
                diff_path: Path, builder_report_path: Path | None, extra: dict[str, str] | None = None) -> EvidenceIndex:
    index = EvidenceIndex(root=snapshot_dir)
    index.refs["diff"] = str(diff_path)
    index.refs["manifest"] = str(manifest_path)
    if builder_report_path is not None:
        index.refs["builder_report"] = str(builder_report_path)
    for row in verification_rows:
        vid = row["verification_id"]
        index.refs[f"verification:{vid}"] = row["result_path"]
        result = row.get("result") or {}
        for key, suffix in (("stdout_artifact", "stdout"), ("stderr_artifact", "stderr"),
                            ("report_artifact", "report")):
            if result.get(key):
                index.refs[f"verification:{vid}:{suffix}"] = result[key]
    for ref, path in (extra or {}).items():
        index.refs[ref] = path
    index.files = {p.relative_to(snapshot_dir).as_posix() for p in snapshot_dir.rglob("*") if p.is_file()}
    return index


def requirement_status_map(contract: dict[str, Any], results: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    rows = []
    for req in contract["requirements"]:
        statuses = {vid: (results[vid]["status"] if vid in results else "not_run") for vid in req["verification_ids"]}
        rows.append({"id": req["id"], "criticality": req["criticality"], "evidence_kind": req["evidence_kind"],
                     "behavior": req["behavior"], "acceptance_rule": req["acceptance_rule"],
                     "verification_status": statuses})
    return rows


def build_packet(*, purpose: str, task: dict[str, Any], contract: dict[str, Any], architecture_text: str,
                 binding: dict[str, Any], reasons: list[dict[str, str]], results: dict[str, dict[str, Any]],
                 changed: list[dict[str, Any]], builder_report: dict[str, Any] | None,
                 outstanding: list[dict[str, Any]], index: EvidenceIndex, excerpt_chars: int,
                 snapshot_dir: Path, cite_command: str | None = None) -> tuple[str, dict[str, Any]]:
    omitted = ["full stdout/stderr of verifications (fetch by evidence ref)",
               "full diff (evidence ref 'diff')", "builder conversation transcript"]
    excerpt = architecture_text[:excerpt_chars]
    if len(architecture_text) > excerpt_chars:
        omitted.append(f"architecture.md beyond first {excerpt_chars} chars "
                       f"({len(architecture_text)} total, see contract dir)")
    verification_summary = [
        {"verification_id": vid, "status": r["status"], "failure_class": r["failure_class"],
         "detail": r["detail"][:500], "executed": len(r["executed_test_ids"]), "skipped": r["skipped_test_ids"],
         "failed": r["failed_test_ids"][:20], "output_truncated_in_preview": r["output_truncated"]}
        for vid, r in sorted(results.items())
    ]
    builder_section = "none (no builder report for this candidate)"
    if builder_report is not None:
        builder_section = json.dumps({k: builder_report[k] for k in (
            "status", "summary", "requirement_claims", "development_checks", "known_failures",
            "unverified_items", "design_deviations", "requested_decisions")}, indent=1)[:12000]
    sections = [
        ("Task / original objective", f"task {task['task_id']}\n{contract['objective']}"),
        ("Candidate / contract / suite / environment / policy hashes", json.dumps(binding, indent=1)),
        ("Why this agent is being invoked", f"purpose: {purpose}\n" + json.dumps(reasons, indent=1)),
        ("Architecture decisions relevant to this review", excerpt),
        ("Required outcomes and controller verification status",
         json.dumps(requirement_status_map(contract, results), indent=1)
         + "\n" + json.dumps(verification_summary, indent=1)),
        ("Actual changed-file map (controller computed vs base)", json.dumps(changed, indent=1)),
        ("Builder deviations and unresolved claims (claims, not evidence)", builder_section),
        ("Outstanding findings from prior review", json.dumps(outstanding, indent=1)),
        ("Evidence/artifact index", json.dumps(index.as_dict(), indent=1)
         + f"\nRead-only candidate snapshot: {snapshot_dir}"),
        ("Changed-file line counts (controller counted; a cited line range must fall inside these)",
         json.dumps(index.inventory([str(c.get("path")) for c in changed if isinstance(c, dict)]), indent=1)
         + (f"\nTo cite lines of ANY candidate file, run:\n  {cite_command} <repo-relative path> [<start> <end>]\n"
            "It prints the numbered lines, the file's length, and the exact reference to copy (CITE AS). A range it "
            "refuses does not exist. Cite the whole file (file:<path>) when no narrower range matters."
            if cite_command else "")),
        ("Known omissions from this compact packet", "\n".join(f"- {item}" for item in omitted)),
    ]
    text = "\n\n".join(f"## {title}\n{body}" for title, body in sections)
    packet_index = {"sections": [title for title, _ in sections], "omitted": omitted, "chars": len(text),
                    "estimated_tokens": len(text) // 4, "evidence_refs": sorted(index.refs)}
    return text, packet_index
