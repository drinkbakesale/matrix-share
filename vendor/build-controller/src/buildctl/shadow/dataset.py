"""Report rows and leakage-free dataset export with frozen, cluster-preserving splits.

An example is one (decision, provider, revision). Its `input` is exactly what that provider was asked: the immutable
request snapshot bound to the invocation before the call (question, ordered actions, request node version, visible
completeness and brief), and only when the provider was actually sent it. Nothing is re-rendered or rebuilt from the
current NODES registry at export time; the capture's own node version is kept separately (metadata). A result with no
frozen request (legacy results shown the raw state before briefs existed, and results recorded before request
snapshots), a no-call gap (over the provider's limit, brief over budget or unavailable, source expired) and a job that
never ran keep their place in the splits (labels and shadow results still count), but only their decision class is
exported as input: question, actions, version and state are null, completeness is empty, and
metadata.projection_source gives the reason. The raw state is never exported as a model input, and no historical input is reconstructed.
Outcomes and labels live in `labels`/`metadata` and never enter `input`. Independent labels come only from
adjudicated paired replay; production choices may be exported explicitly as weak imitation labels, which are not
correctness. Splits keep each task (or repository family) cluster together, plus
every example sharing an exact state hash with it, ordered by time: retries, candidate variants and replay siblings
never straddle splits. Synthetic examples go to their own split and never into train/calibration/held-out.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from ..util import BuildctlError, sha256_json, utc_now
from . import labels as labels_mod
from .eligibility import SOURCE_EXPIRED, VIEW_GAPS, decision_gap
from .metrics import LEGACY_PROJECTION
from .protocol import INPUT_GAP_STATUSES, NODES
from .store import ShadowStore

EXPORT_SCHEMA = 1
SPLITS = ("train", "calibration", "heldout")
REDACTION_POLICY = ("secret-named environment values, bearer/API-key patterns and secret assignments replaced with "
                    "[REDACTED] at capture; environment values are never captured")


def latest_label(store: ShadowStore, decision_id: str, provider: str | None,
                 model_revision: str | None) -> dict[str, Any] | None:
    """The newest annotation for this decision that applies to this provider/revision (or to every provider)."""
    rows = store.query("SELECT * FROM annotations WHERE decision_id=? ORDER BY id DESC", (decision_id,))
    for row in rows:
        if row["provider"] not in (None, provider) or row["model_revision"] not in (None, model_revision):
            continue
        label = json.loads(row["label_json"])
        return {**label, "source": row["source"], "complete": bool(row["complete"]), "annotation_id": row["id"],
                "adjudicator": row["adjudicator"], "pair_id": row["pair_id"]}
    return None


def _columns(store: ShadowStore, table: str) -> set[str]:
    return {c["name"] for c in store.query(f"PRAGMA table_info({table})")}


def report_rows(store: ShadowStore) -> list[dict[str, Any]]:
    """Rows for metrics.summarize: one per live invocation and one per offline unit, production label joined from
    the source decision, outcome facts NOT used as labels. A live result recorded before briefs existed has projection
    legacy_raw (its provider was shown the raw state); its node version is the captured one.

    Shadow v3: each row carries its effective label (labels.effective_label: label_version, and `label_excluded` when
    the current policy cannot prove it) and `input_gap` when its Claude Code view is ineligible (eligibility.py),
    including results completed before v3. Both are derived read-only here; nothing in the store is rewritten, and the
    historical result stays visible (counted under `excluded`)."""
    out = []
    revs = labels_mod.revisions(store)
    gaps: dict[str, Any] = {}
    v2 = "brief_fingerprint" in _columns(store, "invocations")
    extra = ", i.brief_fingerprint, i.request_node_version" if v2 else ""
    for r in store.query("SELECT d.*, i.provider, i.model_revision, i.status AS shadow_status, i.choice, "
                         "i.confidence, i.queue_ms, i.service_ms, i.end_to_end_ms, i.cost" + extra + " FROM decisions d "
                         "JOIN invocations i ON i.decision_id = d.decision_id ORDER BY d.captured_ts, i.id"):
        label = latest_label(store, r["decision_id"], r["provider"], r["model_revision"])
        effective = labels_mod.effective_label(r, revs)
        gap = decision_gap(store, r, gaps)
        out.append({
            "decision_id": r["decision_id"], "task_id": r["task_id"], "decision_class": r["decision_class"],
            "node_version": r.get("request_node_version") or r["node_version"], "provider": r["provider"],
            "model_revision": r["model_revision"], "template_fingerprint": r["template_fingerprint"] or None,
            "brief_fingerprint": r.get("brief_fingerprint") or LEGACY_PROJECTION, "cohort": r["cohort"],
            "run_id": None, "captured_ts": r["captured_ts"], "actions": json.loads(r["actions_json"]),
            "label_version": effective["label_version"], "label_excluded": effective["excluded"],
            "input_gap": gap[0] if gap else None,
            "production_choice": effective["choice"],
            "production_status": effective["status"] or "unobserved",
            "shadow_choice": r["choice"], "shadow_status": r["shadow_status"], "confidence": r["confidence"],
            "label": label, "queue_ms": r["queue_ms"], "service_ms": r["service_ms"],
            "end_to_end_ms": r["end_to_end_ms"], "cost": r["cost"]})
    if "offline_units" in {t["name"] for t in store.query("SELECT name FROM sqlite_master WHERE type='table'")}:
        out += offline_rows(store, revs, gaps)
    return out


def offline_cohort(run_id: str, source_cohort: str) -> str:
    """The run plus the source's own cohort tail (node cohort and completeness), so complete and partial-context
    sources, or different node cohorts, are never pooled: offline/<run>/<node cohort>/<completeness>, and
    offline/backfill/<run>/... for backfilled sources."""
    parts = source_cohort.split("/")
    if source_cohort.startswith("offline/backfill/"):
        return "/".join(["offline", "backfill", run_id, *parts[2:]])
    return "/".join(["offline", run_id, *parts[1:]])


def offline_rows(store: ShadowStore, revs: dict[tuple[str, str], dict[str, Any]] | None = None,
                 gaps: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """One row per offline unit. A unit created under v3 is scored against the label frozen into it when its run was
    created (label_version/label_choice/label_status), so a later relabel never changes a completed run's score. A
    pre-v3 unit (no frozen label) joins the source decision's label as legacy. A source removed by retention keeps the
    unit's result but its label is `source_expired` (counted in n, never comparable); for a Claude Code unit the row is
    also an input-gap exclusion (`_pruned_source_gap`), so pruning never moves it into n."""
    out = []
    revs = labels_mod.revisions(store) if revs is None else revs
    gaps = {} if gaps is None else gaps
    frozen_cols = "label_version" in _columns(store, "offline_units")
    label_cols = ", d.label_version AS source_label_version" if "label_version" in _columns(store, "decisions") else ""
    for r in store.query("SELECT u.*, d.task_id, d.template_fingerprint, d.captured_ts AS source_ts, "
                         "d.production_status, d.production_choice, d.actions_json, d.state_hash, d.source_key"
                         + label_cols + " FROM offline_units u LEFT JOIN "
                         "decisions d ON d.decision_id = u.source_decision_id ORDER BY u.run_id, u.ordinal, u.id"):
        node = NODES.get(r["decision_class"])
        present = r["actions_json"] is not None
        if frozen_cols and r.get("label_version"):
            status = r["label_status"] or ""
            excluded = status[len("excluded:"):].strip() if status.startswith("excluded:") else None
            effective = {"label_version": r["label_version"], "choice": r["label_choice"],
                         "status": "ok" if excluded is None else "excluded", "excluded": excluded}
        else:  # a pre-v3 run: the source's own (legacy) label, never assumed current
            source = {"decision_id": r["source_decision_id"], "decision_class": r["decision_class"],
                      "production_choice": r["production_choice"], "production_status": r["production_status"],
                      "label_version": r.get("source_label_version")}
            legacy = labels_mod.effective_label({**source, "decision_id": None}, {})
            effective = {**legacy, "choice": r["production_choice"], "status": r["production_status"]}
        gap = decision_gap(store, {"decision_class": r["decision_class"], "state_hash": r["source_state_hash"]}, gaps) \
            if present else _pruned_source_gap(r)
        out.append({
            "decision_id": r["source_decision_id"], "task_id": r["task_id"], "decision_class": r["decision_class"],
            "node_version": r["request_node_version"], "provider": r["provider"], "model_revision": r["model_revision"],
            "template_fingerprint": r["template_fingerprint"] or None, "brief_fingerprint": r["brief_fingerprint"],
            "cohort": offline_cohort(r["run_id"], r["source_cohort"]), "run_id": r["run_id"],
            "captured_ts": r["source_ts"],
            "actions": json.loads(r["actions_json"]) if present else (node.action_ids if node else []),
            "label_version": effective["label_version"], "label_excluded": effective["excluded"] if present else None,
            "input_gap": gap[0] if gap else None,
            "production_choice": effective["choice"] if present else None,
            "production_status": (effective["status"] or "unobserved") if present else "source_expired",
            "shadow_choice": r["choice"], "shadow_status": r["status"], "confidence": r["confidence"],
            "label": None, "queue_ms": None, "service_ms": r["service_ms"], "end_to_end_ms": None, "cost": r["cost"]})
    return out


def _pruned_source_gap(unit: dict[str, Any]) -> tuple[str, str] | None:
    """The input gap of an offline unit whose source decision retention has removed. A gap the unit itself recorded
    (it never reached a provider for that reason) stays attributed; any other Claude Code unit can no longer prove its
    view eligible, so it is `source_expired`. Never None for a Claude Code class: a pruned source must not move a row
    from an exclusion back into n or the coverage denominators. Controller classes keep their documented treatment
    (counted in n, never comparable)."""
    from .protocol import CLAUDE_CODE_NODES

    if unit["decision_class"] not in CLAUDE_CODE_NODES:
        return None
    if unit["status"] in VIEW_GAPS or unit["status"] == SOURCE_EXPIRED:
        return unit["status"], "recorded by the unit before its source was removed by retention"
    return SOURCE_EXPIRED, "source decision removed by retention; its view can no longer be checked"


class _Union:
    def __init__(self) -> None:
        self.parent: dict[str, str] = {}

    def find(self, x: str) -> str:
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: str, b: str) -> None:
        self.parent[self.find(a)] = self.find(b)


NOT_SENT = frozenset({"pending", "leased", "dropped", "expired"})


INPUT_FIELDS = ("decision_class", "node_version", "question", "actions", "state", "completeness")


def model_input(store: ShadowStore, row: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None, str]:
    """(request fields, brief fingerprint, source) for an exported model input: the frozen request snapshot, only when
    the provider was sent it. (None, fingerprint or None, reason) otherwise; nothing is synthesized here."""
    status = row.get("shadow_status")
    if status in INPUT_GAP_STATUSES:
        return None, row.get("brief_fingerprint"), f"not sent: {status}"
    if status in NOT_SENT:
        return None, row.get("brief_fingerprint"), f"not sent: job {status}"
    if not row.get("request_hash"):
        return None, None, (f"unavailable: no frozen request recorded for this invocation ({LEGACY_PROJECTION} or "
                            "pre-snapshot result); its question, actions and input are not reconstructed")
    try:
        snap = store.get_json(row["request_hash"])
    except (OSError, ValueError, BuildctlError) as exc:
        return None, row.get("brief_fingerprint"), f"unavailable: request snapshot unreadable ({type(exc).__name__})"
    return {k: snap["request"][k] for k in INPUT_FIELDS}, snap.get("brief_fingerprint"), "admitted"


def model_input_state(store: ShadowStore, row: dict[str, Any]) -> tuple[str | None, str | None, str]:
    """The exported brief text alone (see model_input)."""
    request, fingerprint, source = model_input(store, row)
    return (request["state"] if request else None), fingerprint, source


def examples(store: ShadowStore, *, include_weak: bool = False, cutoff: str | None = None,
             adversarial: set[str] | None = None) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    rows, exclusions = [], []
    revs = labels_mod.revisions(store)
    gaps: dict[str, Any] = {}
    v2 = "request_hash" in _columns(store, "invocations")
    for r in store.query("SELECT d.*, i.provider, i.model_revision, i.status AS shadow_status, i.choice, "
                         "i.confidence" + (", i.brief_hash, i.brief_fingerprint, i.request_hash, i.request_node_version"
                                           if v2 else "") + " FROM decisions d "
                         "JOIN invocations i ON i.decision_id = d.decision_id ORDER BY d.captured_ts, i.id"):
        example_id = f"{r['decision_id']}:{r['provider']}:{r['model_revision']}"
        if cutoff and r["captured_at"] > cutoff:
            exclusions.append({"id": example_id, "reason": "captured after the export cutoff"})
            continue
        request, fingerprint, source = model_input(store, r)
        label = latest_label(store, r["decision_id"], r["provider"], r["model_revision"])
        independent = label if label and label["complete"] and label["source"] == "paired_replay" else None
        # v3: the weak label is the effective one under its version; an unprovable label is not exported as one, and
        # an ineligible view keeps its exact historical input with the reason it is disqualified
        effective = labels_mod.effective_label(r, revs)
        gap = decision_gap(store, r, gaps)
        rows.append({
            "example_id": example_id, "decision_id": r["decision_id"],
            # unavailable: only the class is known; question, actions, version and state stay null and no completeness
            # field is shown (nothing is reconstructed)
            "input": request or {"decision_class": r["decision_class"], "node_version": None, "question": None,
                                 "actions": None, "state": None, "completeness": {}},
            "labels": {"independent": independent,
                       "weak_production": ({"choice": effective["choice"], "kind": "imitation_not_correctness",
                                            "label_version": effective["label_version"]}
                                           if include_weak and effective["status"] == "ok" and not effective["excluded"]
                                           else None)},
            "metadata": {"task_id": r["task_id"], "repo_family": r["repo_family"], "captured_at": r["captured_at"],
                         "captured_ts": r["captured_ts"], "cohort": r["cohort"], "synthetic": bool(r["synthetic"]),
                         "provider": r["provider"], "model_revision": r["model_revision"],
                         "template_fingerprint": r["template_fingerprint"], "state_hash": r["state_hash"],
                         "brief_fingerprint": fingerprint, "projection_source": source,
                         "input_available": request is not None, "capture_node_version": r["node_version"],
                         "request_node_version": request["node_version"] if request else None,
                         "request_hash": r.get("request_hash"),
                         "shadow_status": r["shadow_status"], "shadow_choice": r["choice"],
                         "confidence": r["confidence"], "production_status": r["production_status"],
                         "label_version": effective["label_version"], "label_excluded": effective["excluded"],
                         "input_gap": gap[0] if gap else None,
                         "adversarial": r["decision_id"] in (adversarial or set())}})
    return rows, exclusions


def assign_splits(rows: list[dict[str, Any]], fractions: tuple[float, float, float],
                  group_by: str = "task") -> dict[str, list[dict[str, Any]]]:
    if group_by not in {"task", "repository"} or abs(sum(fractions) - 1.0) > 1e-9:
        raise BuildctlError("group_by must be task|repository and fractions must sum to 1")
    union = _Union()
    for row in rows:
        meta = row["metadata"]
        union.union(row["example_id"], f"task:{meta['task_id']}")  # a task (or Claude Code session) never splits
        if group_by == "repository":
            union.union(row["example_id"], f"repo:{meta['repo_family']}")
        union.union(row["example_id"], f"state:{meta['state_hash']}")
        union.union(row["example_id"], f"decision:{row['decision_id']}")
    clusters: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        clusters.setdefault(union.find(row["example_id"]), []).append(row)
    out: dict[str, list[dict[str, Any]]] = {name: [] for name in (*SPLITS, "synthetic")}
    real = []
    for members in clusters.values():
        cluster_id = "cl-" + sha256_json(sorted(m["example_id"] for m in members))[7:23]
        for m in members:
            m["metadata"]["cluster"] = cluster_id
        if any(m["metadata"]["synthetic"] for m in members):
            out["synthetic"].extend(members)
        else:
            real.append(members)
    real.sort(key=lambda ms: min(m["metadata"]["captured_ts"] for m in ms))
    total = sum(len(ms) for ms in real)
    bounds = (fractions[0] * total, (fractions[0] + fractions[1]) * total)
    seen = 0
    for members in real:
        if any(m["metadata"]["adversarial"] for m in members):
            out["heldout"].extend(members)  # adversarial cases never train
            continue
        name = "train" if seen < bounds[0] else "calibration" if seen < bounds[1] else "heldout"
        out[name].extend(members)
        seen += len(members)
    return out


def export(store: ShadowStore, out_dir: Path, *, fractions: tuple[float, float, float] = (0.6, 0.2, 0.2),
           group_by: str = "task", include_weak: bool = False, cutoff: str | None = None,
           adversarial: set[str] | None = None) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=False)
    rows, exclusions = examples(store, include_weak=include_weak, cutoff=cutoff, adversarial=adversarial)
    splits = assign_splits(rows, fractions, group_by)
    manifest: dict[str, Any] = {
        "schema_version": EXPORT_SCHEMA, "created_at": utc_now(), "cutoff": cutoff, "group_by": group_by,
        "fractions": list(fractions), "redaction_policy": REDACTION_POLICY, "exclusions": exclusions,
        "label_provenance": {"independent": "adjudicated complete paired replay (annotations)",
                             "weak_production": "production choice, imitation only" if include_weak else "not exported"},
        "node_versions": {n.decision_class: n.version for n in NODES.values()},
        "model_revisions": sorted({f"{r['metadata']['provider']}@{r['metadata']['model_revision']}" for r in rows}),
        "template_fingerprints": sorted({r["metadata"]["template_fingerprint"] or "" for r in rows}),
        "input_fields": ["decision_class", "node_version", "question", "actions", "state", "completeness"],
        "input_state": "the frozen request snapshot each provider was sent (question, ordered actions, request node "
                       "version, visible completeness, brief); when none exists only decision_class is set and "
                       "metadata.projection_source says why; the raw captured state is never a model input",
        "inputs_unavailable": sorted(r["example_id"] for r in rows if r["input"]["state"] is None),
        "splits": {}}
    for name, members in splits.items():
        data = "".join(json.dumps(m, sort_keys=True) + "\n" for m in members).encode()
        (out_dir / f"{name}.jsonl").write_bytes(data)
        manifest["splits"][name] = {"file": f"{name}.jsonl", "sha256": "sha256:" + hashlib.sha256(data).hexdigest(),
                                    "ids": [m["example_id"] for m in members],
                                    "clusters": sorted({m["metadata"]["cluster"] for m in members})}
    check_disjoint(manifest)
    (out_dir / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, indent=1))
    digest = sha256_json(manifest)
    with store.tx() as conn:
        conn.execute("INSERT OR IGNORE INTO manifests(id, kind, body_hash, body_json, created_at) VALUES (?,?,?,?,?)",
                     (digest, "export", digest, json.dumps(manifest, sort_keys=True), utc_now()))
    return {"manifest_hash": digest, "counts": {k: len(v) for k, v in splits.items()}, "out_dir": str(out_dir)}


def check_disjoint(manifest: dict[str, Any]) -> None:
    seen: dict[str, str] = {}
    for name, split in manifest["splits"].items():
        for key in [*split["ids"], *(f"cluster:{c}" for c in split.get("clusters", []))]:
            if key in seen and seen[key] != name:
                raise BuildctlError(f"{key} appears in both {seen[key]} and {name}: splits must be disjoint")
            seen[key] = name


def load_split(out_dir: Path, name: str) -> tuple[dict[str, Any], str, list[dict[str, Any]]]:
    """Verify the manifest, disjointness and the split file's hash, then return (manifest, manifest hash, rows)."""
    manifest = json.loads((out_dir / "manifest.json").read_text())
    check_disjoint(manifest)
    split = manifest["splits"][name]
    data = (out_dir / split["file"]).read_bytes()
    if "sha256:" + hashlib.sha256(data).hexdigest() != split["sha256"]:
        raise BuildctlError(f"{split['file']} does not match the frozen manifest hash")
    rows = [json.loads(line) for line in data.decode().splitlines() if line]
    if [r["example_id"] for r in rows] != split["ids"]:
        raise BuildctlError(f"{split['file']} ids differ from the manifest")
    return manifest, sha256_json(manifest), rows
