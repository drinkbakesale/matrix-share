"""Observed-action labels for the Claude Code nodes: a conservative, functional Bash classifier and versioned label
policies (shadow v3).

`cc_tool_category` labels what Claude was seen to do. Until v3 every Bash call was `run_command` (or `run_tests`), but
in these sessions Bash is the usual way files are read (`sed -n`, `cat`, `grep`, `git log`, ...), while the offered
actions describe what a step does. `classify_bash` therefore labels a Bash command by function:

  read_search  every command of the line is a supported read-only form (grammar below), optionally after `cd DIR`
  run_tests    a recognized test invocation, other segments being `cd DIR` or read-only forms (a test piped to tail)
  run_command  everything else, including anything not provably read-only: unknown programs, scripts, installers,
               writers, unparseable or over-long text, and any line mixing a destructive command with a test

Supported grammar (parsed with shlex, posix, punctuation aware; nothing is executed or evaluated):
  line       := segment ((`&&` | `||` | `;` | `|` | newline) segment)*
  segment    := `cd` [DIR] | READ | TEST
  READ       := cat ARGS | head ARGS | tail ARGS | wc ARGS | ls ARGS | grep ARGS
              | rg ARGS (no --pre, --hostname-bin or --search-zip, separate or =VALUE; no -z in a short cluster)
              | sed (-n|--quiet|--silent) [-E|-r] [-e] PRINT-SCRIPT FILES   PRINT-SCRIPT: [ADDR[,ADDR]][!]p (`;`-joined)
              | find ARGS (no -delete -exec -execdir -ok -okdir -fprint -fprint0 -fprintf -fls)
              | git [-C DIR] [--no-pager] (log|show|diff|status) ARGS (no --output, --ext-diff, --textconv)
              | sqlite3 -readonly [display flags] DB 'SELECT ...'   (one SELECT; no dot command, writefile, edit,
                load_extension; no other statement)
  redirects  only `< FILE`, `2>&1`, and output to exactly /dev/null
Refused anywhere: `$` expansion or `$(...)`, backquotes, `<(...)`/`>(...)`, heredocs, subshells, background `&`, a
variable assignment before a read command, unterminated quotes, more than MAX_COMMAND_BYTES. This is classification
of ordinary command semantics, not a sandbox proof: an aliased or modified executable, or git configuration, could
make a "read" write. When in doubt the answer is run_command.

Label policies are versioned per class (LABEL_VERSIONS). A label recorded before v3 has no version and is reported as
LEGACY_LABEL, never assumed to be the current policy. Relabeling (`relabel`) never edits the captured row: it records a
new (decision, label version) row in `label_revisions`, only when stored evidence proves the label.
"""

from __future__ import annotations

import json
import os
import re
import shlex
from typing import Any

from .store import redact

LABEL_VERSIONS = {"cc_tool_category": "cc-tool-label-v2", "cc_continue_vs_stop": "cc-turn-label-v2"}
CONTROLLER_LABEL = "controller-choice"  # controller nodes: the label is production's own recorded choice (unversioned)
LEGACY_LABEL = "legacy-unversioned"      # a Claude Code label captured before label versions existed
MAX_COMMAND_BYTES = 16 * 1024            # classify at most this much; longer text is run_command (not provable)
EVIDENCE_COMMAND_BYTES = 4096            # redacted command bytes kept as relabel evidence
EVIDENCE_SCHEMA = 1

READ_SEARCH = {"Read", "Glob", "Grep", "LS", "NotebookRead"}
EDIT_WRITE = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
CATEGORY_BY_TOOL = {**dict.fromkeys(READ_SEARCH, "read_search"), **dict.fromkeys(EDIT_WRITE, "edit_write"),
                    "AskUserQuestion": "ask_user", "Agent": "delegate_agent", "Task": "delegate_agent",
                    "WebSearch": "web", "WebFetch": "web"}

# ----- test invocations (unchanged recognition, shared with PostToolUse observation) ---------------------------------
_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_PYTHON = re.compile(r"^python(\d+(\.\d+)*)?$")
_WRAPPERS = {"time", "env", "nice", "nohup", "command"}
_RUNNERS = {("uv", "run"), ("poetry", "run"), ("pipenv", "run"), ("hatch", "run"), ("pdm", "run")}


