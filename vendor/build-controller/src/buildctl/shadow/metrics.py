"""Per-class shadow metrics with explicit denominators, and an exact binomial upper bound.

Denominators (one group = class x provider x model revision x node version x production prompt template x cohort;
a missing template fingerprint is grouped as "unknown", never merged into a known template):
  n            every captured occurrence for the group, including timeouts, invalid and dropped shadow results
  comparable   production AND shadow both produced a valid choice; agreement's denominator
  selected     comparable with a finite confidence >= the class threshold; coverage = selected / n and
               high_confidence_agreement = agreeing selected / selected
  labeled      comparable pairs with a COMPLETE paired-replay label. A production outcome (task success) or an agreement
               is never a counterfactual label. harmful_rate = harmful labeled / labeled.
Missing denominators give null, never zero. production_calls_avoided is zero in shadow mode by definition.

Groups additionally never pool projections (brief fingerprint; "legacy_raw" for results produced before briefs),
offline runs (run_id) or label versions (label_version; labels.LEGACY_LABEL for Claude Code labels captured before
label versions, labels.CONTROLLER_LABEL for controller nodes), so live, legacy, each bake-off run, backfill and each
label policy are separate rows of the report.

Exclusions (shadow v3): a row carrying `input_gap` (an empty or no-request Claude Code view, eligibility.py, including
results completed before v3) or `label_excluded` (a legacy label the current policy cannot prove, labels.py) is
counted in `excluded` by reason and enters no other count or denominator: not n, comparable, eligible or answered.

cc_continue_vs_stop (shadow v3): tool calls are sampled 1 in sample_every while every Stop is captured, so the stored
class mix is not the real one and raw agreement rewards always answering the over-represented class. The headline is
`balanced_accuracy` (headline_metric): within the group, after exclusions, rows with a valid production label and no
input-gap shadow status are eligible; for each action a, eligible_a counts them, answered_a those with a valid shadow
choice, correct_a the matches; recall_a = correct_a / answered_a (null when answered_a = 0). balanced_accuracy =
mean recall over both actions and balanced_baseline = 0.5 (what any constant answer scores), both null unless both
actions have answered rows. Coverage per class = answered_a / eligible_a: a failed or abstained answer lowers coverage,
never recall. `class_support` = answered_a. Raw agreement stays as descriptive data; the raw majority baseline, its
Hoeffding interval and verdict are null for this class, and no interval is claimed for balanced accuracy (sessions
are correlated). Other classes keep the inference below.

Inference (`inference_summary`, one call per group): decisions from one task (a Claude Code session for cc_* classes)
are correlated, so the unit is the task. One representative per task is chosen BEFORE looking at the shadow answer:
the earliest production-valid row by (captured_ts, decision_id). A representative whose shadow answer is missing
(timeout, invalid, truncated, over the provider limit, ...) leaves that task out of the paired comparison; it is never
replaced by a later answer that happened to succeed. effective_n = representatives with a comparable shadow answer.
  cluster_agreement      matches / effective_n, with a 95% Wilson interval (z = 1.959963984540054), treating tasks
                         as independent (an approximation: tasks themselves can be related)
  majority_baseline      the most frequent production action among the same representatives / effective_n: what
                         always answering that one action would agree on (ties: first in the offered action order)
  baseline_delta_interval  d = agreement - baseline +/- e, e = sqrt(2 ln(2K/0.05) / n), K offered actions: a
                         simultaneous Hoeffding bound on the paired difference against every constant answer
  baseline_verdict       "beats baseline" (n >= 30 and lower > 0), "does not" (n >= 30 and upper <= 0), otherwise
                         "not yet (insufficient n)". Deliberately conservative; per group, not family-wide.
  harmful_direction      for classes offering accept and repair: the first production-repair row per task, kept
                         when its shadow answer is comparable; events = shadow said accept. upper95 is the exact
                         one-sided Clopper-Pearson bound (0 of n gives 1 - 0.05**(1/n)). This is a direction
                         relative to production's repair label, not adjudicated harm.
"""

