"""Decision briefs: a deterministic, versioned, plain-text projection of a frozen raw state for each decision class.

The raw state stays the audit record (unchanged, content-addressed). What a provider is shown is the brief: only the
facts that decide the choice, extracted by an explicit allowlist per class, redacted again, and admitted only when it
fits the brief budget. Fixed facts are never cut to fit: fixed excerpt lengths (EXCERPTS) are part of the projection
itself, and a brief whose fixed facts do not fit is a `brief_over_budget` gap, never a shortened brief. Two sections
fill what the fixed facts leave of the budget, by a fixed deterministic rule that states what it left out (review
patch hunks, Claude Code transcript entries; BUDGET_FILL): their extent depends only on the frozen state and the
budget, both part of the brief's identity. Raw material that
cannot be read (malformed, or missing a fact the class needs) is a specific gap, never a fallback to the raw state.
Missing evidence renders as "unknown", never as a pass.

Budgets count UTF-8 bytes, an upper bound on tokens for byte-level tokenizers (see config.COUNT_METHODS). The brief's
fingerprint names the class, template version, budget, excerpt policy and counting method, not the facts: briefs of
one fingerprint are one projection and may be pooled; different fingerprints never are.

Stable seam: `render_brief(decision_class, raw_state, *, budget_tokens=3000) -> {status, text, fingerprint, reason}`.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Callable

from .store import redact

COUNT_METHOD = "utf8_bytes"
LEGACY_RAW = "legacy_raw"  # projection identity of results produced before briefs existed (the raw state was sent)
# Fixed excerpt policy (UTF-8 bytes; head of the text unless marked tail). Changing any value changes every fingerprint.
# v3.1 (2026-10-26): the v3 policy starved providers (80-byte requirements, 120-byte tool inputs, the last 4 tool
# calls, diff file names without code). Excerpts are now long enough to read; two sections fill the remaining budget
# instead of a fixed count (review patch hunks, Claude Code transcript entries), deterministically, see BUDGET_FILL.
EXCERPTS = {"behavior": 300, "diagnostic": 400, "finding": 400, "direction": 400, "guidance": 600,
            "objective": 1200, "cc_user": 1500, "cc_text": 1200, "cc_tool_input": 600, "cc_tool_result": 800,
            "approach": 300, "reason_detail": 200, "outcome": 400, "repair_result": 300,
            "assertion": 400, "test_id": 160, "output_tail": 400, "diff_path": 160, "hunk_body": 1200}
LIMITS = {"failures": 5, "cycles": 6, "reasons": 8, "failed_tests": 8, "micro_repairs": 4,
          "excerpt_checks": 4, "assertions": 3, "diff_files": 80}
# Budget-filled sections: what is left of the budget after the fixed facts (less BUDGET_MARGIN, headroom for
# redaction markers) is filled in a fixed order, stopping at the first item that does not fit; the brief states how
# many were left out. Review: patch hunks round-robin across files in diff order (each file's first hunk, then each
# file's second ...). Claude Code: transcript entries newest first, shown oldest first.
BUDGET_FILL = {"review_recommendation": "hunks-round-robin-v1", "cc": "entries-newest-first-v1"}
BUDGET_MARGIN = 400
DIFF_UNAVAILABLE = "review_diff_unavailable"
# recovery-v2 (2026-10-12): adds the failure detail excerpt, each earlier cycle's outcome and micro-repair results
# review-v2 (2026-10-14, shadow v3): the review's own pending assessments (and checks waiting only on them) are shown as
#   awaiting this review, never as missing evidence; failing checks carry attributed assertion/output excerpts; the
#   diff is summarized by file and hunk header
# cc-v2 (2026-10-14, shadow v3): empty and no-request views are gaps (eligibility.py); the pinned latest user request
#   is shown from the v2 projection
# v3.1 (2026-10-26): review-v3 adds the task objective, every changed file with its line counts and patch code
#   (budget-filled), and a review whose diff was not frozen is a `review_diff_unavailable` gap (the production
#   reviewer read the code; a brief without it is not the same decision). cc-v3 renders the transcript tail in order
#   (every entry kind, budget-filled) and notes attached images. recovery-v3 / routing-v2: longer excerpts only.
TEMPLATES = {"review_recommendation": "review-v3", "recovery_resume_stage": "recovery-v3",
             "recovery_escalation": "recovery-v3", "failure_classification": "recovery-v3",
             "model_routing": "routing-v2", "cc_tool_category": "cc-v3", "cc_continue_vs_stop": "cc-v3"}
# Storage caps for evidence frozen at capture (review facts v2). The brief shows less (EXCERPTS/LIMITS above); these
# only bound what is kept, so a later brief template can show a different fixed excerpt of the same frozen evidence.
CAPTURE_CAPS = {"assertions": 5, "assertion_bytes": 1000, "output_tail_bytes": 1000, "diff_files": 50, "hunks": 10,
                "hunk_bytes": 200, "path_bytes": 300}
OVER_BUDGET = "brief_over_budget"


class BriefGap(Exception):
    """The raw state cannot support a brief: `reason` is a fixed code, `detail` a short explanation."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason, self.detail = reason, detail


