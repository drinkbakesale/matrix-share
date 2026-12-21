"""Bounded repair routing. Counters live in the task row and never reset on restart.

Past the policy limits and the one Astra diagnostic, a repair runs only against a grant: first the policy's standing
grants (`standing_repair_grants`, automatic), then explicit user grants (`buildctl resume TASK --grant-repairs N`).
Each grant is consumed by one repair, so the loop stays bounded."""

from __future__ import annotations

from typing import Any, Callable

from ..policy import Policy
from ..util import sha256_json


def review_fingerprint(review: dict[str, Any]) -> str:
    """What the review says is broken: for each blocking finding its requirements, kind and cited files, plus the
    defect rows. Not finding ids: the controller renumbers every new finding per round (L1-1, A2-1), so the same
    defect reported again hashed differently and the same-failure stop never saw it, while one extra finding made an
    unchanged failure look new."""
    from ..review import location_file

    return sha256_json({
        "findings": sorted([sorted(f["requirement_ids"]), f["kind"],
                            sorted({location_file(loc) for loc in f["source_locations"]})]
                           for f in review["findings"] if f["severity"] == "blocking"),
        "defects": sorted(r["requirement_id"] for r in review["requirement_findings"] if r["status"] == "defect"),
    })


# How many times the builder may be sent one identical failure (same fingerprint) outside a recovery cycle. A review
# repair resets the per-review verification allowance, so without this an unchanged failure returned whenever a review
# sat between attempts (2026-09-28 records: one fingerprint sent to the builder 6 times on t-20260915-0e8a8ea2).
SAME_FAILURE_REPAIRS = 2


def failure_seen(task: dict[str, Any], fingerprint: str) -> int:
    return int((task["ctx"].get("failure_counts") or {}).get(fingerprint, 0))


def _counted(task: dict[str, Any], fingerprint: str) -> dict[str, Any]:
    counts = dict(task["ctx"].get("failure_counts") or {})
    counts[fingerprint] = counts.get(fingerprint, 0) + 1
    return {"failure_counts": counts}


def escalate_diagnosis(conn: Any, task: dict[str, Any], findings: list[dict[str, Any]], source: str) -> None:
    """The same failure after SAME_FAILURE_REPAIRS repairs: every later intervention on its families needs a level-2
    diagnosis. Written in the routing transition's own transaction (L-003), so a replay cannot lose or repeat it."""
    from ..diagnosis_ledger import escalate_findings

    escalate_findings(conn, task["task_id"], findings, f"same {source} failure after {SAME_FAILURE_REPAIRS} repairs")


def _round_end(source: str) -> dict[str, Any]:
    """A review repair taking this path is not a fix in place: it ends any earlier fix-in-place round (triage.py), so
    the next passing candidate is reviewed, not confirmed. A failing check inside a round is repaired within it."""
    from ..controller import DELETE

    return {"fix_in_place": DELETE, "triage": DELETE} if source == "review" else {}


def repair_grants(task: dict[str, Any], policy: Policy | None = None) -> dict[str, int]:
    """`granted` and `used` live in the task; `standing` comes from the task's policy (0 when not given)."""
    grants = task["ctx"].get("repair_grants") or {}
    standing = int(policy.data.get("standing_repair_grants", 0)) if policy is not None else 0
    return {"granted": int(grants.get("granted", 0)), "used": int(grants.get("used", 0)), "standing": standing}


