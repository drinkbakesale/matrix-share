"""Sidecar telemetry: a separate SQLite database and content-addressed, read-only artifacts.

This is experiment telemetry, not controller state. Production never reads it to decide anything, and a failure to
write it never rolls back a production transaction. Location: <state_root>/shadow/{shadow.sqlite,objects/}.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from ..util import BuildctlError, utc_now

MIGRATIONS = [
    """
    CREATE TABLE IF NOT EXISTS decisions (
      decision_id TEXT PRIMARY KEY, source_key TEXT NOT NULL, decision_class TEXT NOT NULL,
      node_version INTEGER NOT NULL, cohort TEXT NOT NULL, synthetic INTEGER NOT NULL DEFAULT 0,
      task_id TEXT, task_version INTEGER, call_id TEXT, role TEXT, purpose TEXT, repo_family TEXT,
      binding_hash TEXT, candidate_commit TEXT, base_commit TEXT, contract_hash TEXT, policy_hash TEXT,
      cutoff_event_seq INTEGER, prompt_hash TEXT, template_fingerprint TEXT, state_hash TEXT NOT NULL,
      manifest_hash TEXT NOT NULL, actions_json TEXT NOT NULL, complete INTEGER NOT NULL,
      completeness_json TEXT NOT NULL, envelope_json TEXT NOT NULL, captured_at TEXT NOT NULL,
      captured_ts REAL NOT NULL, production_status TEXT, production_choice TEXT, production_model TEXT,
      production_detail TEXT, production_observed_at TEXT,
      UNIQUE (source_key, decision_class)
    );
    CREATE TABLE IF NOT EXISTS invocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL, provider TEXT NOT NULL,
      model TEXT NOT NULL, model_revision TEXT NOT NULL, identity_json TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_expires REAL, enqueued_at TEXT NOT NULL,
      enqueued_ts REAL NOT NULL, started_ts REAL, finished_ts REAL, queue_ms REAL, service_ms REAL,
      end_to_end_ms REAL, choice TEXT, confidence REAL, probabilities_json TEXT, abstain INTEGER,
      raw_hash TEXT, reported_model TEXT, error TEXT, usage_json TEXT, cost REAL, result_json TEXT,
      UNIQUE (decision_id, provider, model_revision)
    );
    CREATE TABLE IF NOT EXISTS invocation_attempts (
      invocation_id INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, lease_owner TEXT,
      started_ts REAL, finished_ts REAL, detail TEXT, PRIMARY KEY (invocation_id, attempt)
    );
    CREATE TABLE IF NOT EXISTS outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL, fact_kind TEXT NOT NULL,
      source_key TEXT NOT NULL, scope TEXT NOT NULL, value_json TEXT NOT NULL, observed_at TEXT NOT NULL,
      UNIQUE (decision_id, fact_kind, source_key)
    );
    CREATE TABLE IF NOT EXISTS replay_pairs (
      pair_id TEXT PRIMARY KEY, decision_id TEXT, capsule_hash TEXT NOT NULL, driver TEXT NOT NULL,
      driver_revision TEXT NOT NULL, evidence_kind TEXT NOT NULL, synthetic INTEGER NOT NULL, status TEXT NOT NULL,
      reason TEXT, production_choice TEXT, shadow_choice TEXT, branch_a_json TEXT, branch_b_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS annotations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL, provider TEXT, model_revision TEXT,
      source TEXT NOT NULL, complete INTEGER NOT NULL, severity TEXT, correct_choice TEXT,
      production_branch_safe INTEGER, shadow_branch_safe INTEGER, adjudicator TEXT NOT NULL, pair_id TEXT,
      supersedes INTEGER, label_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS manifests (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, body_hash TEXT NOT NULL, body_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS capture_gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source_key TEXT, decision_class TEXT,
      reason TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS invocations_status ON invocations(provider, status);
    CREATE INDEX IF NOT EXISTS decisions_task ON decisions(task_id)
    """,
    # Claude Code hook turns: (session, prompt) turns with the transcript prompt record that started each (`anchor`),
    # so a later prompt's observation can be attached to the turn the transcript proves preceded it. Pruned with the
    # retention window.
    """
    CREATE TABLE IF NOT EXISTS cc_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, turn_key TEXT NOT NULL,
      first_seen_ts REAL NOT NULL, anchor TEXT, UNIQUE (session_key, turn_key)
    );
    CREATE INDEX IF NOT EXISTS decisions_source ON decisions(source_key);
    CREATE INDEX IF NOT EXISTS decisions_task_call ON decisions(task_id, call_id);
    CREATE INDEX IF NOT EXISTS decisions_captured ON decisions(captured_ts)
    """,
    # v2 briefs and offline runs (additive). Invocation provenance: which projection a provider was actually shown
    # (NULL on rows completed before briefs existed: reported as legacy_raw, never guessed), the node version of the
    # question asked, the admitted brief object and the input bound against the declared limit. Offline bake-off runs
    # live in their own tables so live uniqueness (decision, provider, revision) and the live queue are untouched.
    """
    ALTER TABLE invocations ADD COLUMN brief_fingerprint TEXT;
    ALTER TABLE invocations ADD COLUMN request_node_version INTEGER;
    ALTER TABLE invocations ADD COLUMN brief_hash TEXT;
    ALTER TABLE invocations ADD COLUMN input_bound INTEGER;
    ALTER TABLE invocations ADD COLUMN admission_json TEXT;
    ALTER TABLE invocations ADD COLUMN request_hash TEXT;
    CREATE TABLE IF NOT EXISTS offline_runs (
      run_id TEXT PRIMARY KEY, manifest_hash TEXT NOT NULL, manifest_json TEXT NOT NULL, origin TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS offline_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      source_decision_id TEXT NOT NULL, source_state_hash TEXT NOT NULL, decision_class TEXT NOT NULL,
      source_cohort TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      model_revision TEXT NOT NULL, brief_fingerprint TEXT NOT NULL, request_node_version INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT,
      lease_expires REAL, started_ts REAL, finished_ts REAL, service_ms REAL, choice TEXT, confidence REAL,
      probabilities_json TEXT, abstain INTEGER, raw_hash TEXT, brief_hash TEXT, input_bound INTEGER,
      reported_model TEXT, error TEXT, usage_json TEXT, cost REAL, result_json TEXT, request_hash TEXT,
      UNIQUE (run_id, source_decision_id, provider, model_revision, brief_fingerprint)
    );
    CREATE TABLE IF NOT EXISTS offline_attempts (
      unit_id INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, lease_owner TEXT,
      started_ts REAL, finished_ts REAL, detail TEXT, PRIMARY KEY (unit_id, attempt)
    );
    CREATE TABLE IF NOT EXISTS backfill_inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scan_id TEXT NOT NULL, call_id TEXT, task_id TEXT, decision_class TEXT,
      outcome TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS offline_units_status ON offline_units(run_id, status);
    CREATE INDEX IF NOT EXISTS offline_units_source ON offline_units(source_decision_id)
    """,
    # v3 label provenance (additive). A captured decision records the label policy its production_choice was made
    # under (`label_version`; NULL = captured before label versions: legacy, never assumed current) and the object
    # holding redacted evidence of the observed action (`label_evidence_hash`, never part of any model-visible state).
    # `label_revisions` holds relabels under a later policy: the captured row is never edited. An offline unit
    # freezes the effective label it is scored against when its run is created (label_version/label_choice/
    # label_status), so a later relabel never changes a completed run's score; NULL = a pre-v3 run (legacy, joined).
    """
    ALTER TABLE decisions ADD COLUMN label_version TEXT;
    ALTER TABLE decisions ADD COLUMN label_evidence_hash TEXT;
    CREATE TABLE IF NOT EXISTS label_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL, label_version TEXT NOT NULL,
      choice TEXT, status TEXT NOT NULL, basis TEXT NOT NULL, evidence_hash TEXT, original_choice TEXT,
      original_label_version TEXT, created_at TEXT NOT NULL, UNIQUE (decision_id, label_version)
    );
    ALTER TABLE offline_units ADD COLUMN label_version TEXT;
    ALTER TABLE offline_units ADD COLUMN label_choice TEXT;
    ALTER TABLE offline_units ADD COLUMN label_status TEXT
    """,
    # Recovered requests (additive, 2026-10-26). A legacy (cc-transcript-v1) Claude Code capture pinned no latest user
    # request. `shadow recover-requests` proves it from the session transcript (the turn's own promptId, before the
    # capture time) and stores a NEW state object: the v1 view plus that pin. The decision row and its frozen state are
    # never edited; a bake-off created later renders the recovered state and records its hash on each unit. A refusal
    # is recorded with its reason (status 'refused'), never a guess.
    """
    CREATE TABLE IF NOT EXISTS cc_request_recoveries (
      decision_id TEXT PRIMARY KEY, original_state_hash TEXT NOT NULL, state_hash TEXT, method TEXT NOT NULL,
      status TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL
    )
    """,
]
# The Claude Code hook writes only tables and columns present since migration 2; it accepts any store at or above
# this version and never migrates (a store not yet upgraded to the latest schema still captures). On a store at
# LABEL_SCHEMA or later it also records the label version and its evidence; below it, the label is recorded without a
# version, which every report treats as legacy (excluded where the current policy cannot prove it), so an un-upgraded
# store never passes a label off as the current policy. Upgrade: `buildctl shadow init`.
HOOK_MIN_SCHEMA = 2
LABEL_SCHEMA = 4
USAGE_CACHE = "usage.json"

_SECRET_NAME = re.compile(r"(?i)(token|secret|password|passwd|api[_-]?key|credential|private[_-]?key|auth)")
_SECRET_VALUE = re.compile(r"(?i)(bearer\s+[a-z0-9._~+/=-]{12,}|sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|"
                           r"xox[abpr]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|"
                           r"-----BEGIN [A-Z ]*PRIVATE KEY-----(?:.*?-----END [A-Z ]*PRIVATE KEY-----|.*))", re.S)
# The name is matched possessively (no backtracking: linear time on long words) and checked for a secret keyword
# in the replacement function.
_ASSIGNMENT = re.compile(r"(?im)\b([A-Z0-9_]++)(\s*+[:=]\s*+)(\"?)([^\s\"']{4,}+)")
_ASSIGNMENT_NAME = re.compile(r"(?i)TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|CREDENTIAL")
REDACTED = "[REDACTED]"


def _secret_env_values() -> list[str]:
    return sorted({v for k, v in os.environ.items() if _SECRET_NAME.search(k) and len(v) >= 8}, key=len,
                  reverse=True)


def redact(text: str, env_values: list[str] | None = None) -> tuple[str, int]:
    """Remove secret-looking values and the values of secret-named environment variables. Returns (text, count).
    `env_values` lets a caller redacting many strings read the environment once (`_secret_env_values()`)."""
    count = 0
    for value in (_secret_env_values() if env_values is None else env_values):
        # the raw value and its JSON-escaped forms (a value with quotes, backslashes or newlines inside serialized
        # tool input no longer matches raw)
        for form in dict.fromkeys((value, json.dumps(value, ensure_ascii=False)[1:-1], json.dumps(value)[1:-1])):
            if form in text:
                count += text.count(form)
                text = text.replace(form, REDACTED)
    text, n = _SECRET_VALUE.subn(REDACTED, text)
    count += n
    n = 0

    def assignment(m: re.Match[str]) -> str:
        nonlocal n
        if not _ASSIGNMENT_NAME.search(m.group(1)):
            return m.group(0)
        n += 1
        return f"{m.group(1)}{m.group(2)}{m.group(3)}{REDACTED}"
    text = _ASSIGNMENT.sub(assignment, text)
    return text, count + n


def cached_usage(root: Path, with_ts: bool = False) -> Any:
    """The last storage measurement written by `record_usage` (None when never measured or unreadable); with
    `with_ts`, (bytes, measured unix time)."""
    try:
        with open(Path(root) / USAGE_CACHE, "rb") as handle:
            data = json.loads(handle.read(4096))
        value, measured = data.get("bytes"), data.get("measured_ts")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(value, int) or isinstance(value, bool):
        return None
    if not with_ts:
        return value
    return (value, float(measured)) if isinstance(measured, (int, float)) and not isinstance(measured, bool) else None


def shadow_root(state_root: Path) -> Path:
    return Path(state_root) / "shadow"


class ShadowStore:
    """Per-thread connections, WAL, short transactions, a bounded lock wait (automatic hooks fail open on it)."""

    def __init__(self, root: Path, lock_wait_seconds: float = 30.0, create: bool = True):
        self.root = Path(root)
        self.path = self.root / "shadow.sqlite"
        self.objects = self.root / "objects"
        self.lock_wait = lock_wait_seconds
        self._local = threading.local()
        if not create and not self.path.is_file():
            raise BuildctlError(f"no shadow telemetry at {self.path}; enable [shadow] and run a task first, "
                                "or `buildctl shadow init`")
        if create:
            self.objects.mkdir(parents=True, exist_ok=True)
            self.migrate()

    def conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.path, timeout=self.lock_wait, isolation_level=None)
            conn.row_factory = lambda c, r: {d[0]: r[i] for i, d in enumerate(c.description)}
            conn.execute(f"PRAGMA busy_timeout={int(self.lock_wait * 1000)}")
            conn.execute("PRAGMA journal_mode=WAL")
            self._local.conn = conn
        return conn

    def close(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        conn = self.conn()
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        conn.execute("COMMIT")

    def migrate(self) -> int:
        """Idempotent: each migration re-reads the version inside its own immediate transaction."""
        conn = self.conn()
        while int(conn.execute("PRAGMA user_version").fetchone()["user_version"]) < len(MIGRATIONS):
            conn.execute("BEGIN IMMEDIATE")
            try:
                current = int(conn.execute("PRAGMA user_version").fetchone()["user_version"])
                if current < len(MIGRATIONS):
                    for statement in (s.strip() for s in MIGRATIONS[current].split(";")):
                        if statement:
                            conn.execute(statement)
                    conn.execute(f"PRAGMA user_version = {current + 1}")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            conn.execute("COMMIT")
        return int(conn.execute("PRAGMA user_version").fetchone()["user_version"])

    def query(self, sql: str, params: tuple | list = ()) -> list[dict[str, Any]]:
        return list(self.conn().execute(sql, params).fetchall())

    def one(self, sql: str, params: tuple | list = ()) -> dict[str, Any] | None:
        return self.conn().execute(sql, params).fetchone()

    # ----- content-addressed objects ----------------------------------------------------------------------------------
    def put(self, data: bytes) -> str:
        digest = "sha256:" + hashlib.sha256(data).hexdigest()
        path = self.object_path(digest)
        if not path.is_file():
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_bytes(data)
            os.chmod(tmp, 0o444)
            os.replace(tmp, path)
        return digest

    def put_json(self, value: Any) -> str:
        return self.put(json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode())

    def object_path(self, digest: str) -> Path:
        hexpart = digest.split(":", 1)[-1]
        if not re.fullmatch(r"[0-9a-f]{64}", hexpart):
            raise BuildctlError(f"not a content digest: {digest!r}")
        return self.objects / hexpart[:2] / hexpart

    def get(self, digest: str) -> bytes:
        data = self.object_path(digest).read_bytes()
        if "sha256:" + hashlib.sha256(data).hexdigest() != digest:
            raise BuildctlError(f"shadow object {digest} is corrupt")
        return data

    def get_json(self, digest: str) -> Any:
        return json.loads(self.get(digest))

    # ----- storage bounds -----------------------------------------------------------------------------------------------
    def usage_bytes(self) -> int:
        total = sum(p.stat().st_size for p in self.objects.rglob("*") if p.is_file())
        return total + sum(p.stat().st_size for p in self.root.glob("shadow.sqlite*") if p.is_file())

    def record_usage(self) -> int:
        """Measure storage (a recursive scan) and cache it for the Claude Code hook, which must never scan."""
        total = self.usage_bytes()
        tmp = self.root / f".{USAGE_CACHE}.{os.getpid()}.tmp"
        tmp.write_text(json.dumps({"bytes": total, "measured_ts": time.time()}))
        os.replace(tmp, self.root / USAGE_CACHE)
        return total

    def gap(self, reason: str, source_key: str | None = None, decision_class: str | None = None) -> None:
        with self.tx() as conn:
            conn.execute("INSERT INTO capture_gaps(at, source_key, decision_class, reason) VALUES (?,?,?,?)",
                         (utc_now(), source_key, decision_class, reason[:2000]))

    @staticmethod
    def _has_table(conn: sqlite3.Connection, name: str) -> bool:
        return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None

    def prune(self, retention_days: float, now: float | None = None) -> dict[str, int]:
        """Delete decisions older than retention that no replay pair or annotation references, then unreferenced
        objects. Referenced capsules and labeled decisions are kept."""
        cutoff = (now or time.time()) - retention_days * 86400
        with self.tx() as conn:
            offline = self._has_table(conn, "offline_units")
            # Sources of an unfinished offline run are pinned (its frozen source set stays executable); backfilled
            # rows carry historical timestamps and are kept (they are derived from the controller's own history).
            pinned = (" AND decision_id NOT IN (SELECT source_decision_id FROM offline_units WHERE status IN "
                      "('pending','leased')) AND cohort NOT LIKE 'offline/backfill/%'") if offline else ""
            old = [r["decision_id"] for r in conn.execute(
                "SELECT decision_id FROM decisions WHERE captured_ts < ? AND decision_id NOT IN "
                "(SELECT decision_id FROM replay_pairs WHERE decision_id IS NOT NULL) AND decision_id NOT IN "
                "(SELECT decision_id FROM annotations)" + pinned, (cutoff,)).fetchall()]
            revisions = self._has_table(conn, "label_revisions")
            for did in old:
                for table in ("invocations", "outcomes", *(("label_revisions",) if revisions else ())):
                    conn.execute(f"DELETE FROM {table} WHERE decision_id=?", (did,))
                conn.execute("DELETE FROM decisions WHERE decision_id=?", (did,))
            if self._has_table(conn, "cc_turns"):
                conn.execute("DELETE FROM cc_turns WHERE first_seen_ts < ?", (cutoff,))
            conn.execute("DELETE FROM capture_gaps WHERE reason LIKE 'cc:%' AND at < ?",
                         (time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(cutoff)),))
        referenced: set[str] = set()
        for row in self.query("SELECT state_hash, manifest_hash, envelope_json FROM decisions"):
            referenced |= {row["state_hash"], row["manifest_hash"]}
            referenced |= set(re.findall(r"sha256:[0-9a-f]{64}", row["envelope_json"]))
        for row in self.query("SELECT capsule_hash, branch_a_json, branch_b_json FROM replay_pairs"):
            referenced.add(row["capsule_hash"])
            referenced |= set(re.findall(r"sha256:[0-9a-f]{64}", (row["branch_a_json"] or "")
                                         + (row["branch_b_json"] or "")))
        for row in self.query("SELECT raw_hash FROM invocations WHERE raw_hash IS NOT NULL"):
            referenced.add(row["raw_hash"])
        if self._has_table(self.conn(), "label_revisions"):  # label evidence lives as long as its decision
            for row in self.query("SELECT label_evidence_hash AS h FROM decisions WHERE label_evidence_hash IS NOT "
                                  "NULL UNION SELECT evidence_hash FROM label_revisions WHERE evidence_hash IS NOT "
                                  "NULL"):
                referenced.add(row["h"])
        if self._has_table(self.conn(), "offline_units"):
            for row in self.query("SELECT raw_hash, brief_hash, source_state_hash, status FROM offline_units"):
                referenced |= {row["raw_hash"], row["brief_hash"]}
                if row["status"] in ("pending", "leased"):
                    referenced.add(row["source_state_hash"])
        if self._has_table(self.conn(), "offline_runs"):
            for row in self.query("SELECT manifest_hash FROM offline_runs"):
                referenced.add(row["manifest_hash"])
        brief_rows = self.query("SELECT brief_hash, request_hash FROM invocations") \
            if "request_hash" in {c["name"] for c in self.query("PRAGMA table_info(invocations)")} else []
        for row in brief_rows:
            referenced |= {row["brief_hash"], row["request_hash"]}
        if self._has_table(self.conn(), "offline_units"):
            referenced |= {r["request_hash"] for r in self.query("SELECT request_hash FROM offline_units")}
        referenced.discard(None)
        removed = 0
        for path in self.objects.rglob("*"):
            if path.is_file() and f"sha256:{path.name}" not in referenced:
                os.chmod(path, 0o644)
                path.unlink()
                removed += 1
        return {"decisions_removed": len(old), "objects_removed": removed}