def fingerprint(decision_class: str, budget_tokens: int) -> str:
    body = {"class": decision_class, "template": TEMPLATES.get(decision_class), "budget": budget_tokens,
            "excerpts": EXCERPTS, "limits": LIMITS, "count": COUNT_METHOD, "fill": BUDGET_FILL,
            "margin": BUDGET_MARGIN}
    digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()[:16]
    return f"brief:{TEMPLATES.get(decision_class, 'unknown')}:{budget_tokens}:{digest}"


def excerpt(text: Any, kind: str, *, tail: bool = False) -> str:
    """A fixed-length excerpt with the omitted byte count stated, on a UTF-8 character boundary."""
    if text is None:
        return "unknown"
    if not isinstance(text, str):
        text = json.dumps(text, sort_keys=True, default=str)
    text = " ".join(text.split())  # one line: whitespace collapsed
    limit = EXCERPTS[kind]
    data = text.encode()
    if len(data) <= limit:
        return text
    if tail:
        cut = data[-limit:].decode("utf-8", errors="ignore")
        return f"[{len(data) - len(cut.encode())} earlier bytes omitted] {cut}"
    cut = data[:limit].decode("utf-8", errors="ignore")
    return f"{cut} [+{len(data) - len(cut.encode())} bytes omitted]"


def block(text: str, kind: str) -> str:
    """Like `excerpt` (head, omitted bytes stated) but keeps line breaks: code stays readable."""
    limit = EXCERPTS[kind]
    data = text.encode()
    if len(data) <= limit:
        return text
    cut = data[:limit].decode("utf-8", errors="ignore")
    return f"{cut}\n[+{len(data) - len(cut.encode())} bytes of this hunk omitted]"


def fill(items: list[str], room: int, newest_first: bool = False) -> tuple[list[str], int]:
    """(kept items in their original order, number left out): items taken in order (or from the end when
    newest_first) while they fit in `room` bytes (each plus a newline), stopping at the first that does not."""
    order = list(reversed(items)) if newest_first else items
    kept: list[str] = []
    used = 0
    for item in order:
        size = len(item.encode()) + 1
        if used + size > room:
            break
        kept.append(item)
        used += size
    left = len(items) - len(kept)
    return (list(reversed(kept)) if newest_first else kept), left


# ----- raw state parsing ------------------------------------------------------------------------------------------------
_ARTIFACT = re.compile(r"\n\n=== ARTIFACT (.+?) ===\n")


def split_state(raw: str) -> tuple[Any, dict[str, str]]:
    """capture.freeze_inputs writes `json view` + `\\n\\n=== ARTIFACT name ===\\n` + text per artifact. The view's
    JSON cannot contain the delimiter (newlines are escaped), so the first one ends it."""
    first = _ARTIFACT.search(raw)
    view_text = raw if first is None else raw[:first.start()]
    try:
        view = json.loads(view_text)
    except ValueError as exc:
        raise BriefGap("malformed_state", f"the frozen view is not JSON ({exc.__class__.__name__})") from exc
    artifacts: dict[str, str] = {}
    if first is not None:
        marks = list(_ARTIFACT.finditer(raw, first.start()))
        for i, m in enumerate(marks):
            end = marks[i + 1].start() if i + 1 < len(marks) else len(raw)
            artifacts.setdefault(m.group(1), raw[m.end():end])
    return view, artifacts


def _json_values(text: str) -> list[Any]:
    """Consecutive JSON values in a text (the packet writes two arrays in one section)."""
    decoder, out, i = json.JSONDecoder(), [], 0
    while True:
        while i < len(text) and text[i].isspace():
            i += 1
        if i >= len(text) or text[i] not in "[{":
            return out
        try:
            value, i = decoder.raw_decode(text, i)
        except ValueError:
            return out
        out.append(value)


def _sections(packet: str) -> dict[str, str]:
    parts = re.split(r"(?m)^## (.+)$", packet)
    return {parts[i].strip(): parts[i + 1] for i in range(1, len(parts) - 1, 2)}


def _section(sections: dict[str, str], prefix: str) -> str | None:
    for title, body in sections.items():
        if title.startswith(prefix):
            return body
    return None


def diff_stat(patch: str) -> dict[str, int]:
    files = additions = deletions = 0
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            files += 1
        elif line.startswith("+") and not line.startswith("+++"):
            additions += 1
        elif line.startswith("-") and not line.startswith("---"):
            deletions += 1
    return {"files": files, "additions": additions, "deletions": deletions}


# ----- review_recommendation -------------------------------------------------------------------------------------------
REQUIREMENT_WORDS = {"pass": "PASS", "fail": "FAIL", "incomplete": "INCOMPLETE", "unknown": "UNKNOWN",
                     "awaiting": "AWAITING THIS REVIEW"}
AWAITING = "awaiting this review"
SETTLED = ("passed", "failed")


def requirement_status(statuses: Any, awaiting: set[str] | frozenset[str] = frozenset()) -> str:
    """pass only when every listed check passed; any failed check is fail; when every check that has not passed is one
    this review is itself asked to assess (or waits only on one), awaiting; anything else (not run, incomplete,
    pending, no checks listed, unreadable) is incomplete/unknown. Never a pass by default."""
    if not isinstance(statuses, dict) or not statuses:
        return "unknown"
    values = {k: str(v) for k, v in statuses.items()}
    if any(v == "failed" for v in values.values()):
        return "fail"
    if all(v == "passed" for v in values.values()):
        return "pass"
    if all(v == "passed" or k in awaiting for k, v in values.items()):
        return "awaiting"
    return "incomplete"


