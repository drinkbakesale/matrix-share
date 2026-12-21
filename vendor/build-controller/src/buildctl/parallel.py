"""Parallel builds: one build split into independent units that separate Claude builders build at the same time.

Policy `parallel_build` (enabled for worker-built initial builds only). The BUILDING stage gains three steps, each one
worker step:

1. plan: a read-only organizer call (the builder model, purpose build_plan) proposes units, each owning its paths.
   `decide` admits parallelism in code, never on the organizer's say-so: at least `min_units` units in one dependency
   level, owned paths that do not overlap, and an estimated saving of at least `min_benefit_percent` and
   `min_benefit_minutes`. Anything else, including an unusable plan, builds with the single builder as before.
2. execute: per dependency level, each unit is built in its own git worktree from the integrated state so far, its
   changes confined to its owned paths, then applied to the task worktree in unit order. At most `max_units` units run
   at once, fewer when other builds hold slots (resources.admit counts a running unit as a build).
3. integration: one ordinary builder call in the task worktree (builder_mode "integration") joins the units, runs the
   development checks and writes the builder report; from there the build is verified and reviewed as one candidate.

Any unit failure, an edit outside a unit's paths, a patch that does not apply, or an interrupted run resets the task
worktree and falls back to the single builder: the fallback costs the units' calls, never correctness.
"""

from __future__ import annotations

import json
import os
import select
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from .calls import ORCHESTRATOR_PREFIX, PLAN_BUILD, UNIT_PREFIX, Prepared, run_agent
from .prompts import render
from .schemas import validation_errors
from .store import add_event
from .util import atomic_write_json, atomic_write_text
from .workspace import git, head, remove_tree, reset_worktree, save_partial_diff, status_entries

DEFAULTS = {
    "max_units": 3, "min_units": 2, "min_benefit_percent": 20, "min_benefit_minutes": 15,
    # V3 orchestrator: on by default for parallel builds (itself opt-in); set orchestrator_enabled=0 to opt out
    "orchestrator_enabled": 1,
    "stall_timeout_seconds": 300,       # unit heartbeat silence before lane_stall_detected event
    "question_timeout_seconds": 120,    # orchestrator answer window; on expiry: warn user then unit proceeds
    "burn_rate_alert_tokens": 100000,   # per-unit token threshold for lane_burn_rate_alert event
}
# `git worktree add/remove` write the repository's shared .git/worktrees; units start in parallel threads, so their
# worktree changes are serialized (each unit's own git work in its own worktree is not).
_WORKTREE_LOCK = threading.Lock()


class _WakeChannel:
    """Named FIFO wake channel — replicated from worker.WakeChannel for the orchestrator's own FIFO path."""

    def __init__(self, path: Path) -> None:
        try:
            os.mkfifo(path, 0o600)
        except FileExistsError:
            pass
        self.rfd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        self.wfd = os.open(path, os.O_WRONLY | os.O_NONBLOCK)

    def wake(self) -> None:
        try:
            os.write(self.wfd, b"w")
        except OSError:
            pass

    def wait(self, timeout: float) -> None:
        ready, _, _ = select.select([self.rfd], [], [], timeout)
        if ready:
            try:
                while os.read(self.rfd, 4096):
                    pass
            except BlockingIOError:
                pass

    def close(self) -> None:
        try:
            os.close(self.rfd)
        except OSError:
            pass
        try:
            os.close(self.wfd)
        except OSError:
            pass


_LOG_LOCK = threading.Lock()
LIFECYCLE_EVENTS = ("unit_stopped", "unit_complete", "unit_error")