def test_segment(words: list[str]) -> bool:
    while words:
        if _ASSIGN.match(words[0]) or words[0] in _WRAPPERS:
            words = words[1:]
        elif len(words) >= 2 and (words[0], words[1]) in _RUNNERS:
            words = words[2:]
        else:
            break
    if not words:
        return False
    cmd, rest = os.path.basename(words[0]), words[1:]
    if cmd in {"pytest", "py.test"}:
        return True
    if _PYTHON.match(cmd) and rest[:1] == ["-m"] and rest[1:2] in (["pytest"], ["unittest"]):
        return True
    if cmd in {"npm", "pnpm", "yarn"} and (rest[:1] == ["test"] or rest[:2] == ["run", "test"]):
        return True
    return cmd in {"go", "cargo"} and rest[:1] == ["test"]


# ----- lexical safety ---------------------------------------------------------------------------------------------------
def _unsafe_text(command: str) -> str | None:
    """A reason when the text has expansion, substitution, process substitution or a heredoc outside single quotes,
    or an unterminated quote; None when none is present."""
    single = double = False
    i, n = 0, len(command)
    while i < n:
        c = command[i]
        if single:
            single = c != "'"
        elif c == "\\":
            i += 1  # the escaped character is literal
        elif c == "'" and not double:
            single = True
        elif c == '"':
            double = not double
        elif c in "$`":
            return "expansion_or_substitution"
        elif not double and c in "<>" and command[i + 1:i + 2] == "(":
            return "process_substitution"
        elif not double and command.startswith("<<", i):
            return "heredoc"
        i += 1
    return "unterminated_quote" if single or double else None


_SEPARATORS = {"&&", "||", ";", "|"}
_DEVNULL_REDIRECTS = {">", "1>", "2>", "&>", ">>", "2>>"}


def _segments(command: str) -> list[list[str]] | str:
    """The command's segments (word lists) or a refusal reason."""
    segments: list[list[str]] = []
    for line in command.splitlines() or [""]:
        try:
            lexer = shlex.shlex(line, posix=True, punctuation_chars=True)
            lexer.whitespace_split = True
            tokens = list(lexer)
        except ValueError:
            return "unparseable"
        current: list[str] = []
        i = 0
        while i < len(tokens):
            token = tokens[i]
            if token and set(token) <= set("();<>|&"):
                if token in _SEPARATORS:
                    segments.append(current)
                    current = []
                elif token == "<" and i + 1 < len(tokens):
                    current.append("<" + tokens[i + 1])  # input file: a read, kept as a marked argument
                    i += 1
                elif token in (">&", "2>&") and i + 1 < len(tokens) and tokens[i + 1] in ("1", "2"):
                    i += 1  # 2>&1: stream duplication, writes nothing
                elif token in (">", ">>", "&>") and i + 1 < len(tokens) and tokens[i + 1] == "/dev/null":
                    if current and current[-1] in ("1", "2"):
                        current.pop()  # the fd number of `2>/dev/null` (as an argument it would only be read)
                    i += 1
                else:
                    return "redirect_or_control_operator"
            else:
                current.append(token)
            i += 1
        segments.append(current)
    if any(not s for s in segments):
        return "empty_segment"
    return segments


# ----- read-only forms --------------------------------------------------------------------------------------------------
_SED_ADDR = r"(?:\d+|\$|/(?:[^/\\\n]|\\.)*/)"
_SED_PRINT = re.compile(rf"^\s*(?:{_SED_ADDR}(?:\s*,\s*{_SED_ADDR})?)?\s*!?\s*p\s*$")
_FIND_ACTIONS = {"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"}
_GIT_READ = {"log", "show", "diff", "status"}
_GIT_WRITERS = ("--output", "--ext-diff", "--textconv")
_SQLITE_DISPLAY = {"-readonly", "-header", "-noheader", "-column", "-csv", "-json", "-line", "-list", "-box",
                   "-table", "-markdown"}
_SQL_FORBIDDEN = re.compile(r"(?i)\b(insert|update|delete|drop|alter|create|attach|detach|replace|vacuum|reindex|"
                            r"pragma|writefile|edit|load_extension|begin|commit|rollback|savepoint|release)\b")
_SIMPLE_READERS = {"cat", "head", "tail", "wc", "ls", "grep"}
# rg options that make rg run another program: a preprocessor, the hyperlink hostname program, and decompressors.
_RG_EXEC_LONG = ("--pre", "--hostname-bin", "--search-zip")