def _tail(text: Any, limit: int) -> str | None:
    if not isinstance(text, str) or not text.strip():
        return None
    data = redact(text)[0].encode("utf-8")
    return data[-limit:].decode("utf-8", errors="ignore") if len(data) > limit else data.decode("utf-8")


def failure_excerpts(result: Any) -> dict[str, Any]:
    """Bounded, redacted failure evidence of one verification result, as given to the reviewer (assertion results and
    stdout/stderr previews of the frozen result). Empty for a passed or absent result. Nothing is executed."""
    if not isinstance(result, dict) or result.get("status") == "passed":
        return {}
    failed = [a for a in result.get("assertion_results") or []
              if isinstance(a, dict) and a.get("outcome") in ("failed", "error")]
    caps = CAPTURE_CAPS
    return {"assertions": [{"test_id": str(a.get("test_id"))[:caps["path_bytes"]],
                            "message": redact(str(a.get("message") or ""))[0][:caps["assertion_bytes"]]}
                           for a in failed[:caps["assertions"]]],
            "assertions_total": len(failed),
            "stdout_tail": _tail(result.get("stdout_preview"), caps["output_tail_bytes"]),
            "stderr_tail": _tail(result.get("stderr_preview"), caps["output_tail_bytes"]),
            "output_truncated": result.get("output_truncated") if isinstance(result.get("output_truncated"), bool)
            else None}


def diff_summary(patch: str) -> dict[str, Any]:
    """Changed files with their hunk headers (`@@ ... @@ context`), bounded; counts of what was left out."""
    files: list[dict[str, Any]] = []
    caps = CAPTURE_CAPS
    total = 0
    current: dict[str, Any] | None = None
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            total += 1
            parts = line.split(" b/", 1)
            path = parts[1] if len(parts) == 2 else line[len("diff --git "):]
            current = {"path": redact(path)[0][:caps["path_bytes"]], "hunks": [], "hunks_total": 0}
            if len(files) < caps["diff_files"]:
                files.append(current)
        elif line.startswith("@@") and current is not None:
            current["hunks_total"] += 1
            if len(current["hunks"]) < caps["hunks"]:
                current["hunks"].append(redact(line)[0][:caps["hunk_bytes"]])
    return {"changed": files, "files_total": total}


def patch_files(patch: str) -> list[dict[str, Any]]:
    """Every file of a unified git diff, in diff order: path, added/deleted line counts, and its hunks as
    (header, body) with the body's lines kept verbatim."""
    files: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    hunk: list[str] | None = None
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            parts = line.split(" b/", 1)
            current = {"path": parts[1] if len(parts) == 2 else line[len("diff --git "):], "additions": 0,
                       "deletions": 0, "hunks": [], "binary": False}
            files.append(current)
            hunk = None
        elif current is None:
            continue
        elif line.startswith("@@"):
            hunk = [line]
            current["hunks"].append(hunk)
        elif hunk is not None and line[:1] in ("+", "-", " ", "\\"):
            hunk.append(line)
            if line.startswith("+"):
                current["additions"] += 1
            elif line.startswith("-"):
                current["deletions"] += 1
        elif line.startswith("Binary files "):
            current["binary"] = True
    return [{**f, "hunks": [(h[0], "\n".join(h[1:])) for h in f["hunks"]]} for f in files]


def _diff_section(patch: str, room: int) -> list[str]:
    """Changed files (all, up to LIMITS) with line counts, then patch hunks round-robin across files within `room`."""
    files = patch_files(patch)
    adds, dels = sum(f["additions"] for f in files), sum(f["deletions"] for f in files)
    lines = [f"Diff: {len(files)} files, +{adds} / -{dels} lines. Changed files:"]
    for f in files[:LIMITS["diff_files"]]:
        kind = "binary" if f["binary"] else f"+{f['additions']}/-{f['deletions']}, {len(f['hunks'])} hunks"
        lines.append(f"- {excerpt(f['path'], 'diff_path')} ({kind})")
    if len(files) > LIMITS["diff_files"]:
        lines.append(f"- and {len(files) - LIMITS['diff_files']} more changed files")
    hunks: list[str] = []
    depth = max((len(f["hunks"]) for f in files), default=0)
    for i in range(depth):
        for f in files:
            if i < len(f["hunks"]):
                header, body = f["hunks"][i]
                title = f"--- {excerpt(f['path'], 'diff_path')} {excerpt(header, 'diff_path')}"
                hunks.append(title + ("\n" + block(body, "hunk_body") if body else ""))
    room -= len("\n".join(lines).encode()) + 200
    kept, left = fill(hunks, max(0, room))
    lines.append(f"Patch excerpts ({len(kept)} of {len(hunks)} hunks shown; each file's first hunk, then each "
                 f"file's second, in diff order, as the brief budget allows; each hunk at most "
                 f"{EXCERPTS['hunk_body']} bytes):")
    lines += kept
    if left:
        lines.append(f"[{left} more hunks not shown]")
    return lines