def _publish_event(units_root: Path, record: dict[str, Any]) -> None:
    """Controller-owned lifecycle telemetry: append one complete JSONL record to questions.jsonl, then wake the
    listener through the FIFO (never blocking: no reader or a full FIFO just means the listener picks it up on its next
    scan). Best effort: a failure here must never change a unit's result."""
    try:
        line = (json.dumps(record, default=str) + "\n").encode("utf-8")
        with _LOG_LOCK:
            fd = os.open(units_root / "questions.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
            try:
                view = memoryview(line)
                while view:
                    view = view[os.write(fd, view):]
            finally:
                os.close(fd)
    except Exception:
        return
    try:
        fd = os.open(units_root / "orch.fifo", os.O_WRONLY | os.O_NONBLOCK)
    except OSError:
        return
    try:
        os.write(fd, b"w")
    except OSError:
        pass
    finally:
        os.close(fd)


class _OrchestratorSession:
    """Persistent Claude session that answers unit questions from a background thread during one build wave.

    The orchestrator maintains session continuity across questions so it accumulates context. Each question
    arrives via {units_root}/questions.jsonl (a JSONL append log). The unit writes a wake byte to
    {units_root}/orch.fifo; the orchestrator responds by running a resumable Claude call and writing the
    answer to {units_root}/{unit_id}/answer.txt. An unanswered question emits lane_question_timeout and
    writes an empty answer so the unit's builder can proceed — time never stops a build (L-009).
    """

    def __init__(self, ctrl: Any, task: dict[str, Any], policy: Any,
                 cancel_event: threading.Event, cfg: dict[str, int]) -> None:
        self._ctrl = ctrl
        self._task = task
        self._policy = policy
        self._cancel_event = cancel_event
        self._cfg = cfg
        self._session_id: str | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._channel: _WakeChannel | None = None
        self._units_root: Path | None = None
        self._wave_id = ""
        self._read_pos = 0
        self._seen: set[str] = set()
        self._answers: list[dict[str, str]] = []

    def start(self, units_root: Path, wave_id: str) -> None:
        if self._thread is not None:  # never overlap two listeners: the previous one must be fully gone first
            self.stop()
        if self._units_root != units_root:  # one log per build: the cursor survives waves, a new log starts at 0
            self._read_pos = 0
            self._seen = set()
        self._units_root = units_root
        self._wave_id = wave_id
        self._session_id = None  # fresh model session per wave
        self._stop = threading.Event()
        channel = _WakeChannel(units_root / "orch.fifo")
        self._channel = channel
        self._thread = threading.Thread(target=self._run, args=(self._stop, channel), daemon=True)
        self._thread.start()

    def stop(self) -> None:
        """Drain every complete record appended before this call, then shut the listener down. Safe to repeat."""
        thread, channel = self._thread, self._channel
        self._stop.set()
        if channel:
            channel.wake()
        if thread:
            # Wait for the listener to really exit, however long an in-flight orchestrator call takes (it ends with
            # that call; cancellation ends it sooner). Clearing the state or starting the next wave earlier would let
            # this listener read the shared log, session id and wave id of a later wave.
            while thread.is_alive():
                thread.join(timeout=1.0)
        self._channel = None
        self._thread = None

    def _run(self, stop: threading.Event, channel: _WakeChannel) -> None:
        try:
            while True:
                stopping = stop.is_set()  # read the flag first: the drain below then sees everything appended before
                self._drain()
                if stopping:
                    break
                channel.wait(5.0)
        finally:
            channel.close()
            self._ctrl.store.close()

    def _drain(self) -> None:
        """Process the complete lines appended since the cursor; an unfinished trailing line waits for its newline."""
        assert self._units_root is not None
        try:
            with open(self._units_root / "questions.jsonl", "rb") as fh:
                fh.seek(self._read_pos)
                data = fh.read()
        except OSError:
            return
        end = data.rfind(b"\n") + 1
        if not end:
            return
        self._read_pos += end
        for raw in data[:end].decode("utf-8", errors="replace").splitlines():
            raw = raw.strip()
            if not raw:
                continue
            try:
                rec = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(rec, dict):
                continue
            try:
                self._dispatch(rec)
            except Exception:  # one bad record never ends the listener
                continue

    def _dispatch(self, rec: dict[str, Any]) -> None:
        event = rec.get("event")
        if event is not None:
            self._handle_event(rec)
            return
        question = rec.get("question")
        if not isinstance(question, str) or not question.strip():
            return
        key = rec.get("question_id") or rec.get("unit_id", "")
        if key in self._seen:
            return
        self._seen.add(key)
        self._answer(rec)

    def _handle_event(self, rec: dict[str, Any]) -> None:
        """A controller-written lifecycle record: stored as a build event. Observational only: no model call, no
        answer file, no timeout, no authority."""
        event = rec.get("event")
        if event not in LIFECYCLE_EVENTS:
            return
        payload = {k: v for k, v in rec.items() if k != "event"}
        with self._ctrl.store.tx() as conn:
            add_event(conn, self._task["task_id"], event, payload)

    def _answer(self, q: dict[str, Any]) -> None:
        assert self._units_root is not None
        unit_id = q.get("unit_id", "")
        question_text = q.get("question", "")
        q_ts = float(q.get("ts", time.time()))
        unit_dir = self._units_root / unit_id
        if not unit_id or not unit_dir.exists():
            return
        answer_path = unit_dir / "answer.txt"
        if answer_path.exists():
            return  # already answered

        timeout = self._cfg["question_timeout_seconds"]
        if time.time() - q_ts >= timeout:
            with self._ctrl.store.tx() as conn:
                add_event(conn, self._task["task_id"], "lane_question_timeout",
                          {"unit_id": unit_id, "question": question_text[:500]})
            atomic_write_text(answer_path, "")
            return

        def prepare(attempt_dir: Path) -> Prepared:
            prompt = (f"You are coordinating a parallel build. A unit builder needs guidance.\n"
                      f"Unit: {unit_id}\nQuestion: {question_text[:8000]}\n"
                      f"Prior answers: {json.dumps(self._answers[-4:])[:12000]}\n"
                      f"Frozen contract and plan: {self._ctrl.paths(self._task['task_id']).root}\n"
                      "Answer concisely as a JSON object with an answer string. Do not modify files.")
            return Prepared(prompt, unit_dir, context={"task_id": self._task["task_id"], "unit_id": unit_id})

        try:
            outcome = run_agent(self._ctrl, self._task, self._policy,
                                role="orchestrator", purpose=ORCHESTRATOR_PREFIX + self._wave_id,
                                profile="routine_review", prepare=prepare,
                                cancel_event=self._cancel_event, resume_session=(None if
                                    self._task["models"]["builder"]["provider"] == "codex" else self._session_id))
            if outcome.call_id:
                if outcome.result and outcome.result.session_id:
                    self._session_id = outcome.result.session_id
                with self._ctrl.store.tx() as conn:
                    conn.execute("UPDATE calls SET status='consumed' WHERE call_id=? AND status='completed'",
                                 (outcome.call_id,))
            if outcome.result and outcome.result.status == "ok":
                from .schemas import validation_errors
                raw = outcome.result.parsed
                answer = raw["answer"].strip() if not validation_errors("unit_answer", raw) else ""
            else:
                answer = ""
        except Exception:
            answer = ""

        atomic_write_text(answer_path, answer)
        if answer:
            self._answers.append({"unit": unit_id, "question": question_text[:2000], "answer": answer[:2000]})
        if not answer:
            with self._ctrl.store.tx() as conn:
                add_event(conn, self._task["task_id"], "lane_question_timeout",
                          {"unit_id": unit_id, "question": question_text[:500]})


def _stall_monitor(ctrl: Any, task_id: str, cfg: dict[str, int],
                   start_times: dict[str, float], stop: threading.Event) -> None:
    """Emit lane_stall_detected for units silent beyond stall_timeout_seconds. Never cancels (L-009)."""
    timeout = cfg["stall_timeout_seconds"]
    alerted: set[str] = set()
    try:
        while True:
            now = time.time()
            for uid, ts in list(start_times.items()):
                if uid not in alerted and now - ts > timeout:
                    with ctrl.store.tx() as conn:
                        add_event(conn, task_id, "lane_stall_detected", {"unit_id": uid})
                    alerted.add(uid)
            if stop.wait(30.0):
                break
    finally:
        ctrl.store.close()


def _check_burn_rate(ctrl: Any, task_id: str, uid: str, threshold: int) -> None:
    """Emit lane_burn_rate_alert if cumulative input tokens for a unit exceed the threshold."""
    row = ctrl.store.one(
        "SELECT SUM(json_extract(usage_json, '$.input_tokens')) AS total FROM calls "
        "WHERE task_id=? AND purpose LIKE ? AND usage_json IS NOT NULL",
        (task_id, UNIT_PREFIX + uid + "%"))
    total = int((row or {}).get("total") or 0)
    if total > threshold:
        with ctrl.store.tx() as conn:
            add_event(conn, task_id, "lane_burn_rate_alert", {"unit_id": uid, "tokens": total})


def _orch_question_instructions(unit_id: str, units_root: Path) -> str:
    """Prompt section appended to a unit's builder when the orchestrator session is running."""
    questions_file = units_root / "questions.jsonl"
    orch_fifo = units_root / "orch.fifo"
    answer_file = units_root / unit_id / "answer.txt"
    return (
        f"ORCHESTRATOR: if you are blocked on an ambiguity that spans units, append one JSON line to "
        f"{questions_file}:\n"
        f'  {{"question_id":"<unique-id>","unit_id":"{unit_id}","question":"<text>",'
        f'"ts":<unix-timestamp>}}\n'
        f"then write any single byte to {orch_fifo} to wake the orchestrator,\n"
        f"then poll {answer_file} every 5 seconds until it appears. "
        f"If no answer arrives, proceed with your best judgment."
    )


def settings(policy: Any) -> dict[str, int] | None:
    block = policy.data.get("parallel_build")
    if not block or not block.get("enabled"):
        return None
    return {k: int(block.get(k, v)) for k, v in DEFAULTS.items()}


def orchestrator_settings(cfg: dict[str, int]) -> dict[str, int] | None:
    """Returns orchestrator-specific config when the V3 orchestrator is enabled, else None."""
    if not cfg.get("orchestrator_enabled"):
        return None
    return {k: cfg[k] for k in ("stall_timeout_seconds", "question_timeout_seconds", "burn_rate_alert_tokens")}


def wants_plan(ctrl: Any, task: dict[str, Any], policy: Any) -> bool:
    from .readiness import writing
    from .stops import chat_builds

    return (settings(policy) is not None and not chat_builds(task) and "parallel" not in task["ctx"]
            and task["ctx"].get("builder_mode", "initial") == "initial" and not writing(task)
            and not ctrl.open_findings(task["task_id"]))


def state(task: dict[str, Any]) -> dict[str, Any]:
    return (task.get("ctx") or {}).get("parallel") or {}


def running_units(task_ctx: dict[str, Any]) -> int:
    """Build slots a BUILDING task holds (resources.admit): its running units, else one."""
    par = task_ctx.get("parallel") or {}
    return int(par.get("units_running") or 1) if par.get("status") == "executing" else 1


# ----- deciding ---------------------------------------------------------------------------------------------------
def _norm(path: str) -> str | None:
    p = path.strip().removeprefix("./")
    if not p or p.startswith("/") or ".." in Path(p).parts or any(c in p for c in "*?["):
        return None
    return p


def _overlap(a: str, b: str) -> bool:
    if a == b:
        return True
    return (a.endswith("/") and b.startswith(a)) or (b.endswith("/") and a.startswith(b))


def owns(unit: dict[str, Any], path: str) -> bool:
    return any(path == p or (p.endswith("/") and path.startswith(p)) for p in unit["owned_paths"])


def waves(units: list[dict[str, Any]]) -> list[list[dict[str, Any]]] | None:
    """Dependency levels in order, or None for a cycle."""
    left, done, levels = {u["id"]: u for u in units}, set(), []
    while left:
        level = [u for u in left.values() if set(u["depends_on"]) <= done]
        if not level:
            return None
        levels.append(sorted(level, key=lambda u: u["id"]))
        done |= {u["id"] for u in level}
        for u in level:
            left.pop(u["id"])
    return levels


def parallel_minutes(levels: list[list[dict[str, Any]]], slots: int, integration: int) -> int:
    total = integration
    for level in levels:
        ests = sorted((u["estimate_minutes"] for u in level), reverse=True)
        total += sum(ests[i] for i in range(0, len(ests), max(1, slots)))
    return total


def decide(plan: Any, contract: dict[str, Any], cfg: dict[str, int], slots: int) -> tuple[bool, str, Any]:
    """(parallel?, reason, levels). The organizer describes the work; this code decides."""
    errors = validation_errors("build_plan", plan)
    if errors:
        return False, "unusable plan: " + "; ".join(errors[:5]), None
    units = plan["units"]
    ids = [u["id"] for u in units]
    if len(set(ids)) != len(ids):
        return False, "unusable plan: duplicate unit ids", None
    known_reqs = {r["id"] for r in contract["requirements"]}
    for u in units:
        if set(u["depends_on"]) - set(ids) or u["id"] in u["depends_on"]:
            return False, f"unusable plan: {u['id']} depends on an unknown unit", None
        if set(u["requirement_ids"]) - known_reqs:
            return False, f"unusable plan: {u['id']} names unknown requirements", None
        normed = [_norm(p) for p in u["owned_paths"]]
        if None in normed:
            return False, f"unusable plan: {u['id']} owns a path that is absolute, escapes or is a glob", None
        u["owned_paths"] = normed
    for i, a in enumerate(units):
        for b in units[i + 1:]:
            if any(_overlap(p, q) for p in a["owned_paths"] for q in b["owned_paths"]):
                return False, f"{a['id']} and {b['id']} own overlapping paths", None
    levels = waves(units)
    if levels is None:
        return False, "unusable plan: the units depend on each other in a cycle", None
    widest = max(len(level) for level in levels)
    if widest < cfg["min_units"]:
        return False, f"{widest} independent unit(s) at most; parallel builds need {cfg['min_units']}", None
    if slots < 2:
        return False, "no free build slot for a second unit", None
    serial = sum(u["estimate_minutes"] for u in units)
    parallel = parallel_minutes(levels, min(slots, cfg["max_units"]), plan["integration_minutes"])
    saved = serial - parallel
    pct = 100.0 * saved / serial if serial else 0.0
    if saved < cfg["min_benefit_minutes"] or pct < cfg["min_benefit_percent"]:
        return False, (f"estimated saving {saved} min ({pct:.0f}%) is below {cfg['min_benefit_minutes']} min and "
                       f"{cfg['min_benefit_percent']}%"), None
    return True, f"{len(units)} units in {len(levels)} level(s): ~{serial} min serial, ~{parallel} min parallel", levels


def free_slots(ctrl: Any, task_id: str, policy_cfg: dict[str, int]) -> int:
    from .resources import limits
    from .util import now_ts

    rows = ctrl.store.query("SELECT t.ctx_json FROM worker_leases l JOIN tasks t ON t.task_id=l.task_id "
                            "WHERE l.expires_ts>? AND t.state='BUILDING' AND t.task_id<>?", (now_ts(), task_id))
    held = sum(running_units(json.loads(r["ctx_json"] or "{}")) for r in rows)
    # The ordinary build ceiling, no more: the build's own slot is one of these (its units replace it). It used to be
    # ceiling + 1, so with a ceiling of 2 and nothing else running a wave started 3 builders.
    return max(0, min(policy_cfg["max_units"], int(limits(ctrl.config)["max_concurrent_builds"]) - held))


def plan(ctrl: Any, task: dict[str, Any], policy: Any, cancel_event: threading.Event) -> None:
    from .stages.common import check_call

    cfg = settings(policy)
    assert cfg is not None
    contract, vrow, architecture = ctrl.contract(task)
    worktree = Path(task["worktree_path"])

    def prepare(attempt_dir: Path) -> Prepared:
        out = attempt_dir / "plan_out"
        out.mkdir()
        data = [f"ORIGINAL REQUEST:\n{ctrl.paths(task['task_id']).request.read_text(encoding='utf-8')}",
                f"ARCHITECTURE:\n{architecture}", f"CONTRACT:\n{json.dumps(contract, indent=1)}"]
        prompt = render(PLAN_BUILD, {"task_id": task["task_id"], "worktree_path": str(worktree),
                                     "output_dir": str(out)}, "\n\n".join(data))
        return Prepared(prompt, out, readable=[worktree, attempt_dir], writable=[out],
                        context={"task_id": task["task_id"]})

    outcome = run_agent(ctrl, task, policy, role="builder", purpose=PLAN_BUILD, profile="diagnostic",
                        prepare=prepare, cancel_event=cancel_event)
    failed = (outcome.result is not None and outcome.result.status in {"error", "timeout"}
              and outcome.result.error_kind != "malformed_output")
    if failed:  # the organizer is an optimization: its failure builds with the single builder, never blocks
        go, reason, levels = False, (f"organizer call failed ({outcome.result.error_kind}): "
                                     f"{outcome.result.error_detail[:300]}"), None
        parsed = None
    else:
        result = check_call(ctrl, task, outcome)  # budget exhaustion parks; a cancelled call is ignored
        if result is None:
            return
        parsed = result.parsed if not result.parse_error else None
        go, reason, levels = decide(parsed, contract, cfg, free_slots(ctrl, task["task_id"], cfg))
    assert outcome.attempt_dir is not None
    plan_path = outcome.attempt_dir / "build_plan.json"
    atomic_write_json(plan_path, {"plan": parsed, "parallel": go, "reason": reason,
                                  "levels": [[u["id"] for u in lv] for lv in levels or []]})
    par = {"decision": "parallel" if go else "single", "reason": reason, "plan_path": str(plan_path),
           "status": "planned" if go else "done"}
    ctrl.transition(task, "BUILDING", "build_plan_decided", {"decision": par["decision"], "reason": reason,
                                                             "call_id": outcome.call_id},
                    consume_call=outcome.call_id, format_retries_used=0, ctx={"parallel": par})


# ----- executing --------------------------------------------------------------------------------------------------
def _unit_dir(ctrl: Any, task: dict[str, Any], uid: str) -> Path:
    return ctrl.paths(task["task_id"]).root / "units" / uid


def _unit_worktree(udir: Path) -> Path:
    """A unique basename: git names a worktree's admin directory after it."""
    return udir / f"{udir.parent.parent.name}-{udir.name}"


def _remove_unit_worktrees(ctrl: Any, task: dict[str, Any]) -> None:
    repo = Path(task["repo_path"])
    base = ctrl.paths(task["task_id"]).root / "units"
    if base.is_dir():
        with _WORKTREE_LOCK:
            for child in base.iterdir():
                wt = _unit_worktree(child)
                if wt.exists():
                    git(["worktree", "remove", "--force", str(wt)], repo, check=False)
            git(["worktree", "prune"], repo, check=False)


def _consume_stray_unit_calls(ctrl: Any, task_id: str) -> None:
    """A unit call that completed but was never used (a crash mid-run) must not be reused as any later call."""
    with ctrl.store.tx() as conn:
        conn.execute("UPDATE calls SET status='consumed' WHERE task_id=? AND status='completed' AND purpose LIKE ?",
                     (task_id, UNIT_PREFIX + "%"))


def fall_back(ctrl: Any, task: dict[str, Any], reason: str, pre_head: str | None) -> bool:
    worktree = Path(task["worktree_path"])
    _consume_stray_unit_calls(ctrl, task["task_id"])
    _remove_unit_worktrees(ctrl, task)
    if pre_head:
        reset_worktree(worktree, pre_head)
    par = {**state(task), "decision": "single", "status": "done", "fallback": True, "reason": reason,
           "units_running": 0}
    return ctrl.transition(task, "BUILDING", "parallel_build_abandoned", {"reason": reason[:1000]},
                           ctx={"parallel": par, "builder_mode": "initial"})


def _unit_section(unit: dict[str, Any], others: list[dict[str, Any]]) -> str:
    return ("PARALLEL UNIT: you build ONLY unit " + unit["id"] + f" ({unit['title']}) of this task, at the same time as "
            "other builders build the other units in their own copies. Create or edit only these paths: "
            + json.dumps(unit["owned_paths"]) + ". Any change outside them fails the unit. Requirements this unit "
            "delivers: " + json.dumps(unit["requirement_ids"]) + ".\nINSTRUCTIONS: " + unit["instructions"]
            + "\nOTHER UNITS (do not build them; use only the interfaces they are described to provide):\n"
            + json.dumps([{k: o[k] for k in ("id", "title", "owned_paths", "instructions")} for o in others],
                         indent=1)
            + "\nAfter all units are joined, an integration pass runs the full development checks. Run the checks "
              "that apply to your unit and list only your own files in changed_files.")


def _build_unit(ctrl: Any, task: dict[str, Any], policy: Any, unit: dict[str, Any], others: list[dict[str, Any]],
                start: str, integrated: Path | None, cancel_event: threading.Event,
                orch_cfg: dict[str, int] | None = None,
                units_root: Path | None = None,
                last_seen_times: dict[str, float] | None = None) -> tuple[bool, str, Path | None]:
    """(ok, detail, patch). Runs in its own thread with its own store connection."""
    from .stages.building import builder_inputs

    repo = Path(task["repo_path"])
    udir = _unit_dir(ctrl, task, unit["id"])
    wt = _unit_worktree(udir)

    def emit(event: str, **fields: Any) -> None:  # lifecycle telemetry written by the controller, never by the model
        if last_seen_times is not None:  # stall monitor measures silence since the last lifecycle event
            last_seen_times[unit["id"]] = time.time()
        if orch_cfg is not None and units_root is not None:
            _publish_event(units_root, {"event": event, "unit_id": unit["id"], **fields, "ts": time.time()})

    def stopped(reason: str) -> tuple[bool, str, Path | None]:
        emit("unit_stopped", reason=reason)
        return False, reason, None

    try:
        with _WORKTREE_LOCK:
            if wt.exists():
                git(["worktree", "remove", "--force", str(wt)], repo, check=False)
                remove_tree(wt)
            udir.mkdir(parents=True, exist_ok=True)
            git(["worktree", "add", "--detach", str(wt), start], repo)
        if integrated is not None and integrated.stat().st_size:
            git(["apply", "--whitespace=nowarn", str(integrated)], wt)
            git(["add", "-A"], wt)
            git(["commit", "-q", "--no-verify", "-m", "integrated units so far"], wt)

        def prepare(attempt_dir: Path) -> Prepared:
            prompt, context = builder_inputs(ctrl, task, slice_spec=unit["owned_paths"],
                                           requirement_ids=unit["requirement_ids"])
            prompt = prompt.replace(task["worktree_path"], str(wt)) + "\n\n" + _unit_section(unit, others)
            extra_readable: list[Path] = []
            extra_writable: list[Path] = []
            if orch_cfg is not None and units_root is not None:
                prompt += "\n\n" + _orch_question_instructions(unit["id"], units_root)
                extra_writable.append(units_root)
                extra_readable.append(udir)
            return Prepared(prompt, wt, context={**context, "worktree": str(wt), "unit_id": unit["id"]},
                            readable=extra_readable, writable=extra_writable)

        outcome = run_agent(ctrl, task, policy, role="builder", purpose=UNIT_PREFIX + unit["id"], profile="builder",
                            prepare=prepare, cancel_event=cancel_event)
        if outcome.call_id:
            with ctrl.store.tx() as conn:
                conn.execute("UPDATE calls SET status='consumed' WHERE call_id=? AND status='completed'",
                             (outcome.call_id,))
        if outcome.result is None:
            return stopped(outcome.budget_block or "no call was made")
        if outcome.result.status != "ok":
            emit("unit_stopped", reason=f"{outcome.result.error_kind}:{outcome.result.error_detail}"[:500])
            return False, f"call {outcome.call_id} {outcome.result.error_kind}: {outcome.result.error_detail}"[:500], None
        report = outcome.result.parsed if isinstance(outcome.result.parsed, dict) else {}
        if report.get("status") != "ready":
            return stopped(f"unit reported {report.get('status')!r}: {str(report.get('summary', ''))[:300]}")
        changed = sorted({e.path for e in status_entries(wt)})
        outside = [p for p in changed if not owns(unit, p)]
        if outside:
            return stopped(f"edited outside its paths: {outside[:10]}")
        if not changed:
            return stopped("changed nothing")
        patch = udir / "unit.patch"
        save_partial_diff(wt, patch)
        emit("unit_complete", files_changed=len(changed))
        return True, f"{len(changed)} file(s)", patch
    except Exception as exc:  # a unit's failure is the fallback's business, never the worker's crash
        emit("unit_error", error=f"{type(exc).__name__}:{exc}"[:500])
        return False, f"{type(exc).__name__}: {exc}"[:500], None
    finally:
        ctrl.store.close()


def execute(ctrl: Any, task: dict[str, Any], policy: Any, cancel_event: threading.Event) -> None:
    cfg = settings(policy) or DEFAULTS
    orch_cfg = orchestrator_settings(cfg)
    par = state(task)
    worktree = Path(task["worktree_path"])
    if par.get("status") == "executing":  # a crash or restart mid-run: start over with the single builder
        fall_back(ctrl, task, "the parallel run was interrupted", par.get("pre_head"))
        return
    if status_entries(worktree):
        fall_back(ctrl, task, "the task worktree was not clean before the units started", None)
        return
    saved = json.loads(Path(par["plan_path"]).read_text())
    units = {u["id"]: u for u in saved["plan"]["units"]}
    for u in units.values():
        u["owned_paths"] = [_norm(p) for p in u["owned_paths"]]
    levels = [[units[uid] for uid in level] for level in saved["levels"]]
    slots = free_slots(ctrl, task["task_id"], cfg)
    if slots < 2:
        fall_back(ctrl, task, "no free build slot for a second unit", None)
        return
    pre = head(worktree)
    if not ctrl.transition(task, "BUILDING", "parallel_build_started",
                           {"levels": saved["levels"], "slots": slots},
                           ctx={"parallel": {**par, "status": "executing", "pre_head": pre, "units_running": slots}}):
        return
    task = ctrl.task(task["task_id"])
    root = ctrl.paths(task["task_id"]).root / "units"
    root.mkdir(parents=True, exist_ok=True)

    # Stall monitor: tracks unit last-activity times (seeded at launch, refreshed on each lifecycle emit); emits lane_stall_detected but never cancels (L-009).
    unit_start_times: dict[str, float] = {}
    stall_stop = threading.Event()
    stall_thread: threading.Thread | None = None
    if orch_cfg:
        stall_thread = threading.Thread(
            target=_stall_monitor, args=(ctrl, task["task_id"], orch_cfg, unit_start_times, stall_stop),
            daemon=True, name="stall-monitor")
        stall_thread.start()

    orch: _OrchestratorSession | None = None
    if orch_cfg:
        orch = _OrchestratorSession(ctrl, task, policy, cancel_event, orch_cfg)

    outcomes: dict[str, str] = {}
    try:
        for n, level in enumerate(levels):
            integrated = None
            if n:
                integrated = root / f"integrated-{n}.patch"
                save_partial_diff(worktree, integrated)
            others = [u for u in units.values()]

            if orch is not None:
                orch.start(root, f"wave-{n}")

            if orch_cfg:
                for u in level:
                    unit_start_times[u["id"]] = time.time()

            with ThreadPoolExecutor(max_workers=slots) as pool:
                futures = {u["id"]: pool.submit(_build_unit, ctrl, task, policy, u,
                                                [o for o in others if o["id"] != u["id"]], pre, integrated,
                                                cancel_event, orch_cfg, root,
                                                unit_start_times if orch_cfg else None) for u in level}
                results = {uid: f.result() for uid, f in futures.items()}

            if orch_cfg:
                for uid in [u["id"] for u in level]:
                    unit_start_times.pop(uid, None)

            if orch is not None:
                orch.stop()  # drains the wave's records; the same session object carries its cursor to the next wave

            if cancel_event.is_set():
                _consume_stray_unit_calls(ctrl, task["task_id"])
                _remove_unit_worktrees(ctrl, task)
                return
            failed = {uid: detail for uid, (ok, detail, _) in results.items() if not ok}
            outcomes.update({uid: detail for uid, (_, detail, _) in results.items()})
            if failed:
                fall_back(ctrl, ctrl.task(task["task_id"]), "unit(s) failed: " + "; ".join(
                    f"{uid}: {d}" for uid, d in sorted(failed.items())), pre)
                return
            for uid in sorted(results):
                patch = results[uid][2]
                assert patch is not None
                try:
                    git(["apply", "--whitespace=nowarn", str(patch)], worktree)
                except Exception as exc:
                    fall_back(ctrl, ctrl.task(task["task_id"]), f"{uid}'s changes did not apply: {exc}"[:1000], pre)
                    return

            if orch_cfg:
                for uid in results:
                    _check_burn_rate(ctrl, task["task_id"], uid, orch_cfg["burn_rate_alert_tokens"])
    finally:
        stall_stop.set()
        if stall_thread:
            stall_thread.join(timeout=5)
        if orch is not None:
            orch.stop()

    _remove_unit_worktrees(ctrl, task)
    with ctrl.store.tx() as conn:
        add_event(conn, task["task_id"], "parallel_units_built", {"units": outcomes})
    ctrl.transition(task, "BUILDING", "parallel_units_integrated", {"units": sorted(outcomes)},
                    ctx={"parallel": {**state(task), "status": "integrated", "units_running": 0},
                         "builder_mode": "integration"})


def builder_section(task: dict[str, Any]) -> str | None:
    par = state(task)
    if par.get("status") != "integrated" or task["ctx"].get("builder_mode") != "integration":
        return None
    try:
        saved = json.loads(Path(par["plan_path"]).read_text())
    except (OSError, ValueError):
        return None
    return ("INTEGRATION: these units were built in parallel by separate builders and their changes are already "
            "applied in this worktree:\n" + json.dumps([{k: u[k] for k in ("id", "title", "owned_paths")}
                                                       for u in saved["plan"]["units"]], indent=1)
            + "\nJoin them into one working implementation of the whole contract: check the seams between units, "
              "fix what does not fit, run the full development checks, and write the builder report covering every "
              "changed file, the units' included.")