def _rg_read(args: list[str]) -> bool:
    """rg is a read unless an option runs a program: --pre, --hostname-bin, --search-zip in separate-value or =VALUE
    form, or -z inside any short-option cluster. Conservative: a `z` in a cluster that is really a short option's value
    (e.g. `-tzip`) is also refused."""
    for a in args:
        if any(a == opt or a.startswith(opt + "=") for opt in _RG_EXEC_LONG):
            return False
        if a.startswith("-") and not a.startswith("--") and "z" in a[1:]:
            return False
    return True


def _sed_read(args: list[str]) -> bool:
    quiet, scripts, files, i = False, [], [], 0
    while i < len(args):
        a = args[i]
        if a in ("-n", "--quiet", "--silent"):
            quiet = True
        elif a in ("-E", "-r", "--regexp-extended"):
            pass
        elif a == "-e" and i + 1 < len(args):
            scripts.append(args[i + 1])
            i += 1
        elif a.startswith("-") and a != "-":
            return False  # -i, --in-place, -f FILE, -s, ... are not proven read-only here
        elif not scripts and not files:
            scripts.append(a)
        else:
            files.append(a)
        i += 1
    if not quiet or not scripts:
        return False
    return all(part.strip() and _SED_PRINT.match(part) for s in scripts for part in s.split(";") if part.strip()) \
        and all(any(p.strip() for p in s.split(";")) for s in scripts)


def _git_read(args: list[str]) -> bool:
    i = 0
    while i < len(args) and args[i].startswith("-"):
        if args[i] == "-C" and i + 1 < len(args):
            i += 2
        elif args[i] in ("--no-pager", "--no-optional-locks"):
            i += 1
        else:
            return False  # -c key=value can run programs; other global options are not proven read-only
    if i >= len(args) or args[i] not in _GIT_READ:
        return False
    return not any(a.startswith(_GIT_WRITERS) for a in args[i + 1:])


def _sqlite_read(args: list[str]) -> bool:
    if "-readonly" not in args:
        return False
    rest = [a for a in args if a not in _SQLITE_DISPLAY]
    if any(a.startswith("-") for a in rest) or len(rest) != 2:
        return False  # exactly a database and one SQL argument (no stdin script, no other option)
    sql = rest[1].strip()
    if sql.startswith("."):
        return False
    body = sql[:-1].rstrip() if sql.endswith(";") else sql
    if ";" in body or not re.match(r"(?i)^(select|with)\b", body) or _SQL_FORBIDDEN.search(body):
        return False
    return True


def _segment_kind(words: list[str]) -> str:
    """cd | read | test | other."""
    if test_segment(list(words)):
        return "test"
    cmd, args = words[0], words[1:]
    if _ASSIGN.match(cmd):
        return "other"
    if cmd == "cd":
        return "cd" if len(args) <= 1 else "other"
    name = os.path.basename(cmd) if "/" not in cmd else ""  # a path to a program is not a known reader
    if name in _SIMPLE_READERS:
        return "read"
    if name == "rg":
        return "read" if _rg_read(args) else "other"
    if name == "sed":
        return "read" if _sed_read(args) else "other"
    if name == "find":
        return "other" if any(a in _FIND_ACTIONS for a in args) else "read"
    if name == "git":
        return "read" if _git_read(args) else "other"
    if name == "sqlite3":
        return "read" if _sqlite_read(args) else "other"
    return "other"


def classify_bash(command: Any) -> tuple[str, str]:
    """(category, basis). Never executes or evaluates anything."""
    if not isinstance(command, str) or not command.strip():
        return "run_command", "no_command"
    if len(command.encode("utf-8", errors="replace")) > MAX_COMMAND_BYTES:
        return "run_command", "over_length"
    unsafe = _unsafe_text(command)
    if unsafe:
        return "run_command", unsafe
    segments = _segments(command)
    if isinstance(segments, str):
        return "run_command", segments
    kinds = [_segment_kind(s) for s in segments]
    if "other" in kinds:
        return "run_command", "not_read_only"
    if "test" in kinds:
        return "run_tests", "test_invocation"
    if "read" in kinds:
        return "read_search", "read_only_forms"
    return "run_command", "no_read_segment"


def tool_category(tool_name: Any, tool_input: Any) -> str:
    name = tool_name if isinstance(tool_name, str) else ""
    if name == "Bash":
        command = tool_input.get("command") if isinstance(tool_input, dict) else None
        return classify_bash(command)[0]
    return CATEGORY_BY_TOOL.get(name, "other")


