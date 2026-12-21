#!/usr/bin/env python3
"""Context recovery hook for detached Matrix Claude sessions.

  --hook stop    (Stop)              At >=60% context used, request handoff and clear-resume.
  --hook prompt  (UserPromptSubmit)  Inject clear reminder for interactive sessions.
  --hook start   (SessionStart)      After /clear, load handoff note.

AUTO mode is on when ~/.claude/auto-clear.on exists or AUTO_CLEAR=1, off with
AUTO_CLEAR=0. Only fires in tmux panes (the only place Matrix can type).
Requires TMUX_PANE matching %\\d+ for safety. Matrix side: server/lib/clear-resume.js.

Context measurement: input_tokens + cache_read_input_tokens + cache_creation_input_tokens
from the latest assistant message in the transcript. The model window is resolved from
CLEAR_CONTEXT_WINDOW_TOKENS (explicit override), or validated model metadata, or documented
model mapping. Unknown model/window is never silently treated as 200K.
"""
import json, os, re, sys, tempfile, time, urllib.request
from pathlib import Path

# --- Configuration ---
PCT = float(os.environ.get("CLEAR_NUDGE_PCT", "50"))
TOKENS = int(os.environ.get("CLEAR_NUDGE_TOKENS", "150000"))
RENUDGE_TOKENS = 100_000
HANDOFF_MAX_AGE = 24 * 3600
AUTO_PCT = float(os.environ.get("CLEAR_AUTO_PCT", "60"))
BRIDGE_MAX_AGE = 15 * 60
MATRIX_URL = os.environ.get("MATRIX_LOCAL_URL", "http://127.0.0.1:7778")
MAX_HOOK_RETRIES = 5
HOOK_RETRY_COOLDOWN = 30

# Model window mapping (documented supported models)
MODEL_WINDOWS = {
    "claude-sonnet-4-20250514": 200000,
    "claude-opus-4-20250514": 200000,
    "claude-haiku-4-5-20251001": 200000,
    "claude-sonnet-4-5-20250514": 200000,
    "claude-sonnet-5-5": 200000,
    "claude-opus-5-5": 200000,
    "claude-haiku-5-5": 200000,
    "claude-fable-5-2": 200000,
    "claude-opus-4-6": 200000,
    "claude-3-5-sonnet-20241022": 200000,
    "claude-3-5-haiku-20241022": 200000,
    "claude-3-opus-20240229": 200000,
}
# Patterns for model families
MODEL_FAMILY_WINDOWS = [
    (re.compile(r"^claude-.*-1m$"), 1000000),
    (re.compile(r"^claude-"), 200000),
]

# --- Paths (resolved from HOME, not hardcoded) ---
def _home():
    return Path(os.environ.get("HOME", str(Path.home())))

def _claude_home():
    return _home() / ".claude"

def _state_dir():
    return _claude_home() / "state" / "clear-nudge"

def _handoffs_dir():
    return _claude_home() / "handoffs"

def _auto_flag():
    return _claude_home() / "auto-clear.on"

def _auto_dir():
    return _home() / ".local" / "state" / "claude-auto-clear" / "handoffs"

def _matrix_home():
    return Path(os.environ.get("MATRIX_HOME", str(_home() / ".matrix")))

def _links_dir():
    return _matrix_home() / "session-links"


# --- Diagnostics ---
class Diagnostics:
    """Bounded per-session diagnostic log."""
    MAX_ENTRIES = 50

    def __init__(self, session_id):
        self.session_id = session_id
        self.entries = []

    def record(self, **kwargs):
        entry = {"ts": time.time(), **kwargs}
        self.entries.append(entry)
        if len(self.entries) > self.MAX_ENTRIES:
            self.entries = self.entries[-self.MAX_ENTRIES:]

    def save(self):
        try:
            d = _state_dir() / "diagnostics"
            d.mkdir(parents=True, exist_ok=True)
            f = d / f"{self.session_id}.diag.json"
            tmp = f.with_suffix(".tmp")
            tmp.write_text(json.dumps({"sessionId": self.session_id, "entries": self.entries[-self.MAX_ENTRIES:]}))
            tmp.rename(f)
        except Exception:
            pass


# --- Auto-clear gating ---
def auto_enabled() -> bool:
    flag = os.environ.get("AUTO_CLEAR")
    if flag == "0":
        return False
    pane = os.environ.get("TMUX_PANE", "")
    if not re.fullmatch(r"%\d+", pane):
        return False
    return flag == "1" or _auto_flag().exists()