def after_failure(ctrl: Any, task: dict[str, Any], policy: Policy, *, source: str, findings: list[dict[str, Any]],
                  fingerprint: str, consume_call: str | None = None, before: Callable[[Any], None] | None = None,
                  ctx_updates: dict[str, Any] | None = None, extra_fields: dict[str, Any] | None = None) -> bool:
    from ..coordinator import enabled

    if enabled(policy):
        return coordinated_repair(ctrl, task, policy, source=source, findings=findings, fingerprint=fingerprint,
                                  consume_call=consume_call, before=before, ctx_updates=ctx_updates,
                                  extra_fields=extra_fields)
    limits = policy["repair_limits"]
    ctx = {**(ctx_updates or {}), "last_failure_fingerprint": fingerprint, **_round_end(source)}
    fields = dict(extra_fields or {})
    payload = {"source": source, "findings": [f["id"] for f in findings], "fingerprint": fingerprint}
    grants = repair_grants(task, policy)
    total = grants["granted"] + grants["standing"]
    grant_left = grants["used"] < total
    counters = ({"repairs_since_review": task["repairs_since_review"] + 1} if source == "verification"
                else {"review_repair_rounds": task["review_repair_rounds"] + 1, "repairs_since_review": 0})

    repeated = failure_seen(task, fingerprint) >= SAME_FAILURE_REPAIRS

    def _before(conn: Any) -> None:
        if before is not None:
            before(conn)
        ctrl.upsert_findings(conn, task["task_id"], findings, f"controller_{source}", task["candidate_commit"])
        if repeated:
            escalate_diagnosis(conn, task, findings, source)

    def _repair(granted: bool = False) -> bool:
        body, repair_ctx = payload, {**ctx, "builder_mode": "repair", **_counted(task, fingerprint)}
        if granted:
            used = grants["used"] + 1
            body = {**payload, "granted_repair": used, "granted_repairs": total}
            repair_ctx["repair_grants"] = {"granted": grants["granted"], "used": used}
        return ctrl.transition(task, "BUILDING", "repair_requested", body, consume_call=consume_call,
                               before=_before, ctx=repair_ctx, **{**fields, **counters})

    if task["ctx"].get("diagnostic_fingerprint") == fingerprint:
        if grant_left:
            return _repair(granted=True)
        return ctrl.block(task, "repair_limit", "the same failure recurred after the Astra diagnostic; the controller "
                          "will not repeat an unsuccessful repair without an explicit repair grant",
                          consume_call=consume_call, before=_before, ctx=ctx)
    if (not repeated and source == "verification"
            and task["repairs_since_review"] < limits["builder_repairs_between_reviews"]):
        return _repair()
    if not repeated and source == "review" and task["review_repair_rounds"] < limits["review_repair_rounds"]:
        return _repair()
    if task["astra_diagnostics_used"] < limits["astra_diagnostics"] and task["ctx"].get("binding"):
        fields["astra_diagnostics_used"] = task["astra_diagnostics_used"] + 1
        exhausted = (f"the same {source} failure recurred after {SAME_FAILURE_REPAIRS} repairs" if repeated
                     else f"{source} repair allowance exhausted")
        reason = {"code": "repair_limit_exhausted",
                  "detail": f"{exhausted}. This diagnostic review is itself authorized to send "
                            "one more repair to the builder: if the defect is correctable within the frozen contract, "
                            "recommend repair with actionable findings; do not ask the user to authorize it.",
                  "source": "controller"}
        return ctrl.transition(task, "ASTRA_REVIEWING", "repair_limit_diagnostic", payload,
                               consume_call=consume_call, before=_before,
                               ctx={**ctx, "review_purpose": "diagnostic", "astra_reasons": [reason]}, **fields)
    if grant_left:
        return _repair(granted=True)
    return ctrl.block(task, "repair_limit", f"{source} repair allowance exhausted and the Astra diagnostic "
                      "allowance is used", consume_call=consume_call, before=_before, ctx=ctx)