def review_deferrals(specs: list[dict[str, Any]], own: set[str],
                     results: dict[str, dict[str, Any]]) -> tuple[set[str], set[str]]:
    """(awaiting, deferred) from contract metadata. `own` is what production asks THIS reviewer to assess
    (reviewing.expected_review_evidence). Awaiting: an own assessment not yet passed or failed. Deferred: a check with
    no executed result of its own (not run, or incomplete only because a prerequisite did not pass) whose every
    prerequisite has passed or is itself awaiting/deferred, at least one being so. A failed or missing executable
    prerequisite anywhere on a path keeps the check visible with its real cause; ids are never interpreted."""
    status = {s["id"]: (results.get(s["id"]) or {}).get("status", "not_run") for s in specs if "id" in s}
    awaiting = {sid for sid in own if status.get(sid, "not_run") not in SETTLED}
    deferred: set[str] = set()
    changed = True
    while changed:
        changed = False
        for spec in specs:
            sid = spec.get("id")
            if sid is None or sid in awaiting or sid in deferred:
                continue
            result = results.get(sid)
            own_result = result is not None and not (result.get("status") == "incomplete"
                                                     and result.get("failure_class") == "dependency_not_passed")
            deps = list(spec.get("depends_on") or [])
            if own_result or status[sid] in SETTLED or not deps:
                continue
            waiting = awaiting | deferred
            if all(status.get(d) == "passed" or d in waiting for d in deps) and any(d in waiting for d in deps):
                deferred.add(sid)
                changed = True
    return awaiting, deferred


_OWN_EVIDENCE = re.compile(r"(?m)^- review_evidence (\S+) \(")


def _legacy_awaiting(view: dict[str, Any], statuses: dict[str, str]) -> set[str]:
    """Own assessments of a pre-v3 capture, read from the evidence request the reviewer was given (production's
    expected_review_evidence output, frozen in the carry-over). Dependencies were not captured: nothing is deferred."""
    for item in view.get("carry_over") or []:
        if isinstance(item, str) and item.startswith("EVIDENCE YOU PRODUCE IN THIS REVIEW"):
            return {sid for sid in _OWN_EVIDENCE.findall(item) if statuses.get(sid, "not_run") not in SETTLED}
    return set()


def _artifact_json(artifacts: dict[str, str], name: str) -> Any:
    try:
        return json.loads(artifacts[name]) if name in artifacts else None
    except ValueError:
        return None


def review_facts(view: dict[str, Any], artifacts: dict[str, str]) -> dict[str, Any]:
    """Structured facts: the capture-time `brief_facts` when present (new captures), else parsed conservatively from
    the legacy evidence packet and artifacts. Unknown stays unknown. Facts before version 2 are enriched only from what
    the capture froze (its carry-over and artifacts), never from a path."""
    if isinstance(view.get("brief_facts"), dict):
        facts = dict(view["brief_facts"])
        if not isinstance(facts.get("requirements"), list):
            raise BriefGap("insufficient_review_evidence", "captured brief_facts carry no requirement list")
        if facts.get("version", 1) >= 2:
            return facts
    else:
        packet = view.get("evidence_packet")
        if not isinstance(packet, str):
            raise BriefGap("insufficient_review_evidence", "no evidence packet in the frozen view")
        sections = _sections(packet)
        outcome = _section(sections, "Required outcomes and controller verification status")
        values = _json_values(outcome or "")
        if not values or not isinstance(values[0], list):
            raise BriefGap("insufficient_review_evidence",
                           "the packet's requirement status section is missing or unreadable")
        facts = {"source": "legacy_packet", "role": view.get("role"), "purpose": view.get("purpose"),
                 "repair_round": None}
        facts["requirements"] = [{"id": r.get("id"), "criticality": r.get("criticality"),
                                  "behavior": r.get("behavior"), "verification_status": r.get("verification_status")}
                                 for r in values[0] if isinstance(r, dict)]
        facts["checks"] = ([{"id": c.get("verification_id"), "status": c.get("status"),
                             "failure_class": c.get("failure_class"), "detail": c.get("detail"),
                             "failed": c.get("failed")} for c in values[1] if isinstance(c, dict)]
                           if len(values) > 1 and isinstance(values[1], list) else None)
        findings = _json_values(_section(sections, "Outstanding findings from prior review") or "")
        facts["findings"] = ([{"id": f.get("id"), "severity": f.get("severity"), "kind": f.get("kind"),
                               "corrective_action": f.get("corrective_action")} for f in findings[0]
                              if isinstance(f, dict)] if findings and isinstance(findings[0], list) else None)
        facts["diff"] = diff_stat(artifacts["diff.patch"]) if "diff.patch" in artifacts else None
        builder = _json_values(_section(sections, "Builder deviations and unresolved claims") or "")
        facts["builder_status"] = builder[0].get("status") if builder and isinstance(builder[0], dict) else None
        request = view.get("review_request") if isinstance(view.get("review_request"), dict) else {}
        direction = request.get("recovery_direction")
        facts["recovery_direction"] = direction.get("approach") if isinstance(direction, dict) else None
        facts["correction"] = bool(request.get("correction"))
        facts["routine_recommendation"] = None
        for item in view.get("carry_over") or []:
            if isinstance(item, str) and item.startswith("ROUTINE REVIEWER OUTPUT"):
                body = _json_values(item.split("\n", 1)[1] if "\n" in item else "")
                if body and isinstance(body[0], dict) and isinstance(body[0].get("recommendation"), str):
                    facts["routine_recommendation"] = body[0]["recommendation"]
    # pre-v2 facts (capture version 1 or the legacy packet): enrich from the frozen carry-over and artifacts only
    statuses: dict[str, str] = {}
    for r in facts["requirements"]:
        if isinstance(r, dict) and isinstance(r.get("verification_status"), dict):
            statuses.update({str(k): str(v) for k, v in r["verification_status"].items()})
    for c in facts.get("checks") or []:
        if isinstance(c, dict) and c.get("id") is not None:
            statuses[str(c["id"])] = str(c.get("status"))
            c.update(failure_excerpts(_artifact_json(artifacts, f"verification/{c['id']}.json")))
    facts["awaiting_this_review"] = sorted(_legacy_awaiting(view, statuses))
    facts["dependency_metadata"] = "not captured (legacy): checks are shown as recorded"
    if "diff.patch" in artifacts:
        facts["diff_files"] = diff_summary(artifacts["diff.patch"])
    return facts