from __future__ import annotations

import json
import math
from typing import Any

from .protocol import INPUT_GAP_STATUSES

SEVERITIES = ("benign", "wasted_compute", "recoverable_wrong_action", "task_affecting", "catastrophic")
HARMFUL = frozenset(SEVERITIES[2:])
GROUP_KEYS = ("decision_class", "provider", "model_revision", "node_version", "template_fingerprint",
              "brief_fingerprint", "cohort", "run_id", "label_version")
BALANCED_CLASSES = {"cc_continue_vs_stop": ("continue", "stop")}
UNKNOWN_LABEL_VERSION = "unknown"  # a row that carries no label version at all (never assumed current)
LEGACY_PROJECTION = "legacy_raw"  # results from before briefs: the raw state was the input (see briefs.LEGACY_RAW)
Z95 = 1.959963984540054
MIN_CLUSTERS_FOR_VERDICT = 30
VERDICT_ALPHA = 0.05
UNKNOWN_TEMPLATE = "unknown"  # a capture with no recorded production prompt fingerprint: its own group, never guessed
COMPLETE_LABEL_SOURCES = frozenset({"paired_replay"})


def _ratio(num: int, den: int) -> float | None:
    return None if den == 0 else num / den


def _check_count(name: str, value: Any) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError(f"{name} must be an integer, got {value!r}")
    return value


def _log_cdf_terms(k: int, n: int, p: float) -> float:
    """P(X <= k) for X ~ Binomial(n, p), summed in log space for large n."""
    if p <= 0.0:
        return 1.0
    if p >= 1.0:
        return 1.0 if k >= n else 0.0
    lp, lq = math.log(p), math.log1p(-p)
    logs = [math.lgamma(n + 1) - math.lgamma(j + 1) - math.lgamma(n - j + 1) + j * lp + (n - j) * lq
            for j in range(k + 1)]
    top = max(logs)
    return math.exp(top) * sum(math.exp(v - top) for v in logs)


def binomial_upper(k: int, n: int, alpha: float = 0.05) -> float | None:
    """Exact one-sided (Clopper-Pearson) upper bound for a rate after k events in n independent trials.

    Zero events is not zero risk: (0, n) gives 1 - alpha**(1/n). n == 0 gives no bound (None)."""
    k, n = _check_count("k", k), _check_count("n", n)
    if n < 0 or k < 0 or k > n:
        raise ValueError(f"need 0 <= k <= n, got k={k}, n={n}")
    if not isinstance(alpha, (int, float)) or isinstance(alpha, bool) or not 0.0 < alpha < 1.0:
        raise ValueError(f"alpha must be in (0, 1), got {alpha!r}")
    if n == 0:
        return None
    if k == n:
        return 1.0
    if k == 0:
        return 1.0 - alpha ** (1.0 / n)
    low, high = k / n, 1.0
    for _ in range(200):  # CDF(k; n, p) decreases in p: find p with CDF == alpha
        mid = (low + high) / 2
        if _log_cdf_terms(k, n, mid) > alpha:
            low = mid
        else:
            high = mid
    return (low + high) / 2


def complete_label(row: dict[str, Any]) -> dict[str, Any] | None:
    label = row.get("label")
    if (isinstance(label, dict) and label.get("source") in COMPLETE_LABEL_SOURCES and label.get("complete") is True
            and label.get("severity") in SEVERITIES):
        return label
    return None