# ----- relabel evidence -------------------------------------------------------------------------------------------------
def observation(tool_name: Any, tool_input: Any) -> dict[str, Any]:
    """Bounded, redacted evidence of the observed action, stored OUTSIDE every model-visible state. A raw non-Bash
    tool name is never stored (any MCP name could be a secret): only its normalized category."""
    name = tool_name if isinstance(tool_name, str) else ""
    if name != "Bash":
        return {"schema": EVIDENCE_SCHEMA, "tool": "non_bash", "category": CATEGORY_BY_TOOL.get(name, "other")}
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(command, str):
        return {"schema": EVIDENCE_SCHEMA, "tool": "bash", "command": None, "truncated": False, "redactions": 0,
                "command_bytes": 0}
    data = command.encode("utf-8", errors="replace")
    text, redactions = redact(command[:EVIDENCE_COMMAND_BYTES + 512])
    cut = text.encode("utf-8")[:EVIDENCE_COMMAND_BYTES].decode("utf-8", errors="ignore")
    return {"schema": EVIDENCE_SCHEMA, "tool": "bash", "command": cut, "command_bytes": len(data),
            "truncated": len(data) > EVIDENCE_COMMAND_BYTES or cut != text, "redactions": redactions}


def label_from_evidence(evidence: Any) -> tuple[str | None, str]:
    """(category or None, basis/reason). None when the evidence cannot prove a category: a cut or redacted command
    may have lost exactly the part that decides it."""
    if not isinstance(evidence, dict) or evidence.get("schema") != EVIDENCE_SCHEMA:
        return None, "evidence_unreadable"
    if evidence.get("tool") == "non_bash":
        category = evidence.get("category")
        return (category, "non_bash_category") if category in CATEGORY_BY_TOOL.values() or category == "other" \
            else (None, "evidence_unreadable")
    if evidence.get("tool") != "bash":
        return None, "evidence_unreadable"
    if evidence.get("truncated"):
        return None, "evidence_truncated"
    if evidence.get("redactions"):
        return None, "evidence_redacted"
    return classify_bash(evidence.get("command"))[0], "bash_command"


def legacy_tool_label(production_choice: Any) -> tuple[str | None, str]:
    """A pre-v3 cc_tool_category label without stored command evidence. Before v3 only Bash produced run_command and
    run_tests, and every non-Bash mapping is unchanged, so any other legacy category proves a non-Bash tool and
    carries over; run_command/run_tests came from Bash, whose command was never stored: not recoverable."""
    if production_choice in ("run_command", "run_tests"):
        return None, "legacy_bash_command_not_stored"
    if isinstance(production_choice, str) and (production_choice in CATEGORY_BY_TOOL.values()
                                               or production_choice == "other"):
        return production_choice, "legacy_non_bash_category"
    return None, "legacy_label_invalid"


def label_version_of(decision_class: str, recorded: Any) -> str:
    """The label version a stored row carries: its recorded version; controller nodes are production's own choice;
    a Claude Code row without one is legacy (never assumed current)."""
    if isinstance(recorded, str) and recorded:
        return recorded
    return LEGACY_LABEL if decision_class in LABEL_VERSIONS else CONTROLLER_LABEL


def evidence_json(evidence: dict[str, Any]) -> str:
    return json.dumps(evidence, sort_keys=True)


# ----- effective labels and relabeling ------------------------------------------------------------------------------
UNVERIFIED_TOOL_LABEL = "legacy_label_unverified"  # a pre-v3 tool label not re-derived under the current policy


def revisions(store: Any) -> dict[tuple[str, str], dict[str, Any]]:
    """Every relabel row by (decision, label version); empty on a store without the table."""
    if store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='label_revisions'") is None:
        return {}
    return {(r["decision_id"], r["label_version"]): r for r in store.query("SELECT * FROM label_revisions")}