def _check_lines(c: dict[str, Any], show_excerpt: bool) -> list[str]:
    failed = c.get("failed") if isinstance(c.get("failed"), list) else []
    shown, cap = failed[:LIMITS["failed_tests"]], LIMITS["failed_tests"]
    more = f" +{len(failed) - cap} more" if len(failed) > cap else ""
    tests = f" [failed tests: {', '.join(str(t) for t in shown)}{more}]" if failed else ""
    lines = [f"- {c.get('id')} {c.get('status')} ({c.get('failure_class') or 'no class'}): "
             f"{excerpt(c.get('detail'), 'diagnostic')}{tests}"]
    if not show_excerpt:
        return lines
    assertions = [a for a in c.get("assertions") or [] if isinstance(a, dict)]
    for a in assertions[:LIMITS["assertions"]]:
        lines.append(f"  {c.get('id')} assertion {excerpt(a.get('test_id'), 'test_id')}: "
                     f"{excerpt(a.get('message'), 'assertion')}")
    total = c.get("assertions_total") if isinstance(c.get("assertions_total"), int) else len(assertions)
    if total > min(len(assertions), LIMITS["assertions"]):
        lines.append(f"  {c.get('id')}: {total - min(len(assertions), LIMITS['assertions'])} more failed assertions")
    if not any(a.get("message") for a in assertions):
        for stream in ("stdout_tail", "stderr_tail"):
            if c.get(stream):
                lines.append(f"  {c.get('id')} {stream.split('_')[0]} (tail): "
                             f"{excerpt(c[stream], 'output_tail', tail=True)}")
    return lines


def _review_text(facts: dict[str, Any], objective: str | None = None) -> str:
    awaiting = set(facts.get("awaiting_this_review") or [])
    deferred = set(facts.get("deferred_to_this_review") or [])
    waiting = awaiting | deferred
    lines = ["REVIEW BRIEF: controller facts captured before this review (not the reviewer's answer).",
             f"Reviewer role: {facts.get('role') or 'unknown'}; purpose: {facts.get('purpose') or 'unknown'}.",
             f"Task objective: {excerpt(objective, 'objective') if objective else 'unknown'}",
             f"Repair round: {facts['repair_round'] if isinstance(facts.get('repair_round'), int) else 'unknown'}.",
             "Requirements (status from controller checks; PASS means its checks passed, not that semantic "
             "compliance is proven; a check awaiting this review is the judgement this reviewer is asked to make, "
             "not missing evidence):"]
    for r in facts["requirements"]:
        checks = r.get("verification_status")
        status = requirement_status(checks, waiting)
        if isinstance(checks, dict) and checks:
            open_checks = [f"{k}={AWAITING if k in waiting else v}" for k, v in sorted(checks.items())
                           if v != "passed"]
            passed = len(checks) - len(open_checks)
            listed = (f"{passed} of {len(checks)} checks passed"
                      + (f"; not passed: {', '.join(open_checks)}" if open_checks else ""))
        else:
            listed = "no checks listed"
        lines.append(f"- {r.get('id')} [{r.get('criticality') or 'unknown'}] {REQUIREMENT_WORDS[status]} ({listed}): "
                     f"{excerpt(r.get('behavior'), 'behavior')}")
    if waiting:
        lines.append("Awaiting this review's own assessment: " + ", ".join(sorted(awaiting))
                     + (f"; waiting only on it: {', '.join(sorted(deferred))}" if deferred else "") + ".")
    if facts.get("dependency_metadata"):
        lines.append(f"Check dependencies: {facts['dependency_metadata']}.")
    checks = facts.get("checks")
    if checks is None:
        lines.append("Checks: unknown (not recorded).")
    else:
        bad = [c for c in sorted(checks, key=lambda c: str(c.get("id")))
               if c.get("status") != "passed" and c.get("id") not in waiting]
        passed = sorted(str(c.get("id")) for c in checks if c.get("status") == "passed")
        lines.append(f"Checks passed: {', '.join(passed) if passed else 'none'}.")
        lines.append("Checks failed or incomplete:" + ("" if bad else " none."))
        with_evidence = 0
        for c in bad:
            show = with_evidence < LIMITS["excerpt_checks"] and bool(
                c.get("assertions") or c.get("stdout_tail") or c.get("stderr_tail"))
            with_evidence += show
            lines += _check_lines(c, show)
        if bad and not any("assertions" in c or "stdout_tail" in c for c in bad):
            lines.append("Failure output: unknown (not captured).")
    findings = facts.get("findings")
    if findings is None:
        lines.append("Open findings from earlier reviews: unknown.")
    else:
        lines.append(f"Open findings from earlier reviews: {len(findings)}" + (":" if findings else "."))
        for f in sorted(findings, key=lambda f: str(f.get("id"))):
            lines.append(f"- {f.get('id')} {f.get('severity') or 'unknown'} {f.get('kind') or ''}: "
                         f"{excerpt(f.get('corrective_action'), 'finding')}")
    if facts.get("builder_status"):
        lines.append(f"Builder report status (a claim, not evidence): {facts['builder_status']}.")
    if facts.get("routine_recommendation"):
        lines.append(f"Routine reviewer's earlier recommendation (a claim): {facts['routine_recommendation']}.")
    if facts.get("recovery_direction"):
        lines.append(f"Recovery direction for this review: {excerpt(facts['recovery_direction'], 'direction')}")
    if facts.get("correction"):
        lines.append("This call corrects an earlier output that controller validation rejected.")
    return "\n".join(lines)