def auto_mode() -> str:
    # Always a restart (user rule 2026-12-04): /clear makes Claude-in-Chrome close the session's browser tabs,
    # a restart keeps them for the next conversation. Matrix enforces it as well (server/lib/clear-resume.js).
    return "restart"


# --- Context measurement ---
def _resolve_window(model: str) -> int | None:
    """Resolve context window size for a model. Returns None if unknown."""
    override = os.environ.get("CLEAR_CONTEXT_WINDOW_TOKENS")
    if override:
        try:
            v = int(override)
            if v > 0:
                return v
        except (ValueError, TypeError):
            pass

    if not model:
        return None

    if model in MODEL_WINDOWS:
        return MODEL_WINDOWS[model]

    for pattern, window in MODEL_FAMILY_WINDOWS:
        if pattern.match(model):
            return window

    return None


def _pct_from_bridge(sid: str):
    """Percent used from the status-line bridge file (works when a terminal is attached)."""
    f = Path(tempfile.gettempdir()) / f"claude-ctx-{sid}.json"
    try:
        if time.time() - f.stat().st_mtime > BRIDGE_MAX_AGE:
            return None, "bridge_stale"
        data = json.loads(f.read_text())
        rem = data.get("remaining_percentage")
        if rem is None:
            return None, "bridge_no_remaining"
        return 100 - float(rem), "bridge"
    except Exception:
        return None, "bridge_missing"


def _parse_transcript_tail(tail: bytes):
    """Parse tail of transcript for the latest usage data.

    Returns (input_tokens, model, source_detail) or (None, None, reason).
    Tolerates truncated initial line, partial final line, and non-message records.
    Never reuses pre-compaction high usage when newer valid post-compaction usage exists.
    """
    best_inp = None
    best_model = None
    best_source = None

    for line in reversed(tail.split(b"\n")):
        line = line.strip()
        if not line:
            continue
        try:
            d = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue

        if not isinstance(d, dict):
            continue

        msg = d.get("message")
        if not isinstance(msg, dict):
            continue

        usage = msg.get("usage")
        if not isinstance(usage, dict):
            continue

        inp = 0
        for key in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"):
            v = usage.get(key, 0)
            if isinstance(v, (int, float)) and v >= 0:
                inp += v

        if inp <= 0:
            continue

        model = msg.get("model", "")
        if not isinstance(model, str):
            model = ""

        # We want the LATEST valid usage, which is the first one we find scanning backwards.
        # After compaction, usage will be lower — we return the newest, not the highest.
        if best_inp is None:
            best_inp = inp
            best_model = model
            best_source = "transcript_latest"

        # Only take the first (newest) valid entry
        break

    if best_inp is None:
        return None, None, "transcript_no_usage"
    return best_inp, best_model, best_source


def _pct_from_transcript(transcript_path: str, diag: Diagnostics | None = None):
    """Percent used from the session transcript. Works for detached tmux panes.

    Returns (pct, source, window, model) tuple.
    """
    try:
        tp = Path(transcript_path)
        if not tp.exists():
            return None, "transcript_missing", None, None

        tail = b""
        with open(tp, "rb") as fh:
            fh.seek(0, 2)
            sz = fh.tell()
            fh.seek(max(0, sz - 200_000))
            tail = fh.read()

        inp, model, source = _parse_transcript_tail(tail)
        if inp is None:
            return None, source, None, None

        window = _resolve_window(model or "")
        if window is None:
            if diag:
                diag.record(event="unknown_window", model=model,
                            reason="unknown model, cannot determine context window")
            return None, "unknown_window", None, model

        pct = min(100.0, (inp / window) * 100)
        return pct, source, window, model

    except Exception as e:
        return None, f"transcript_error:{type(e).__name__}", None, None


def _find_transcript_from_links(session_id: str):
    """Find transcript path from session-links when transcript_path is not provided."""
    links = _links_dir()
    if not links.is_dir():
        return None
    for f in links.iterdir():
        if not f.name.endswith(".json"):
            continue
        try:
            link = json.loads(f.read_text())
            if link.get("sessionId") == session_id and link.get("transcriptPath"):
                return link["transcriptPath"]
        except Exception:
            continue
    return None


