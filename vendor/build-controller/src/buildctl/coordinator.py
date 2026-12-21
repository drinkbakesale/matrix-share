"""The recovery coordinator: the one authority for technical failures when a task's policy has a `recovery` block.

The user is consulted only after three completed failed recovery cycles on the same obstruction, each directed by
Astra. A cycle is Astra's diagnosis and executable plan -> repair or rebuild of the affected component -> independent
rerun and review -> an outcome measured against the plan's success markers. Deterministic retries, Terra's scoped
micro-repairs, output corrections, provider waits and ordinary builder repairs are not cycles.

    failure ─► park (provider unavailable: WAITING_DEPENDENCY, bounded probes, never a cycle)
            └► episode for its component (reopened, never reset)
                 ├─ live cycle executing → that cycle failed → next cycle, or NEEDS_USER after the third
                 ├─ deterministic retry left → retry the stage
                 ├─ Terra micro-repair left (and the kind allows it) → RECOVERING/operate
                 └─ otherwise → RECOVERING/direct: Astra plans cycle N

Every decision commits in the same transaction as the task transition it causes, so a crash on either side of the
boundary neither double-counts a cycle nor repeats a completed side effect.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable

from . import episodes as eps
from .failures import DIRECTOR_FIRST, PARKING_KINDS, Failure
from .store import add_event
from .util import atomic_write_json, new_id, now_ts, sha256_file, utc_now

STAGES_AFTER_FAILURE = {"PLANNING", "CONTRACT_READY", "BUILDING", "VERIFYING", "REVIEWING", "ASTRA_REVIEWING",
                        "RECOVERING"}


@dataclass(frozen=True)
class Rules:
    max_failed_cycles: int = 3  # failed cycles that changed code (repair attempts)
    max_diagnosis_cycles: int = 4  # failed cycles that changed no code: diagnosis only or a rejected plan
    micro_repairs_before_astra: int = 2
    deterministic_retries: int = 1
    actions_per_cycle: int = 8
    builder_attempts_per_cycle: int = 2
    plan_corrections_per_cycle: int = 1
    reserved_calls: int = 24
    calls_per_cycle: int = 8
    wait_initial_seconds: float = 60.0
    wait_max_seconds: float = 3600.0
    wait_max_probes: int = 48


def enabled(policy: Any) -> bool:
    block = policy.data.get("recovery")
    return bool(block) and bool(block.get("enabled", True))


def rules(policy: Any) -> Rules:
    block = policy.data.get("recovery") or {}
    budget = block.get("budget") or {}
    wait = block.get("dependency_wait") or {}
    base = Rules()
    return Rules(
        max_failed_cycles=int(block.get("max_failed_cycles", base.max_failed_cycles)),
        max_diagnosis_cycles=int(block.get("max_diagnosis_cycles", base.max_diagnosis_cycles)),
        micro_repairs_before_astra=int(block.get("micro_repairs_before_astra", base.micro_repairs_before_astra)),
        deterministic_retries=int(block.get("deterministic_retries", base.deterministic_retries)),
        actions_per_cycle=int(block.get("actions_per_cycle", base.actions_per_cycle)),
        builder_attempts_per_cycle=int(block.get("builder_attempts_per_cycle", base.builder_attempts_per_cycle)),
        plan_corrections_per_cycle=int(block.get("plan_corrections_per_cycle", base.plan_corrections_per_cycle)),
        reserved_calls=int(budget.get("reserved_calls", base.reserved_calls)),
        calls_per_cycle=int(budget.get("calls_per_cycle", base.calls_per_cycle)),
        wait_initial_seconds=float(wait.get("initial_seconds", base.wait_initial_seconds)),
        wait_max_seconds=float(wait.get("max_seconds", base.wait_max_seconds)),
        wait_max_probes=int(wait.get("max_probes", base.wait_max_probes)),
    )


def success_markers(failure: Failure) -> list[str]:
    """What must be observed before an obstruction counts as cleared (acceptance always clears everything)."""
    component, raw = failure.component, failure.raw
    if component == "product":
        # The obstruction is the checks failing and the findings open when it was raised. A different defect found
        # after those are cleared is a new obstruction, not a failure of this repair: measured against whole-task
        # ACCEPTED, a cycle that fixed what it was opened for still counted as failed.
        markers = [f"spec_pass:{s}" for s in sorted(raw.get("failing_specs") or [])] + [
            f"finding_resolved:{f}" for f in sorted(raw.get("blocking_findings") or [])]
        return markers or ["state:ACCEPTED"]
    if component.startswith("spec:"):
        return [f"spec_pass:{s}" for s in component[5:].split(",")]
    if component.startswith("setup:"):
        return [f"setup_ok:{p}" for p in component[6:].split(",")]
    if component.startswith(("call:", "output:", "dependency:")):
        return [f"call_ok:{component.split(':', 1)[1]}"]
    if component in {"bundle", "context"}:
        return ["state:CONTRACT_READY"]
    if component.startswith(("controller:", "unknown:", "resources:")):
        return [f"left:{failure.source_stage}"]
    return ["state:ACCEPTED"]


def _write_detail(ctrl: Any, task_id: str, failure: Failure) -> tuple[str, str]:
    path = ctrl.paths(task_id).root / "recovery" / "failures" / f"{new_id('detail')}.json"
    atomic_write_json(path, {**failure.as_dict(), "recorded_at": utc_now()})
    return str(path), sha256_file(path)


def round_failures(conn: Any, task_id: str, episode: dict[str, Any], live: dict[str, Any]) -> tuple[int, int]:
    """(failed repair cycles, failed no-code cycles) in this round, counting the live cycle about to fail."""
    repairs, no_code = eps.round_counts(conn, task_id, episode)
    if eps.changed_code(conn, task_id, live):
        return repairs + 1, no_code
    return repairs, no_code + 1


SPIN_WINDOW_SECONDS = 600
SPIN_LIMIT = 30


def _spinning(ctrl: Any, task_id: str) -> str | None:
    """Why recovery is looping, or None: SPIN_LIMIT failures recorded within SPIN_WINDOW_SECONDS. Real recovery
    cycles take minutes each (model calls, checks), so this many in ten minutes is always a loop."""
    from datetime import datetime, timedelta, timezone

    since = (datetime.now(timezone.utc) - timedelta(seconds=SPIN_WINDOW_SECONDS)).isoformat(timespec="milliseconds")
    row = ctrl.store.one("SELECT COUNT(*) AS n FROM events WHERE task_id=? AND type='recovery_failure_recorded' AND "
                         "created_at>=?", (task_id, since))
    n = int(row["n"]) if row else 0
    return (f"{n} recovery failures recorded in the last {SPIN_WINDOW_SECONDS // 60} minutes"
            if n >= SPIN_LIMIT else None)


def calls_used(conn: Any, task_id: str) -> int:
    return int(conn.execute("SELECT COUNT(*) AS n FROM budget_entries WHERE task_id=? AND kind='reservation'",
                            (task_id,)).fetchone()["n"])


def handle(ctrl: Any, task: dict[str, Any], failure: Failure, *, resume_state: str | None = None,
           consume_call: str | None = None, before: Callable[[Any], None] | None = None,
           ctx: dict[str, Any] | None = None, fail_live: bool = False, escalate_now: bool = False) -> bool:
    """Route one typed failure. Returns the result of the transition it causes. `escalate_now`: the failed cycle
    ends the episode for the user whatever cycles remain (a director that found no authorized approach).

    The decision is computed from committed state before the transaction (a task has one lease holder); the
    transaction then applies it with guarded writes, so a replayed or concurrent transition changes nothing."""
    from .controller import _Abort

    policy = ctrl.policy(task)
    rule = rules(policy)
    spinning = _spinning(ctrl, task["task_id"])
    if spinning:
        # A failure that reopens recovery as fast as it closes is a controller loop, not a recovery: stop it where the
        # user sees it (2026-10-26/27: two builds logged ~24,000 recovery events in a day and filled the disk).
        return ctrl.block(task, "infrastructure_failure", f"recovery stopped: {spinning}. This is a controller loop; "
                          f"the last failure was {failure.kind} on {failure.component}: {failure.cause[:300]}",
                          resume_state=resume_state, consume_call=consume_call, before=before, ctx=ctx, hard=True)
    detail = _write_detail(ctrl, task["task_id"], failure)
    stage = resume_state if resume_state in STAGES_AFTER_FAILURE else (
        task["state"] if task["state"] in STAGES_AFTER_FAILURE else "VERIFYING")
    if failure.kind in PARKING_KINDS:
        return park(ctrl, task, failure, rule, stage, consume_call=consume_call, before=before, ctx=ctx, detail=detail)
    conn = ctrl.store.conn()
    existing = eps.episode_for(conn, task["task_id"], failure.incident_key)
    live = eps.live_cycle(conn, existing["episode_id"]) if existing else None
    episode_id = existing["episode_id"] if existing else new_id("ep")
    next_ordinal = (existing["cycles_started"] if existing else 0) + 1
    operator_ready = bool(task["models"].get("recovery_operator", {}).get("model"))
    decision_id = new_id("dec")
    if failure.kind == "capacity" and (failure.raw or {}).get("budget_kind") in {"total_calls", "reserve_calls"}:
        # The build's call allowance is spent: park visibly, once, for the user (accept, stop, or allow more calls).
        # This is not a failed cycle, and no recovery director is asked about a number.
        return park(ctrl, task, failure, rule, stage, consume_call=consume_call, before=before, ctx=ctx,
                    detail=detail, reason="capacity_exhausted", probe=False)

    if live is not None and (live["status"] == eps.EXECUTING or fail_live):
        failed, no_code = round_failures(conn, task["task_id"], existing, live)
        decision = "escalate" if (escalate_now or failed >= rule.max_failed_cycles
                                  or no_code >= rule.max_diagnosis_cycles) else "cycle_failed"
    elif live is not None or failure.owner == "director" or failure.kind in DIRECTOR_FIRST:
        decision = "direct"
    elif failure.owner == "controller" and (existing is None or existing["deterministic_used"]
                                             < rule.deterministic_retries):
        decision = "retry"
    elif operator_ready and (existing is None or existing["micro_repairs_used"] < rule.micro_repairs_before_astra):
        decision = "operate"
    else:
        decision = "direct"

    def record(conn: Any) -> None:
        if before is not None:
            before(conn)
        ep = eps.open_or_reopen(conn, task, failure, success_markers(failure), episode_id=episode_id)
        eps.record_failure(conn, task["task_id"], failure, episode_id, *detail)
        add_event(conn, task["task_id"], "recovery_failure_recorded",
                  {"episode_id": episode_id, "kind": failure.kind, "component": failure.component,
                   "owner": failure.owner, "decision": decision, "cause": failure.cause[:300]})
        if decision in {"cycle_failed", "escalate"}:
            protocol = bool((failure.raw or {}).get("protocol"))
            outcome = "the plan never passed validation" if protocol else "after the plan ran"
            if not eps.close_cycle(conn, task["task_id"], episode_id, live["ordinal"], eps.FAILED,
                                   f"{failure.kind} on {failure.component} {outcome}: {failure.cause}",
                                   product_failure=not protocol):
                raise _Abort(f"cycle {live['ordinal']} of {episode_id} was already closed")
        if decision == "escalate":
            create_escalation(ctrl, conn, task, eps.episode(conn, episode_id), failure, decision_id)
        elif decision == "cycle_failed" or (decision == "direct" and live is None):
            if eps.start_cycle(conn, ep, calls_used(conn, task["task_id"])) != next_ordinal:
                raise _Abort(f"episode {episode_id} started a cycle concurrently")
        elif decision == "retry":
            eps.bump(conn, episode_id, "deterministic_used")
        elif decision == "operate":
            eps.bump(conn, episode_id, "micro_repairs_used")

    base_ctx = {**(ctx or {}), "format_errors": None}
    payload = {"component": failure.component, "kind": failure.kind, "cause": failure.cause[:300]}
    if decision == "escalate":
        return ctrl.transition(task, "NEEDS_USER", "needs_user", {**payload, "failed_cycles": failed,
                                                                  "no_code_cycles": no_code,
                                                                  "decision_id": decision_id},
                               consume_call=consume_call, before=record, ctx=base_ctx, call_ok=False,
                               blocked_reason="needs_user", resume_state=stage, pending_decision_id=decision_id,
                               blocked_detail=f"Directed recovery failed on {failure.component} after "
                                              f"{failed} repair attempt(s) and {no_code} round(s) that changed no "
                                              f"code: {failure.cause}"[:8000])
    if decision == "retry":
        return ctrl.transition(task, stage, "recovery_retry", payload, consume_call=consume_call, before=record,
                               ctx=base_ctx, call_ok=False)
    if stage == "RECOVERING":
        stage = (task["ctx"].get("recovery") or {}).get("resume_state") or "VERIFYING"
    step = "operate" if decision == "operate" else "direct"
    cycle = None if step == "operate" else (live["ordinal"] if decision == "direct" and live else next_ordinal)
    pointer = {"episode_id": episode_id, "step": step, "resume_state": stage, "cycle": cycle, "corrections": 0}
    event = "recovery_cycle_failed" if decision == "cycle_failed" else "recovery_started"
    return ctrl.transition(task, "RECOVERING", event, {**payload, "step": step, "cycle": cycle},
                           consume_call=consume_call, before=record, ctx={**base_ctx, "recovery": pointer},
                           call_ok=False)


def create_escalation(ctrl: Any, conn: Any, task: dict[str, Any], episode: dict[str, Any], failure: Failure,
                      decision_id: str) -> str:
    """One NEEDS_USER record: every failed cycle, what each tried, and the smallest remaining decision."""
    from .decisions import create_decision

    history = []
    last_question = None
    staged_amendment = None
    for cycle in eps.cycles(conn, episode["episode_id"]):
        if cycle["escalation_round"] != episode["escalation_round"]:
            continue
        requires = json.loads(cycle["requires_user_json"]) if cycle["requires_user_json"] else None
        last_question = requires or last_question
        history.append({"cycle": cycle["ordinal"], "status": cycle["status"], "diagnosis": cycle["diagnosis"],
                        "approach": cycle["approach"], "outcome": cycle["outcome_detail"]})
    decision = (failure.raw or {}).get("decision") or {}
    if decision.get("staged_dir"):
        staged_amendment = decision["staged_dir"]
    options = ["guidance", "cancel"] + (["approve_amendment"] if staged_amendment else [])
    # A person may set aside a reviewer's judgment or human evidence, never a failed check: offer `waive` only when
    # the acceptance gate would take it (decisions.waiver_scope), and say what it would waive.
    from .decisions import waiver_scope
    try:
        waiver = waiver_scope(ctrl, task)
    except Exception as exc:  # noqa: BLE001 - shown to the user as the reason waive is unavailable
        waiver = {"findings": [], "requirement_ids": [], "specs": [], "problems": [f"waiver check failed: {exc}"]}
    extra: dict[str, Any] = {}
    if waiver is not None and not waiver["problems"]:
        options.append("waive")
        extra["waive"] = {k: waiver[k] for k in ("findings", "requirement_ids", "specs")}
    elif waiver is not None:
        extra["waive_unavailable"] = waiver["problems"][:10]
    smallest = (last_question or {}).get("question") or (
        f"Recovery of {episode['component']} failed {len(history)} times. Give direction for another attempt, "
        "or cancel the build.")
    question = {"summary": f"{episode['component']}: {failure.cause}"[:600], "cycles": history,
                "question": smallest, "options": options, "episode_id": episode["episode_id"],
                "escalation_round": episode["escalation_round"], "staged_dir": staged_amendment, **extra}
    create_decision(conn, ctrl.paths(task["task_id"]), task["task_id"], decision_id, "recovery_escalation", question)
    eps.set_episode_status(conn, task["task_id"], episode["episode_id"], eps.ESCALATED,
                           f"{len(history)} failed cycles")
    key = f"needs_user:{task['task_id']}:{episode['episode_id']}:{episode['escalation_round']}"
    conn.execute("INSERT OR IGNORE INTO notifications(dedupe_key, task_id, kind, payload_json, created_at) "
                 "VALUES (?,?,?,?,?)", (key, task["task_id"], "needs_user",
                                        json.dumps({"decision_id": decision_id}), utc_now()))
    return decision_id


def park(ctrl: Any, task: dict[str, Any], failure: Failure, rule: Rules, stage: str, *, consume_call: str | None,
         before: Callable[[Any], None] | None, ctx: dict[str, Any] | None, detail: tuple[str, str],
         reason: str = "provider_unavailable", probe: bool = True) -> bool:
    """Wait for a dependency with exponential backoff and a probe limit. Never a cycle, never a user question.
    Without `probe` (spent capacity) nothing is scheduled: an operator grant or cancellation ends the wait."""
    existing = eps.episode_for(ctrl.store.conn(), task["task_id"], failure.incident_key)
    episode_id = existing["episode_id"] if existing else new_id("ep")
    probes = existing["deterministic_used"] if existing and existing["status"] == eps.OPEN else 0
    circuit_open = not probe or probes >= rule.wait_max_probes
    delay = min(rule.wait_initial_seconds * (2 ** probes), rule.wait_max_seconds)
    wake = None if circuit_open else now_ts() + delay

    def record(conn: Any) -> None:
        if before is not None:
            before(conn)
        eps.open_or_reopen(conn, task, failure, success_markers(failure), episode_id=episode_id)
        eps.record_failure(conn, task["task_id"], failure, episode_id, *detail)
        eps.bump(conn, episode_id, "deterministic_used")

    waiting = {"episode_id": episode_id, "reason": reason, "resume_state": stage, "probes": probes + 1,
               "since": (task["ctx"].get("waiting") or {}).get("since") or utc_now(), "circuit_open": circuit_open,
               "cause": failure.cause[:300], "component": failure.component}
    return ctrl.transition(task, "WAITING_DEPENDENCY", "dependency_wait",
                           {"component": failure.component, "cause": failure.cause[:300], "probe": probes + 1,
                            "wake_in_seconds": None if circuit_open else round(delay, 1),
                            "circuit_open": circuit_open},
                           consume_call=consume_call, before=record, ctx={**(ctx or {}), "waiting": waiting},
                           call_ok=False, wake_ts=wake)


def fail_directed_cycle(ctrl: Any, task: dict[str, Any], episode: dict[str, Any], cycle: int, detail: str, *,
                        consume_call: str | None, requires_user: dict[str, Any] | None = None,
                        plan: dict[str, Any] | None = None, protocol: bool = False) -> bool:
    """Astra's direction ran but produced nothing executable (or only a question for the user): that cycle is a
    completed failed cycle, recorded with what Astra concluded. Next cycle, or NEEDS_USER after the last.

    `protocol`: the plan never passed validation. It changed no code, so it counts toward max_diagnosis_cycles (the
    work stays bounded), not max_failed_cycles; it is recorded as malformed_result and not as a failed product intervention, so it does not raise
    the diagnosis level later cycles must meet (diagnosis_recovery.min_level)."""
    pointer = task["ctx"].get("recovery") or {}
    staged = (requires_user or {}).get("staged_dir")
    raw: dict[str, Any] = {"decision": {"staged_dir": staged}} if staged else {}
    if protocol:
        raw["protocol"] = True
    failure = Failure("malformed_result" if protocol else episode["kind"], episode["component"], detail[:300], detail,
                      "RECOVERING", "director", raw=raw)

    from .diagnosis_recovery import as_json, summary

    diagnosis = (plan or {}).get("diagnosis")

    def before(conn: Any) -> None:
        # The full structured record goes to diagnosis_json; the text column keeps a readable summary (a dict never
        # reaches SQLite, and legacy text rows stay displayable).
        conn.execute("UPDATE recovery_cycles SET requires_user_json=?, diagnosis=?, diagnosis_json=?, approach=? "
                     "WHERE episode_id=? AND ordinal=?",
                     (json.dumps(requires_user) if requires_user else None, summary(diagnosis) or None,
                      as_json(diagnosis), str((plan or {}).get("approach") or "")[:4000] or None,
                      episode["episode_id"], cycle))

    # "No authorized approach" is final for this obstruction: t-20261015-cce4b976's director said so six cycles
    # running, each retry restating the refusal before the user was asked. It goes to the user on that cycle.
    return handle(ctrl, task, failure, resume_state=pointer.get("resume_state"), consume_call=consume_call,
                  before=before, ctx={"recovery_errors": None}, fail_live=True, escalate_now=requires_user is not None)