def _objective(view: dict[str, Any]) -> str | None:
    packet = view.get("evidence_packet")
    if not isinstance(packet, str):
        return None
    body = _section(_sections(packet), "Task / original objective")
    return body.strip() if isinstance(body, str) and body.strip() else None


def _review(raw: str, budget: int) -> str:
    view, artifacts = split_state(raw)
    if not isinstance(view, dict):
        raise BriefGap("malformed_state", "the frozen view is not an object")
    facts = review_facts(view, artifacts)
    if "diff.patch" not in artifacts:
        raise BriefGap(DIFF_UNAVAILABLE, "the candidate diff was not frozen at capture; the production reviewer read "
                                         "the code, so a brief without it is not the same decision")
    head = _review_text(facts, _objective(view))
    room = budget - len(head.encode()) - BUDGET_MARGIN
    return head + "\n" + "\n".join(_diff_section(artifacts["diff.patch"], room))


# ----- recovery nodes --------------------------------------------------------------------------------------------------
def _incident(view: dict[str, Any]) -> dict[str, Any]:
    packet = view.get("incident_packet")
    if not isinstance(packet, str):
        raise BriefGap("insufficient_incident_evidence", "no incident packet in the frozen view")
    body = packet.split("\n", 1)[1] if packet.startswith("INCIDENT PACKET") and "\n" in packet else packet
    try:
        data = json.loads(body)
    except ValueError as exc:
        raise BriefGap("malformed_state", "the incident packet is not JSON") from exc
    if not isinstance(data, dict) or not isinstance(data.get("incident"), dict):
        raise BriefGap("insufficient_incident_evidence", "the incident packet has no incident section")
    return data