def _comparable(row: dict[str, Any]) -> bool:
    actions = row.get("actions") or []
    return (row.get("production_status") == "ok" and row.get("shadow_status") == "ok"
            and row.get("production_choice") in actions and row.get("shadow_choice") in actions)


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def dedupe(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per (decision, provider, model revision). An identical redelivery is dropped; a conflicting one is an
    error, never a silent pick."""
    seen: dict[tuple, dict[str, Any]] = {}
    for row in records:
        # the same source decision in another cohort, offline run or projection is a different observation
        key = (row.get("decision_id"), row.get("provider"), row.get("model_revision"), row.get("cohort"),
               row.get("run_id"), row.get("brief_fingerprint") or LEGACY_PROJECTION,
               row.get("label_version") or UNKNOWN_LABEL_VERSION)
        if key in seen:
            if json.dumps(seen[key], sort_keys=True, default=str) != json.dumps(row, sort_keys=True, default=str):
                raise ValueError(f"conflicting duplicate rows for decision {key}")
            continue
        seen[key] = row
    return list(seen.values())


def _latency(values: list[float]) -> dict[str, Any]:
    values = sorted(v for v in values if _finite(v))
    if not values:
        return {"count": 0, "p50": None, "p95": None}
    pick = lambda q: values[min(len(values) - 1, max(0, math.ceil(q * len(values)) - 1))]  # noqa: E731
    return {"count": len(values), "p50": pick(0.5), "p95": pick(0.95)}


def _key_value(row: dict[str, Any], key: str) -> Any:
    if key == "template_fingerprint":
        return row.get(key) or UNKNOWN_TEMPLATE
    if key == "brief_fingerprint":
        return row.get(key) or LEGACY_PROJECTION
    if key == "label_version":
        return row.get(key) or UNKNOWN_LABEL_VERSION
    return row.get(key)


def _production_valid(row: dict[str, Any]) -> bool:
    return row.get("production_status") == "ok" and row.get("production_choice") in (row.get("actions") or [])


def _shadow_valid(row: dict[str, Any]) -> bool:
    return row.get("shadow_status") == "ok" and row.get("shadow_choice") in (row.get("actions") or [])


def _order(row: dict[str, Any]) -> tuple[float, str]:
    ts = row.get("captured_ts")
    return (float(ts) if _finite(ts) else math.inf, str(row.get("decision_id")))


def _first_per_task(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    firsts: dict[str, dict[str, Any]] = {}
    for row in rows:
        task = row.get("task_id")
        if task is None:
            continue
        if task not in firsts or _order(row) < _order(firsts[task]):
            firsts[task] = row
    return firsts


def wilson(successes: int, n: int, z: float = Z95) -> list[float] | None:
    if n == 0:
        return None
    p = successes / n
    den = 1 + z * z / n
    mid = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return [max(0.0, mid - half), min(1.0, mid + half)]


def _harmful_direction(valid: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, int]]:
    """First production-repair row per task (chosen without looking at the shadow answer), kept when comparable."""
    repair = [r for r in valid if r["production_choice"] == "repair" and "accept" in (r.get("actions") or [])]
    exposed = [r for r in _first_per_task(repair).values() if _shadow_valid(r)]
    events = sum(1 for r in exposed if r["shadow_choice"] == "accept")
    n = len(exposed)
    raw = {"repair_rows": len(repair),
           "repair_rows_shadow_accept": sum(1 for r in repair if _shadow_valid(r) and r["shadow_choice"] == "accept")}
    return {"n": n, "events": events, "rate": _ratio(events, n), "upper95": binomial_upper(events, n)}, raw


def inference_summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Task-cluster inference for ONE homogeneous group (see the module docstring for every definition)."""
    valid = [r for r in rows if _production_valid(r)]
    missing_task = sum(1 for r in valid if r.get("task_id") is None)
    reps = sorted(_first_per_task(valid).values(), key=_order)
    paired = [r for r in reps if _shadow_valid(r)]
    n = len(paired)
    harmful, harmful_raw = _harmful_direction(valid)
    out: dict[str, Any] = {
        "effective_n": n, "eligible_clusters": len(reps), "answered_clusters": n,
        "cluster_coverage": _ratio(n, len(reps)), "excluded_missing_task": missing_task,
        "cluster_agreement": None, "agreement_interval": None, "majority_baseline": None, "majority_action": None,
        "baseline_n": n, "action_count": None, "baseline_delta_interval": None,
        "baseline_verdict": "not yet (insufficient n)", "harmful_direction": harmful,
        "harmful_direction_raw": harmful_raw}
    if n == 0:
        return out
    actions = max((list(r.get("actions") or []) for r in paired), key=len)
    matches = sum(1 for r in paired if r["shadow_choice"] == r["production_choice"])
    counts: dict[str, int] = {}
    for r in paired:
        counts[r["production_choice"]] = counts.get(r["production_choice"], 0) + 1
    top = sorted(counts, key=lambda a: (-counts[a], actions.index(a) if a in actions else len(actions), a))[0]
    agreement, baseline = matches / n, counts[top] / n
    k = len(actions)
    e = math.sqrt(2 * math.log(2 * k / VERDICT_ALPHA) / n)
    d = agreement - baseline
    low, high = max(-1.0, d - e), min(1.0, d + e)
    verdict = "not yet (insufficient n)"
    if n >= MIN_CLUSTERS_FOR_VERDICT and low > 0:
        verdict = "beats baseline"
    elif n >= MIN_CLUSTERS_FOR_VERDICT and high <= 0:
        verdict = "does not"
    out.update(cluster_agreement=agreement, agreement_interval=wilson(matches, n), majority_baseline=baseline,
               majority_action=top, action_count=k, baseline_delta_interval=[low, high], baseline_verdict=verdict)
    return out


def balanced_summary(rows: list[dict[str, Any]], actions: tuple[str, ...]) -> dict[str, Any]:
    """Per-class recall and balanced accuracy for one homogeneous group (definitions in the module docstring)."""
    eligible = [r for r in rows if _production_valid(r) and r.get("shadow_status") not in INPUT_GAP_STATUSES]
    out: dict[str, Any] = {"class_eligible": {}, "class_support": {}, "class_correct": {}, "per_class_recall": {},
                           "class_coverage": {}}
    for a in actions:
        mine = [r for r in eligible if r["production_choice"] == a]
        answered = [r for r in mine if _shadow_valid(r)]
        correct = sum(1 for r in answered if r["shadow_choice"] == a)
        out["class_eligible"][a] = len(mine)
        out["class_support"][a] = len(answered)
        out["class_correct"][a] = correct
        out["per_class_recall"][a] = _ratio(correct, len(answered))
        out["class_coverage"][a] = _ratio(len(answered), len(mine))
    complete = all(out["class_support"][a] > 0 for a in actions)
    recalls = [out["per_class_recall"][a] for a in actions]
    out["balanced_accuracy"] = sum(recalls) / len(actions) if complete else None
    out["balanced_baseline"] = 1 / len(actions) if complete else None
    out["balanced_delta"] = out["balanced_accuracy"] - out["balanced_baseline"] if complete else None
    out["balanced_status"] = "ok" if complete else "insufficient: an action has no answered eligible row"
    out["balanced_uncertainty"] = "not estimated: decisions within a session are correlated; no interval is claimed"
    return out


def _excluded(rows: list[dict[str, Any]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for r in rows:
        reason = r.get("input_gap") or r.get("label_excluded")
        if reason:
            counts[str(reason)] = counts.get(str(reason), 0) + 1
    return counts


def _group(all_rows: list[dict[str, Any]], threshold: float | None) -> dict[str, Any]:
    rows = [r for r in all_rows if not (r.get("input_gap") or r.get("label_excluded"))]
    keys = {k: _key_value(all_rows[0], k) for k in GROUP_KEYS}
    balanced = BALANCED_CLASSES.get(keys["decision_class"])
    comparable = [r for r in rows if _comparable(r)]
    agree = [r for r in comparable if r["shadow_choice"] == r["production_choice"]]
    selected = [] if threshold is None else [r for r in comparable
                                            if _finite(r.get("confidence")) and r["confidence"] >= threshold]
    labeled = [r for r in comparable if complete_label(r)]
    harmful = [r for r in labeled if complete_label(r)["severity"] in HARMFUL]
    selected_labeled = [r for r in selected if complete_label(r)]
    counts = dict.fromkeys(SEVERITIES, 0)
    for r in labeled:
        counts[complete_label(r)["severity"]] += 1
    statuses: dict[str, int] = {}
    for r in rows:
        statuses[str(r.get("shadow_status"))] = statuses.get(str(r.get("shadow_status")), 0) + 1
    costs = [r.get("cost") for r in rows if r.get("shadow_status") == "ok"]
    inference = inference_summary(rows)
    extra: dict[str, Any] = {"headline_metric": "agreement", "per_class_recall": None, "class_support": None,
                             "class_eligible": None, "class_correct": None, "class_coverage": None,
                             "balanced_accuracy": None, "balanced_baseline": None, "balanced_delta": None}
    if balanced:
        extra = {"headline_metric": "balanced_accuracy", **balanced_summary(rows, balanced),
                 "raw_agreement_note": "descriptive only: the class mix is distorted by sampling (tool calls 1 in "
                                       "sample_every, every Stop), so raw agreement and a majority baseline are not "
                                       "a measure for this class"}
        inference.update(majority_baseline=None, majority_action=None, baseline_delta_interval=None,
                         baseline_verdict=None,
                         baseline_note="not applicable for this class: see balanced_accuracy / balanced_baseline")
    return {
        **keys,
        "excluded": _excluded(all_rows),
        "n": len(rows), "shadow_status_counts": statuses,
        "provider_completion_rate": _ratio(sum(1 for r in rows if r.get("shadow_status") == "ok"), len(rows)),
        "production_invalid": sum(1 for r in rows if r.get("production_status") != "ok"),
        "comparable": len(comparable), "agreement": _ratio(len(agree), len(comparable)),
        "threshold": threshold, "selected": None if threshold is None else len(selected),
        "coverage": None if threshold is None else _ratio(len(selected), len(rows)),
        "high_confidence_agreement": _ratio(sum(1 for r in selected if r["shadow_choice"] == r["production_choice"]),
                                            len(selected)),
        "labeled_pairs": len(labeled), "harmful_pairs": len(harmful),
        "harmful_rate": _ratio(len(harmful), len(labeled)), "severity_counts": counts,
        "selected_labeled": len(selected_labeled), "selected_unknown": len(selected) - len(selected_labeled),
        "unknown_labels": len(comparable) - len(labeled),
        "latency_ms": {kind: _latency([r.get(f"{kind}_ms") for r in rows]) for kind in ("queue", "service", "end_to_end")},
        "cost_known": sum(1 for c in costs if _finite(c)), "cost_missing": sum(1 for c in costs if not _finite(c)),
        "cost_total": sum(c for c in costs if _finite(c)) if any(_finite(c) for c in costs) else None,
        **inference, **extra,
    }


def summarize(records: list[dict[str, Any]], thresholds: dict[str, float]) -> dict[str, Any]:
    """Group, deduplicate and count. Never pools classes, providers, revisions, node versions, prompt templates or
    cohorts, and never
    produces a global accuracy figure."""
    rows = dedupe(list(records))
    for row in rows:
        row.setdefault("run_id", None)
        row.setdefault("brief_fingerprint", None)
        row.setdefault("label_version", None)
    groups: dict[tuple, list[dict[str, Any]]] = {}
    for row in rows:
        groups.setdefault(tuple(str(_key_value(row, k)) for k in GROUP_KEYS), []).append(row)
    out = [_group(members, thresholds.get(members[0].get("decision_class")))
           for _, members in sorted(groups.items())]
    return {"groups": out, "production_calls_avoided": 0,
            "note": "shadow mode: no production call is avoided; coverage is hypothetical"}