def coordinated_repair(ctrl: Any, task: dict[str, Any], policy: Policy, *, source: str,
                       findings: list[dict[str, Any]], fingerprint: str, consume_call: str | None,
                       before: Callable[[Any], None] | None, ctx_updates: dict[str, Any] | None,
                       extra_fields: dict[str, Any] | None) -> bool:
    """Ordinary builder repairs stay with Claude; when they do not converge, the product obstruction goes to the
    recovery coordinator. There are no grants and no single Astra diagnostic: Astra directs bounded cycles."""
    from .. import episodes as eps
    from ..coordinator import handle, rules
    from ..failures import Failure

    limits = policy["repair_limits"]
    ctx = {**(ctx_updates or {}), "last_failure_fingerprint": fingerprint, **_round_end(source)}
    fields = dict(extra_fields or {})
    ids = [f["id"] for f in findings]
    conn = ctrl.store.conn()
    episode = eps.episode_for(conn, task["task_id"], "product")
    live = eps.live_cycle(conn, episode["episode_id"]) if episode and episode["status"] == eps.OPEN else None
    counters = ({"repairs_since_review": task["repairs_since_review"] + 1} if source == "verification"
                else {"review_repair_rounds": task["review_repair_rounds"] + 1, "repairs_since_review": 0})

    repeated = failure_seen(task, fingerprint) >= SAME_FAILURE_REPAIRS

    def record(conn: Any) -> None:
        if before is not None:
            before(conn)
        ctrl.upsert_findings(conn, task["task_id"], findings, f"controller_{source}", task["candidate_commit"])
        if repeated:
            escalate_diagnosis(conn, task, findings, source)

    def repair(event_fields: dict[str, Any], in_cycle: bool) -> bool:
        def run(conn: Any) -> None:
            record(conn)
            if in_cycle:
                cursor = conn.execute("UPDATE recovery_cycles SET builder_attempts=builder_attempts+1 WHERE "
                                      "episode_id=? AND ordinal=? AND status='executing' AND builder_attempts=?",
                                      (live["episode_id"], live["ordinal"], live["builder_attempts"]))
                if cursor.rowcount != 1:
                    from ..controller import _Abort
                    raise _Abort("recovery cycle changed while requesting a repair")
        payload = {"source": source, "findings": ids, "fingerprint": fingerprint,
                   **({"recovery_cycle": live["ordinal"]} if in_cycle else {})}
        return ctrl.transition(task, "BUILDING", "repair_requested", payload, consume_call=consume_call, before=run,
                               ctx={**ctx, "builder_mode": "repair", **_counted(task, fingerprint)},
                               **{**fields, **event_fields})

    from ..convergence import at_ceiling, ceiling_triage_or_stop

    in_cycle = live is not None and live["status"] == eps.EXECUTING
    if source == "review" and not in_cycle and at_ceiling(ctrl, task, policy):
        return ceiling_triage_or_stop(ctrl, task, policy, why="the review still finds failing checks",
                                      consume_call=consume_call, before=record, ctx=ctx)
    # Inside an executing cycle Astra has given new direction, so the cycle's own attempt bound applies. Outside one,
    # an identical failure the builder has already had twice goes to Astra-directed recovery, not back to the builder.
    if live is not None and live["status"] == eps.EXECUTING:
        if live["builder_attempts"] < rules(policy).builder_attempts_per_cycle:
            return repair(counters, in_cycle=True)
    elif repeated:
        pass
    elif source == "verification" and task["repairs_since_review"] < limits["builder_repairs_between_reviews"]:
        return repair(counters, in_cycle=False)
    elif source == "review" and task["review_repair_rounds"] < limits["review_repair_rounds"]:
        return repair(counters, in_cycle=False)
    failing = sorted(i[3:] for i in ids if i.startswith("VF-") and not i.startswith("VF-controller"))
    if repeated and not (live is not None and live["status"] == eps.EXECUTING):
        cause = (f"same {source} failure after {SAME_FAILURE_REPAIRS} repairs: " + ", ".join(ids[:10])) if ids \
            else f"same {source} failure after {SAME_FAILURE_REPAIRS} repairs"
    else:
        cause = (f"{source} failures did not converge: " + ", ".join(ids[:10])) if ids \
            else f"{source} requested repair"
    if not in_cycle and at_ceiling(ctrl, task, policy):
        # Another recovery cycle would be another round past the ceiling: triage or ask the user.
        return ceiling_triage_or_stop(ctrl, task, policy, why=cause, consume_call=consume_call, before=record, ctx=ctx)
    obstructing = sorted(f["finding_id"] for f in ctrl.open_findings(task["task_id"], blocking_only=True)
                         if not f["finding_id"].startswith("VF-"))
    failure = Failure("product_defect", "product", cause, cause, task["state"], "director",
                      raw={"source": source, "findings": ids, "failing_specs": failing, "fingerprint": fingerprint,
                           "blocking_findings": obstructing})
    return handle(ctrl, task, failure, resume_state="BUILDING", consume_call=consume_call, before=record,
                  ctx=ctx)