def _recovery(raw: str, budget: int = 0) -> str:
    view, _ = split_state(raw)
    if not isinstance(view, dict):
        raise BriefGap("malformed_state", "the frozen view is not an object")
    data = _incident(view)
    inc, task = data["incident"], data.get("task") if isinstance(data.get("task"), dict) else {}
    failures = [f for f in data.get("failures") or [] if isinstance(f, dict)]
    stage = task.get("state_before_recovery") or (failures[0].get("stage") if failures else None)
    lines = ["RECOVERY BRIEF: incident facts captured before this decision (not the decision itself).",
             f"Role: {view.get('role') or 'unknown'}."]
    if "cycle" in view:
        lines.append(f"Directed recovery cycle {view.get('cycle')} (max failed cycles {view.get('max_cycles')}).")
    if "micro_repairs_used" in view:
        lines.append(f"Micro-repairs used: {view.get('micro_repairs_used')} of {view.get('micro_repair_limit')}.")
    lines += [f"Failed stage: {stage or 'unknown'}.",
              f"Failure kind: {inc.get('kind') or 'unknown'} (component {inc.get('component') or 'unknown'}, owner "
              f"{inc.get('owner') or 'unknown'}); failed cycles {inc.get('failed_cycles')}, escalation round "
              f"{inc.get('escalation_round')}.",
              f"Success minimum: {', '.join(str(s) for s in inc.get('success_minimum') or []) or 'none'}.",
              f"Recent failures (newest first, {min(len(failures), LIMITS['failures'])} of {len(failures)}):"]
    for f in failures[:LIMITS["failures"]]:
        detail = f.get("detail_excerpt")
        lines.append(f"- {f.get('stage') or 'unknown'} {f.get('kind') or ''}: {excerpt(f.get('cause'), 'diagnostic')}"
                     + (f" | detail: {excerpt(detail, 'diagnostic')}" if detail else ""))
    history = data.get("history") if isinstance(data.get("history"), dict) else {}
    cycles = [c for c in history.get("cycles") or [] if isinstance(c, dict)]
    lines.append(f"Earlier recovery cycles: {len(cycles)}" + (":" if cycles else "."))
    for c in cycles[-LIMITS["cycles"]:]:
        kinds = [a[0] if isinstance(a, list) and a else a.get("kind") if isinstance(a, dict) else str(a)
                 for a in c.get("actions") or []]
        outcome = c.get("outcome")
        lines.append(f"- cycle {c.get('cycle')} {c.get('status') or 'unknown'}: {excerpt(c.get('approach'), 'approach')}"
                     f" (actions: {', '.join(str(k) for k in kinds) or 'none'})"
                     + (f" | outcome: {excerpt(outcome, 'outcome')}" if outcome else ""))
    repairs = [m for m in history.get("micro_repairs") or [] if isinstance(m, dict)]
    lines.append(f"Micro-repairs attempted: {len(repairs)}" + (":" if repairs else "."))
    for m in repairs[-LIMITS["micro_repairs"]:]:
        result = m.get("result")
        lines.append(f"- {m.get('kind') or 'unknown'} {m.get('status') or 'unknown'}"
                     + (f": {excerpt(result, 'repair_result')}" if result else ""))
    evidence = data.get("evidence") if isinstance(data.get("evidence"), dict) else {}
    checks = evidence.get("checks") if isinstance(evidence.get("checks"), dict) else None
    if checks is None:
        lines.append("Checks on the current candidate: unknown.")
    else:
        passed = sorted(k for k, v in checks.items() if isinstance(v, dict) and v.get("status") == "passed")
        lines.append(f"Already verified (passed): {', '.join(passed) if passed else 'none'}.")
        for k in sorted(k for k in checks if k not in passed):
            v = checks[k] if isinstance(checks[k], dict) else {}
            lines.append(f"- {k} {v.get('status') or 'unknown'} ({v.get('failure_class') or 'no class'}): "
                         f"{excerpt(v.get('detail'), 'diagnostic')}")
    findings = [f for f in evidence.get("open_findings") or [] if isinstance(f, dict)]
    lines.append(f"Open findings: {len(findings)}" + (":" if findings else "."))
    for f in sorted(findings, key=lambda f: str(f.get("id"))):
        lines.append(f"- {f.get('id')} {f.get('severity') or 'unknown'}: "
                     f"{excerpt(f.get('action') or f.get('corrective_action') or f.get('summary'), 'finding')}")
    actions = data.get("available_actions") if isinstance(data.get("available_actions"), dict) else {}
    unavailable = [f"{k} ({excerpt(v, 'reason_detail')})" for k, v in sorted(actions.items())
                   if isinstance(v, str) and v != "available"]
    lines.append(f"Unavailable recovery actions: {'; '.join(unavailable) if unavailable else 'none'}.")
    cap = data.get("reserved_capacity") if isinstance(data.get("reserved_capacity"), dict) else None
    if cap:
        lines.append(f"Reserved capacity: calls {cap.get('reserve_calls_used')}/{cap.get('reserve_calls_limit')}, "
                     f"active seconds {cap.get('active_seconds')}/{cap.get('active_limit')}.")
    guidance = data.get("user_guidance")
    if guidance:
        lines.append(f"User guidance: {excerpt(guidance, 'guidance')}")
    return "\n".join(lines)


# ----- model_routing ---------------------------------------------------------------------------------------------------
def _routing(raw: str, budget: int = 0) -> str:
    view, _ = split_state(raw)
    if not isinstance(view, dict) or not isinstance(view.get("assessment"), dict):
        raise BriefGap("missing_routing_operands", "no assessment in the frozen view")
    reasons = view["assessment"].get("mandatory_reasons")
    first = view.get("routine_review_before_mandatory_astra")
    if not isinstance(reasons, list) or not isinstance(first, bool):
        raise BriefGap("missing_routing_operands", "mandatory_reasons must be a list and "
                                                   "routine_review_before_mandatory_astra a boolean")
    tags = view["assessment"].get("risk_tags")
    lines = ["ROUTING BRIEF: the router's two inputs, captured before routing.",
             f"Mandatory Astra reasons present: {'yes' if reasons else 'no'} ({len(reasons)}).",
             f"Policy flag routine_review_before_mandatory_astra: {'true' if first else 'false'}.",
             "Rule: Astra review directly only when mandatory reasons are present AND the flag is false; when the "
             "flag is true the routine reviewer goes first even with mandatory reasons.",
             f"Task class: {view['assessment'].get('task_class') or 'unknown'}; risk tags: "
             f"{', '.join(str(t) for t in tags) if isinstance(tags, list) and tags else 'none'}."]
    for r in reasons[:LIMITS["reasons"]]:
        if isinstance(r, dict):
            lines.append(f"- reason {r.get('code')}: {excerpt(r.get('detail'), 'reason_detail')} ({r.get('source')})")
    if len(reasons) > LIMITS["reasons"]:
        lines.append(f"- and {len(reasons) - LIMITS['reasons']} more reasons")
    return "\n".join(lines)


# ----- Claude Code nodes -----------------------------------------------------------------------------------------------
def _tool_input(value: Any) -> Any:
    """A tool input as `key=value` pairs when it is a JSON object (the hook stores it as JSON text), else as is."""
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return value
        value = parsed
    if isinstance(value, dict):
        return " ".join(f"{k}={v if isinstance(v, str) else json.dumps(v, sort_keys=True, default=str)}"
                        for k, v in value.items())
    return value