def effective_label(decision: dict[str, Any], revs: dict[tuple[str, str], dict[str, Any]]) -> dict[str, Any]:
    """The label a row is scored against: {label_version, choice, status, excluded}. `excluded` is a reason (the row
    is reported but enters no denominator) or None. The captured row is never changed."""
    cls = decision.get("decision_class")
    recorded = decision.get("label_version")
    choice, status = decision.get("production_choice"), decision.get("production_status")
    if cls not in LABEL_VERSIONS:
        return {"label_version": recorded or CONTROLLER_LABEL, "choice": choice, "status": status, "excluded": None}
    current = LABEL_VERSIONS[cls]
    if recorded == current:
        return {"label_version": current, "choice": choice, "status": status, "excluded": None}
    rev = revs.get((decision.get("decision_id"), current))
    if rev is not None:
        if rev["status"] == "ok":
            return {"label_version": current, "choice": rev["choice"], "status": "ok", "excluded": None}
        return {"label_version": current, "choice": None, "status": rev["status"], "excluded": rev["basis"]}
    version = recorded or LEGACY_LABEL
    if cls == "cc_tool_category":  # the policy changed: an unverified old label is never scored
        return {"label_version": version, "choice": choice, "status": status,
                "excluded": f"{UNVERIFIED_TOOL_LABEL} (run `buildctl shadow relabel`)"}
    return {"label_version": version, "choice": choice, "status": status, "excluded": None}


def captured_event(decision: dict[str, Any]) -> str | None:
    """The Claude Code hook event a stored continue/stop decision was captured on. The hook records it in the capture
    envelope (`event`); its `role` column is "claude_code" for every hook row. A row whose role itself names the event
    (older fixtures) is read the same way; anything else is unknown, never guessed."""
    try:
        event = json.loads(decision.get("envelope_json") or "{}").get("event")
    except (ValueError, AttributeError):
        event = None
    if event in ("Stop", "PreToolUse"):
        return event
    return decision.get("role") if decision.get("role") in ("Stop", "PreToolUse") else None


def relabel(store: Any, *, dry_run: bool = False) -> dict[str, Any]:
    """Re-derive Claude Code labels under the current policies (`buildctl shadow relabel`). Idempotent: one row per
    (decision, label version) in label_revisions; a decision already captured under the current policy, or already
    relabeled, is skipped. Never edits a decision, an invocation, an offline unit or a frozen manifest, so a completed
    run's score never changes. Evidence (the stored Bash command) decides a tool label; without evidence only a legacy
    non-Bash category carries over (legacy_tool_label); a continue/stop label is re-derived from the captured event
    kind (Stop -> stop, PreToolUse -> continue). Anything unprovable is recorded as excluded with its reason."""
    from ..util import BuildctlError, utc_now

    if store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='label_revisions'") is None:
        raise BuildctlError("this shadow store predates label provenance; run `buildctl shadow init` first")
    existing = revisions(store)
    counts: dict[str, int] = {}
    rows = store.query("SELECT decision_id, decision_class, source_key, role, envelope_json, production_choice, "
                       "label_version, label_evidence_hash FROM decisions WHERE decision_class IN (?, ?) ORDER BY captured_ts, "
                       "decision_id", tuple(LABEL_VERSIONS))
    planned = []
    for d in rows:
        current = LABEL_VERSIONS[d["decision_class"]]
        if d["label_version"] == current or (d["decision_id"], current) in existing:
            counts["already_current"] = counts.get("already_current", 0) + 1
            continue
        evidence_hash = d["label_evidence_hash"]
        if d["decision_class"] == "cc_tool_category":
            if evidence_hash:
                try:
                    choice, basis = label_from_evidence(store.get_json(evidence_hash))
                except Exception:  # noqa: BLE001 - unreadable evidence proves nothing
                    choice, basis = None, "evidence_unreadable"
            else:
                choice, basis = legacy_tool_label(d["production_choice"])
        else:
            kind = captured_event(d)
            choice = {"Stop": "stop", "PreToolUse": "continue"}.get(kind or "")
            basis = "event_kind" if choice else "event_kind_unknown"
        status = "ok" if choice is not None else "excluded"
        counts[f"{status}:{basis}"] = counts.get(f"{status}:{basis}", 0) + 1
        planned.append((d["decision_id"], current, choice, status, basis, evidence_hash, d["production_choice"],
                        d["label_version"]))
    if not dry_run and planned:
        with store.tx() as conn:
            for row in planned:
                conn.execute("INSERT OR IGNORE INTO label_revisions(decision_id, label_version, choice, status, basis, "
                             "evidence_hash, original_choice, original_label_version, created_at) VALUES "
                             "(?,?,?,?,?,?,?,?,?)", (*row, utc_now()))
    return {"dry_run": dry_run, "label_versions": dict(LABEL_VERSIONS), "considered": len(rows),
            "written": 0 if dry_run else len(planned), "counts": dict(sorted(counts.items()))}