def used_pct(sid: str, transcript_path: str = "", diag: Diagnostics | None = None):
    """Percent of the context window used. Returns (pct, source, window, model).

    Tries transcript first (most accurate for detached sessions), falls back to bridge.
    Stale bridge data cannot override fresher transcript evidence.
    """
    # Try transcript first (always available for detached sessions)
    if transcript_path:
        pct, source, window, model = _pct_from_transcript(transcript_path, diag)
        if pct is not None:
            if diag:
                diag.record(event="measurement", pct=pct, source=source, window=window, model=model)
            return pct, source, window, model

    # Try bridge file (for attached terminal sessions)
    bridge_pct, bridge_source = _pct_from_bridge(sid)
    if bridge_pct is not None:
        # Bridge doesn't tell us window/model, but it's a direct measurement
        if diag:
            diag.record(event="measurement", pct=bridge_pct, source=bridge_source)
        return bridge_pct, bridge_source, None, None

    # If no transcript_path was given, try session-links
    if not transcript_path:
        linked = _find_transcript_from_links(sid)
        if linked:
            pct, source, window, model = _pct_from_transcript(linked, diag)
            if pct is not None:
                if diag:
                    diag.record(event="measurement", pct=pct, source="session_link_" + source, window=window, model=model)
                return pct, "session_link_" + source, window, model

    if diag:
        diag.record(event="measurement_failed", reason="no valid source")
    return None, "no_data", None, None


# --- State machine ---
# States: idle -> handoff_requested -> handoff_ready -> queued -> cleared -> resumed
# Also: deferred, failed
VALID_STATES = {"idle", "handoff_requested", "handoff_ready", "queued", "cleared", "resumed", "deferred", "failed"}

def _read_state(sid: str) -> dict:
    try:
        return json.loads((_state_dir() / f"{sid}.auto.json").read_text())
    except Exception:
        return {"state": "idle"}

def _write_state(sid: str, st: dict) -> None:
    _state_dir().mkdir(parents=True, exist_ok=True)
    f = _state_dir() / f"{sid}.auto.json"
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(st))
    tmp.rename(f)

def _lock_path(sid: str) -> Path:
    return _state_dir() / f"{sid}.lock"

class SessionLock:
    """Simple file-based lock for serializing concurrent Stop calls."""
    def __init__(self, sid):
        self.path = _lock_path(sid)
        self.fd = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fd = open(self.path, "w")
        import fcntl
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (OSError, IOError):
            self.fd.close()
            self.fd = None
            raise RuntimeError("another Stop hook is already running for this session")
        return self

    def __exit__(self, *exc):
        if self.fd:
            import fcntl
            fcntl.flock(self.fd, fcntl.LOCK_UN)
            self.fd.close()
            try:
                self.path.unlink()
            except Exception:
                pass


# --- Matrix communication ---
def _check_server_status(sid: str) -> dict | None:
    """Check the server for the current status of a clear-resume operation."""
    try:
        req = urllib.request.Request(
            MATRIX_URL + f"/api/claude-sessions/clear-resume/{sid}",
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=4) as r:
            return json.loads(r.read())
    except Exception:
        return None


def ask_matrix(sid: str, cwd: str, handoff: Path, mode: str = "restart") -> str:
    """Ask Matrix to clear-resume this session. Returns '' on accepted, else reason."""
    body = json.dumps({
        "sessionId": sid, "cwd": cwd,
        "handoffPath": str(handoff), "mode": mode,
    }).encode()
    req = urllib.request.Request(
        MATRIX_URL + "/api/claude-sessions/clear-resume",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=4) as r:
            return "" if r.status == 202 else f"Matrix answered {r.status}"
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read()).get("error") or f"Matrix answered {e.code}"
        except Exception:
            return f"Matrix answered {e.code}"
    except Exception as e:
        return f"Matrix is not reachable ({e.__class__.__name__})"


# --- Reconciliation (independent of threshold) ---
def _reconcile_pending(sid: str, cwd: str, st: dict, diag: Diagnostics) -> None:
    _auto_dir().mkdir(parents=True, exist_ok=True)
    hp = _auto_dir() / f"{sid}.md"
    state = st.get("state", "idle")

    if state == "resumed":
        diag.record(event="already_resumed")
        return

    server_st = _check_server_status(sid)
    if server_st:
        sv = server_st.get("state")
        if sv == "resumed":
            st.update(state="resumed", reconciled_at=time.time())
            _write_state(sid, st)
            diag.record(event="reconciled_resumed")
            return
        if sv == "failed":
            st.update(state="failed", matrix_error=server_st.get("lastError", "server failed"))
            _write_state(sid, st)
            diag.record(event="reconciled_failed")
            return
        if sv == "cleared":
            if hp.exists() and hp.stat().st_size > 0:
                why = ask_matrix(sid, cwd, hp, auto_mode())
                if not why:
                    st.update(state="queued", queued_at=time.time())
                    _write_state(sid, st)
                    diag.record(event="resume_retry_triggered", server_state=sv)
                    return
            diag.record(event="resume_retry_waiting", server_state=sv)
            return
        diag.record(event="server_in_progress", server_state=sv)
        return

    queued_at = st.get("queued_at", 0)
    if queued_at and time.time() - queued_at > 300:
        st.update(state="failed", matrix_error="server unreachable after timeout")
        _write_state(sid, st)
        diag.record(event="reconciled_timeout")
    else:
        diag.record(event="server_unreachable")