def _cc_entry(entry: dict[str, Any]) -> tuple[str | None, str]:
    """(rendered line, what it is) of one stored entry; None when it shows nothing."""
    role = entry.get("role")
    parts: list[str] = []
    what = "nothing"
    for b in entry.get("blocks") or []:
        if not isinstance(b, dict):
            continue
        if isinstance(b.get("text"), str) and b["text"].strip():
            parts.append(f"[{role}] {excerpt(b['text'], 'cc_text')}")
            what = "the user's message" if role == "user" else "an assistant message"
        elif "tool_use" in b:
            parts.append(f"[assistant calls {excerpt(b.get('tool_use'), 'diff_path')}] "
                         f"{excerpt(_tool_input(b.get('input')), 'cc_tool_input')}")
            what = "an assistant tool call"
        elif "tool_result" in b:
            parts.append(f"[tool result{', error' if b.get('is_error') is True else ''}] "
                         f"{excerpt(b.get('tool_result'), 'cc_tool_result')}")
            what = "a tool result"
    return ("\n".join(parts) if parts else None), what


def _cc(raw: str, budget: int) -> str:
    from .eligibility import cc_view_gap

    gap = cc_view_gap(raw)
    if gap is not None:  # malformed or empty view, or the request is not provably in it: never shown, never scored
        raise BriefGap(*gap)
    view = json.loads(raw)
    entries = [e for e in view["entries"] if isinstance(e, dict)]
    rendered: list[str] = []
    ending = "nothing"
    last_user = None
    for entry in entries:
        line, what = _cc_entry(entry)
        if line is None:
            continue
        rendered.append(line)
        ending = what
        if entry.get("role") == "user":
            texts = [b["text"] for b in entry.get("blocks") or []
                     if isinstance(b, dict) and isinstance(b.get("text"), str) and b["text"].strip()]
            last_user = "\n".join(texts) if texts else last_user
    pinned = view.get("latest_request")
    if isinstance(pinned, dict):  # v2 projection (or a proven recovery): the latest pre-decision request, pinned
        omitted = pinned.get("omitted_bytes") if isinstance(pinned.get("omitted_bytes"), int) else 0
        images = pinned.get("images") if isinstance(pinned.get("images"), int) else 0
        request_line = (f"The user's latest request (before this point): {excerpt(pinned.get('text'), 'cc_user')}"
                        + (f" [+{omitted} bytes omitted]" if omitted else "")
                        + (f" [{images} attached image(s), not shown]" if images else ""))
    else:  # v1 view: the latest user text among its stored entries (checked present by cc_view_gap)
        request_line = f"The user's latest request (visible in the tail): {excerpt(last_user, 'cc_user')}"
    head = ["CLAUDE CODE BRIEF: the transcript tail that ends just before the assistant's next step.", request_line]
    tail = [f"The view ends with {ending}."]
    room = budget - len("\n".join(head + tail).encode()) - BUDGET_MARGIN - 200
    kept, left = fill(rendered, max(0, room), newest_first=True)
    body = [f"Transcript ({len(kept)} of {len(rendered)} visible entries shown, oldest first"
            + (f"; {left} older entries not shown for the brief budget" if left else "")
            + "; entries before the stored tail are not visible):"] + kept
    return "\n".join(head + body + tail)


EXTRACTORS: dict[str, Callable[[str, int], str]] = {
    "review_recommendation": _review, "recovery_resume_stage": _recovery, "recovery_escalation": _recovery,
    "failure_classification": _recovery, "model_routing": _routing, "cc_tool_category": _cc,
    "cc_continue_vs_stop": _cc}


def render_brief(decision_class: str, raw_state: str, *, budget_tokens: int = 3000) -> dict[str, Any]:
    """`status` ok with the brief text, or gap with an empty text and a fixed `reason` (`brief_over_budget` when the
    selected facts exceed the budget; another code when the raw state cannot support a brief)."""
    fp = fingerprint(decision_class, budget_tokens)
    extractor = EXTRACTORS.get(decision_class)
    if extractor is None:
        return {"status": "gap", "text": "", "fingerprint": fp, "reason": "unknown_decision_class", "detail": "",
                "bytes": 0}
    try:
        text = extractor(raw_state if isinstance(raw_state, str) else "", budget_tokens)
    except BriefGap as gap:
        return {"status": "gap", "text": "", "fingerprint": fp, "reason": gap.reason, "detail": gap.detail,
                "bytes": 0}
    except (KeyError, TypeError, AttributeError, ValueError) as exc:  # an unexpected shape: a gap, never raw
        return {"status": "gap", "text": "", "fingerprint": fp, "reason": "malformed_state",
                "detail": type(exc).__name__, "bytes": 0}
    text = redact(text)[0]
    size = len(text.encode())
    if size > budget_tokens:
        return {"status": "gap", "text": "", "fingerprint": fp, "reason": OVER_BUDGET,
                "detail": f"selected facts need {size} bytes; budget {budget_tokens}", "bytes": size}
    return {"status": "ok", "text": text, "fingerprint": fp, "reason": "", "detail": "", "bytes": size}