# --- Stop hook ---
def on_stop(d: dict) -> None:
    sid = d.get("session_id")
    cwd = d.get("cwd") or os.getcwd()
    if not auto_enabled() or not sid or not re.fullmatch(r"[0-9a-f-]{36}", sid):
        return

    diag = Diagnostics(sid)
    transcript_path = d.get("transcript_path", "")

    pct, source, window, model = used_pct(sid, transcript_path, diag)
    diag.record(event="stop_check", pct=pct, source=source, window=window, model=model,
                threshold=AUTO_PCT)

    # Reconcile pending operations regardless of current context level
    st = _read_state(sid)
    pending = st.get("state", "idle")
    if pending in ("queued", "cleared"):
        try:
            with SessionLock(sid):
                _reconcile_pending(sid, cwd, st, diag)
        except RuntimeError as e:
            diag.record(event="lock_contention", error=str(e))
        diag.save()
        return

    if pct is None:
        diag.record(event="skip", reason="could not measure context usage",
                    source=source, window=window, model=model)
        diag.save()
        return

    if pct < AUTO_PCT:
        diag.record(event="below_threshold", pct=pct, threshold=AUTO_PCT)
        diag.save()
        return

    try:
        with SessionLock(sid):
            _do_stop_cycle(d, sid, cwd, pct, source, window, model, diag)
    except RuntimeError as e:
        diag.record(event="lock_contention", error=str(e))
        diag.save()


def _do_stop_cycle(d: dict, sid: str, cwd: str, pct: float, source: str,
                   window: int | None, model: str | None, diag: Diagnostics) -> None:
    _state_dir().mkdir(parents=True, exist_ok=True)
    _auto_dir().mkdir(parents=True, exist_ok=True)
    hp = _auto_dir() / f"{sid}.md"

    st = _read_state(sid)
    state = st.get("state", "idle")

    if state == "resumed":
        diag.record(event="already_resumed")
        diag.save()
        return

    # State: handoff_requested -> check if handoff was written
    if state == "handoff_requested":
        asked_at = st.get("asked_at", 0)
        if hp.exists() and hp.stat().st_size > 0 and hp.stat().st_mtime >= asked_at:
            why = ask_matrix(sid, cwd, hp, auto_mode())
            if why:
                st.update(state="failed", matrix_error=why, failed_at=time.time())
                _write_state(sid, st)
                diag.record(event="matrix_rejected", error=why)
                diag.save()
                print(json.dumps({"systemMessage":
                    f"[AUTO CLEAR] Could not clear automatically: {why}. "
                    f"The handoff is at {hp}; /clear by hand and paste: "
                    f"Resume work on this from before the clear: {hp}"}))
                return
            st.update(state="queued", queued_at=time.time(), matrix_error=None)
            _write_state(sid, st)
            diag.record(event="queued_for_clear")
            diag.save()
            return

        if d.get("stop_hook_active"):
            diag.record(event="waiting_for_handoff", stop_hook_active=True)
            diag.save()
            return

    # State: failed -> can retry with bounded attempts and cooldown
    if state == "failed":
        retry_count = st.get("retry_count", 0)
        last_retry = st.get("last_retry_at", 0)
        if retry_count >= MAX_HOOK_RETRIES:
            diag.record(event="retry_exhausted", retry_count=retry_count)
            diag.save()
            return
        if last_retry and time.time() - last_retry < HOOK_RETRY_COOLDOWN:
            diag.record(event="retry_cooldown")
            diag.save()
            return
        if hp.exists() and hp.stat().st_size > 0:
            why = ask_matrix(sid, cwd, hp, auto_mode())
            if not why:
                st.update(state="queued", queued_at=time.time(), matrix_error=None,
                          retry_count=retry_count + 1, last_retry_at=time.time())
                _write_state(sid, st)
                diag.record(event="retry_queued")
                diag.save()
                return

    # First request: ask for handoff
    if d.get("stop_hook_active"):
        diag.record(event="stop_hook_active_skip",
                    reason="cannot block again in same turn")
        diag.save()
        return

    st.update(
        state="handoff_requested",
        asked_at=time.time(),
        pct=pct,
        source=source,
        window=window,
        model=model,
        cycle_id=f"{sid}-{int(time.time())}",
    )
    _write_state(sid, st)
    diag.record(event="handoff_requested", pct=pct)
    diag.save()

    print(json.dumps({
        "decision": "block",
        "reason": (
            f"[AUTO CLEAR] Context is {pct:.0f}% used (threshold {AUTO_PCT:.0f}%). "
            "This session will be cleared automatically and restarted on a handoff note. "
            "Do not start new work. Write the handoff now with the Write tool to "
            f"{hp} (under 60 lines): the goal of this session and what the user asked for; "
            "what work is done and verified; what is in progress and the exact next step; "
            "open questions for the user; key file paths and decisions made and why; "
            "any background agents or commands still running (their ids, what they are "
            "doing, and what to do with their results). Then end the turn with one line: "
            '"Handoff saved; Matrix will /clear and resume from it."'
        ),
    }))


# --- Prompt hook ---
def handoff_path(cwd: str) -> Path:
    return _handoffs_dir() / (re.sub(r"[^A-Za-z0-9]+", "-", cwd).strip("-")[-120:] + ".md")

def emit(event: str, text: str) -> None:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}))

def on_prompt(d: dict) -> None:
    sid, cwd = d.get("session_id"), d.get("cwd") or os.getcwd()
    if not sid or not re.fullmatch(r"[A-Za-z0-9-]+", sid) or auto_enabled():
        return
    tokens = None
    pct = None
    try:
        m = json.loads((Path(tempfile.gettempdir()) / f"claude-ctx-{sid}.json").read_text())
        tokens = m.get("context_tokens")
        rem = m.get("remaining_percentage")
        pct = 100 - rem if rem is not None else None
    except Exception:
        pass
    if pct is None:
        pct_val, _, _, _ = used_pct(sid, d.get("transcript_path", ""))
        if pct_val is not None:
            pct = pct_val
    if not ((tokens or 0) >= TOKENS or (pct or 0) >= PCT):
        return

    _state_dir().mkdir(parents=True, exist_ok=True)
    _handoffs_dir().mkdir(parents=True, exist_ok=True)
    sf = _state_dir() / f"{sid}.json"
    try:
        st = json.loads(sf.read_text())
    except Exception:
        st = {}
    hp = handoff_path(cwd)
    if st.get("since") and hp.exists() and hp.stat().st_mtime >= st["since"] and not st.get("handoff_at"):
        st["handoff_at"] = tokens or 0
    if st.get("handoff_at") is not None and (tokens or 0) < st["handoff_at"] + RENUDGE_TOKENS:
        sf.write_text(json.dumps(st))
        return
    if st.get("handoff_at") is not None:
        st = {}
    st.setdefault("since", time.time())
    sf.write_text(json.dumps(st))

    size = f"~{round((tokens or 0) / 1000)}k tokens" if tokens else f"{pct:.0f}% of the window"
    emit("UserPromptSubmit",
         f"[CLEAR NUDGE] This conversation is {size}. Every turn re-reads all of it, which is what "
         "drains the weekly usage limit. Handle the user's message normally first. Then, ONLY if the "
         "work is at a clean break (no background agents or commands still running, no half-finished "
         "edits, no question you are waiting on the user for), write a handoff note with the Write tool "
         f"to {hp} covering: the goal, what is done, open items, key file paths, and decisions made "
         "(under 40 lines). Then end your reply with one line: \"Context is "
         f"{size}: this is a good point to /clear. I saved a handoff note the next session will load.\" "
         "If the work is NOT at a clean break, do not mention any of this; you will be reminded later.")


# --- Start hook ---
def on_start(d: dict) -> None:
    if d.get("source") != "clear":
        return
    hp = handoff_path(d.get("cwd") or os.getcwd())
    try:
        if time.time() - hp.stat().st_mtime > HANDOFF_MAX_AGE:
            return
        note = hp.read_text()[:8000]
    except Exception:
        return
    hp.rename(hp.with_name(hp.stem + f".loaded-{int(time.time())}.md"))
    emit("SessionStart",
         "[HANDOFF] The previous session in this folder was cleared to save usage. Its handoff note "
         "follows; treat it as background, and continue only if the user's message relates to it.\n\n" + note)


if __name__ == "__main__":
    try:
        mode = sys.argv[sys.argv.index("--hook") + 1]
        d = json.load(sys.stdin)
        {"prompt": on_prompt, "start": on_start, "stop": on_stop}[mode](d)
    except Exception:
        pass
    sys.exit(0)
