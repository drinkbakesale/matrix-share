"""SQLite persistence: tasks, append-only events, compare-and-swap transitions, leases.

Connections are per thread (a connection is never shared across threads).
"""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from .util import BuildctlError, utc_now

DDL = """
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY, state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
  repo_path TEXT NOT NULL, base_ref TEXT NOT NULL, base_commit TEXT NOT NULL,
  branch TEXT, worktree_path TEXT, request_hash TEXT NOT NULL, policy_hash TEXT NOT NULL,
  models_json TEXT NOT NULL, provenance_json TEXT NOT NULL,
  contract_version INTEGER, candidate_commit TEXT, ctx_json TEXT NOT NULL DEFAULT '{}',
  blocked_reason TEXT, blocked_detail TEXT, resume_state TEXT, pending_decision_id TEXT,
  repairs_since_review INTEGER NOT NULL DEFAULT 0,
  review_repair_rounds INTEGER NOT NULL DEFAULT 0,
  astra_diagnostics_used INTEGER NOT NULL DEFAULT 0,
  format_retries_used INTEGER NOT NULL DEFAULT 0,
  accepted_by TEXT, created_at TEXT NOT NULL, created_ts REAL NOT NULL,
  deadline_ts REAL NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contract_versions (
  task_id TEXT NOT NULL, version INTEGER NOT NULL, contract_hash TEXT NOT NULL,
  suite_hash TEXT NOT NULL, dir_path TEXT NOT NULL, files_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (task_id, version)
);
CREATE TABLE IF NOT EXISTS candidates (
  task_id TEXT NOT NULL, commit_sha TEXT NOT NULL, contract_version INTEGER NOT NULL,
  parent_commit TEXT, manifest_path TEXT NOT NULL, manifest_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (task_id, commit_sha)
);
CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, role TEXT NOT NULL, stage TEXT NOT NULL,
  purpose TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT,
  resumed INTEGER NOT NULL DEFAULT 0, attempt_dir TEXT NOT NULL, status TEXT NOT NULL,
  task_version INTEGER NOT NULL, pre_snapshot TEXT, pid INTEGER, pgid INTEGER, proc_start TEXT,
  exit_status TEXT, exit_code INTEGER, error_kind TEXT, error_detail TEXT,
  result_path TEXT, result_hash TEXT, usage_json TEXT, usage_known INTEGER NOT NULL DEFAULT 0,
  reported_model TEXT, started_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS verifications (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, verification_id TEXT NOT NULL,
  candidate_commit TEXT NOT NULL, binding_hash TEXT NOT NULL, binding_json TEXT NOT NULL,
  status TEXT NOT NULL, failure_class TEXT, result_path TEXT, result_hash TEXT,
  pid INTEGER, pgid INTEGER, proc_start TEXT, started_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, call_id TEXT NOT NULL, role TEXT NOT NULL,
  purpose TEXT NOT NULL, candidate_commit TEXT, binding_hash TEXT NOT NULL,
  recommendation TEXT, valid INTEGER NOT NULL, invalid_reasons_json TEXT NOT NULL,
  result_path TEXT, audit_selected INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS findings (
  task_id TEXT NOT NULL, finding_id TEXT NOT NULL, source TEXT NOT NULL, severity TEXT NOT NULL,
  kind TEXT NOT NULL, body_json TEXT NOT NULL, status TEXT NOT NULL, first_candidate TEXT,
  last_candidate TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (task_id, finding_id)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, type TEXT NOT NULL,
  payload_json TEXT NOT NULL, idempotency_key TEXT UNIQUE, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS budget_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, call_id TEXT, kind TEXT NOT NULL,
  role TEXT, stage TEXT, calls INTEGER NOT NULL DEFAULT 0, reserved_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT, usage_known INTEGER NOT NULL DEFAULT 0, seconds REAL NOT NULL DEFAULT 0,
  note TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviewer_certifications (
  cert_id TEXT PRIMARY KEY, reviewer_model TEXT NOT NULL, prompt_fingerprint TEXT NOT NULL,
  policy_hash TEXT NOT NULL, task_classes_json TEXT NOT NULL, evidence_path TEXT NOT NULL,
  evidence_hash TEXT NOT NULL, status TEXT NOT NULL, status_reason TEXT, approved_by TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS worker_leases (
  task_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, expires_ts REAL NOT NULL, heartbeat_ts REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, question_json TEXT NOT NULL,
  status TEXT NOT NULL, answer_json TEXT, created_at TEXT NOT NULL, answered_at TEXT
);
CREATE TABLE IF NOT EXISTS disagreements (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, routine_review_id TEXT NOT NULL,
  astra_review_id TEXT NOT NULL, cert_id TEXT, summary_json TEXT NOT NULL, status TEXT NOT NULL,
  resolution TEXT, material INTEGER, note TEXT, created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS oracle_approvals (
  task_id TEXT NOT NULL, spec_id TEXT NOT NULL, files_hash TEXT NOT NULL, contract_hash TEXT NOT NULL,
  review_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, spec_id, files_hash, contract_hash)
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_calls_task ON calls(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_verifications_binding ON verifications(task_id, binding_hash);
"""

# Ordered schema migrations, applied once each (PRAGMA user_version). Additive only: a database migrated here stays
# readable by the previous release, which ignores the new tables and columns (docs/RECOVERY_IMPLEMENTATION_REPORT.md, rollback).
MIGRATIONS: list[str] = [
    # 1: durable recovery coordinator (src/buildctl/coordinator.py) and scheduled waiting.
    """
    ALTER TABLE tasks ADD COLUMN wake_ts REAL;
    ALTER TABLE calls ADD COLUMN budget_pool TEXT NOT NULL DEFAULT 'normal';
    ALTER TABLE calls ADD COLUMN release_id TEXT;
    CREATE TABLE IF NOT EXISTS recovery_episodes (
      episode_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, incident_key TEXT NOT NULL, kind TEXT NOT NULL,
      component TEXT NOT NULL, origin_stage TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL,
      signature TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
      deterministic_used INTEGER NOT NULL DEFAULT 0, micro_repairs_used INTEGER NOT NULL DEFAULT 0,
      failed_cycles INTEGER NOT NULL DEFAULT 0, cycles_started INTEGER NOT NULL DEFAULT 0,
      escalation_round INTEGER NOT NULL DEFAULT 0, success_json TEXT NOT NULL DEFAULT '[]',
      observed_json TEXT NOT NULL DEFAULT '[]', original_binding_json TEXT NOT NULL,
      legacy_history_json TEXT, opened_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT,
      UNIQUE (task_id, incident_key)
    );
    CREATE TABLE IF NOT EXISTS recovery_cycles (
      episode_id TEXT NOT NULL, ordinal INTEGER NOT NULL, escalation_round INTEGER NOT NULL, status TEXT NOT NULL,
      director_call_id TEXT, plan_hash TEXT, plan_path TEXT, diagnosis TEXT, approach TEXT,
      actions_json TEXT NOT NULL DEFAULT '[]', resume_stage TEXT, success_json TEXT NOT NULL DEFAULT '[]',
      observed_json TEXT NOT NULL DEFAULT '[]', requires_user_json TEXT, base_binding_json TEXT,
      result_binding_json TEXT, outcome_detail TEXT, evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      builder_attempts INTEGER NOT NULL DEFAULT 0, plan_rejections INTEGER NOT NULL DEFAULT 0,
      calls_at_start INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, closed_at TEXT,
      PRIMARY KEY (episode_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS recovery_actions (
      action_id TEXT PRIMARY KEY, episode_id TEXT NOT NULL, cycle INTEGER, owner TEXT NOT NULL, kind TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '[]', idempotency_key TEXT NOT NULL UNIQUE, input_hash TEXT,
      output_hash TEXT, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, call_id TEXT,
      checkpoint_json TEXT, result_json TEXT, validation_json TEXT, authorization_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_failures (
      failure_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, episode_id TEXT, kind TEXT NOT NULL, component TEXT NOT NULL,
      cause TEXT NOT NULL, signature TEXT NOT NULL, source_stage TEXT NOT NULL, suspected_owner TEXT NOT NULL,
      confidence TEXT NOT NULL, detail_path TEXT, detail_hash TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notifications (
      dedupe_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_failures_task ON recovery_failures(task_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_wake ON tasks(state, wake_ts);
    """,
    # 2: external work started by verification checks (src/buildctl/external_jobs.py).
    """
    CREATE TABLE IF NOT EXISTS external_jobs (
      idempotency_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, verification_id TEXT NOT NULL,
      candidate_commit TEXT NOT NULL, binding_hash TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_run_id TEXT, last_result TEXT, checkpoint_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_external_jobs_task ON external_jobs(task_id, status);
    """,
    # 3: worker registry, drain and the installed release (src/buildctl/workers.py).
    """
    CREATE TABLE IF NOT EXISTS workers (
      worker_id TEXT PRIMARY KEY, release_id TEXT NOT NULL, pid INTEGER NOT NULL, proc_start TEXT NOT NULL,
      host TEXT NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, steps INTEGER NOT NULL DEFAULT 0,
      stopped_at TEXT, stop_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS controller_releases (
      release_id TEXT PRIMARY KEY, identity_json TEXT NOT NULL, installed_at TEXT NOT NULL, installed_by TEXT NOT NULL,
      current INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_one_current_release ON controller_releases(current) WHERE current=1;
    CREATE TABLE IF NOT EXISTS controller_flags (name TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TEXT NOT NULL);
    """,
    # 4: who builds a task: a worker's headless Claude call, or the interactive chat that submitted it
    # (src/buildctl/session.py).
    """
    ALTER TABLE tasks ADD COLUMN builder TEXT NOT NULL DEFAULT 'worker';
    """,
    # 5: each valid review's per-requirement verdicts, so a later round of the same reviewer role cannot re-open a
    # requirement it already verified without citing a changed location (stages/review_outcomes.py, review.py).
    """
    CREATE TABLE IF NOT EXISTS requirement_verdicts (
      task_id TEXT NOT NULL, review_id TEXT NOT NULL, role TEXT NOT NULL, requirement_id TEXT NOT NULL,
      status TEXT NOT NULL, candidate_commit TEXT NOT NULL, contract_hash TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (review_id, requirement_id)
    );
    CREATE INDEX IF NOT EXISTS ix_requirement_verdicts_task ON requirement_verdicts(task_id, role, requirement_id);
    """,
    # 6: hypothesis-driven diagnosis before repair (src/buildctl/diagnosis*.py): stable failure families, the
    # append-only hypothesis ledger, controller-run probes, authorization receipts, and the full structured recovery
    # diagnosis beside the readable summary the recovery_cycles.diagnosis column keeps.
    """
    CREATE TABLE IF NOT EXISTS diagnosis_subjects (
      task_id TEXT NOT NULL, subject_id TEXT NOT NULL, family_key TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, subject_id)
    );
    CREATE TABLE IF NOT EXISTS diagnosis_families (
      task_id TEXT NOT NULL, family_key TEXT NOT NULL, min_level INTEGER NOT NULL DEFAULT 0,
      interventions INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0, escalated_by TEXT,
      updated_at TEXT NOT NULL, PRIMARY KEY (task_id, family_key)
    );
    CREATE TABLE IF NOT EXISTS diagnosis_ledger (
      entry_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, family_key TEXT NOT NULL, seq INTEGER NOT NULL,
      kind TEXT NOT NULL, diagnosis_id TEXT, cause_key TEXT, status TEXT, body_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_diagnosis_ledger_family ON diagnosis_ledger(task_id, family_key, seq);
    CREATE TABLE IF NOT EXISTS diagnosis_probes (
      probe_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, attempt_key TEXT NOT NULL, record_hash TEXT NOT NULL,
      attempt INTEGER NOT NULL, status TEXT NOT NULL, argv_json TEXT NOT NULL, revision TEXT NOT NULL,
      exit_code INTEGER, complete INTEGER, failure TEXT, stdout_path TEXT, stdout_hash TEXT, stderr_path TEXT,
      stderr_hash TEXT, rerun_of TEXT, created_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_diagnosis_probes_attempt ON diagnosis_probes(attempt_key, record_hash, attempt);
    CREATE TABLE IF NOT EXISTS diagnosis_receipts (
      receipt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, subject_id TEXT NOT NULL, family_key TEXT NOT NULL,
      decision TEXT NOT NULL, revision TEXT NOT NULL, contract_hash TEXT, ledger_version INTEGER NOT NULL,
      record_hash TEXT NOT NULL, record_path TEXT NOT NULL, receipt_json TEXT NOT NULL, receipt_hash TEXT NOT NULL,
      source TEXT NOT NULL, status TEXT NOT NULL, delivered_commit TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_diagnosis_receipts_subject ON diagnosis_receipts(task_id, subject_id, status);
    CREATE TABLE IF NOT EXISTS diagnosis_evidence (
      task_id TEXT NOT NULL, bundle_key TEXT NOT NULL, root_path TEXT NOT NULL, index_json TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY (task_id, bundle_key)
    );
    ALTER TABLE recovery_cycles ADD COLUMN diagnosis_json TEXT;
    """,
    # 7: a lesson draft per repair that actually fixed something, captured in the transaction that observed the fix
    # and exported to the repository's .claude/lesson-drafts.jsonl right after (lesson_drafts.py).
    """
    CREATE TABLE IF NOT EXISTS lesson_drafts (
      draft_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, trigger TEXT NOT NULL, finding_id TEXT, episode_id TEXT,
      cycle INTEGER, raised_candidate TEXT, resolved_candidate TEXT, facts_json TEXT NOT NULL, created_at TEXT NOT NULL,
      exported_at TEXT, export_path TEXT, export_error TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_lesson_drafts_pending ON lesson_drafts(task_id, exported_at);
    """,
    # 8: immutable, task-scoped GPT migration journals.  The journal deliberately
    # lives beside controller state rather than in a Ruth checkout: preview/apply
    # must not make a source worktree part of its bookkeeping.
    """
    CREATE TABLE IF NOT EXISTS gpt_migration_receipts (
      receipt_id TEXT PRIMARY KEY, kind TEXT NOT NULL, repository TEXT NOT NULL,
      release_id TEXT NOT NULL, body_json TEXT NOT NULL, body_hash TEXT NOT NULL,
      preview_id TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gpt_migration_results (
      preview_id TEXT NOT NULL, task_id TEXT NOT NULL, body_json TEXT NOT NULL,
      body_hash TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (preview_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS ix_gpt_migration_receipts_preview
      ON gpt_migration_receipts(preview_id);
    -- A migration reservation is deliberately separate from a worker lease.  It
    -- fences the small interval in which a handover is copying a source tree.
    CREATE TABLE IF NOT EXISTS gpt_migration_locks (
      preview_id TEXT NOT NULL, task_id TEXT NOT NULL, generation TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY (preview_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS ix_gpt_migration_locks_task ON gpt_migration_locks(task_id);
    """,
    # 9: a reservation has an owner identity.  A second applier may wait for a
    # live capturer, but may take over a reservation whose process has died.
    # This is deliberately a migration rather than a best-effort convention in
    # the caller: older journals are safe to recover after an upgrade.
    """
    ALTER TABLE gpt_migration_locks ADD COLUMN owner_token TEXT;
    """,
]

# 10: reliable outcomes, shared-resource coordination and durable delivery. Additive for rollback.
from .delivery_schema import DDL as DELIVERY_DDL
from .coordination_schema import COORDINATION_DDL
from .effects_schema import EFFECTS_DDL
from .outcomes_schema import DDL as OUTCOMES_DDL
from .efficiency_schema import DDL as EFFICIENCY_DDL

MIGRATIONS.append(DELIVERY_DDL + COORDINATION_DDL + EFFECTS_DDL + OUTCOMES_DDL + EFFICIENCY_DDL)

TERMINAL_STATES = {"ACCEPTED", "CANCELLED"}
ACTIVE_STATES = {
    "QUEUED", "PLANNING", "CONTRACT_READY", "BUILDING", "VERIFYING", "REVIEWING", "ASTRA_REVIEWING", "RECOVERING",
}
# Parked until `wake_ts` (a scheduled dependency probe), never on the user.
SCHEDULED_STATES = {"WAITING_DEPENDENCY"}
# Stopped for the user: BLOCKED (legacy policies) or NEEDS_USER (after three failed Astra-directed recovery cycles).
USER_STATES = {"BLOCKED", "NEEDS_USER"}
ALL_STATES = ACTIVE_STATES | TERMINAL_STATES | SCHEDULED_STATES | USER_STATES
# `worker`: a worker runs the builder as a headless call. `session`: the interactive chat that submitted the task builds
# in the task worktree; workers never advance its BUILDING stage (src/buildctl/session.py).
BUILDERS = ("worker", "session")

_TASK_COLUMNS = {
    "state", "branch", "worktree_path", "contract_version", "candidate_commit", "ctx_json",
    "blocked_reason", "blocked_detail", "resume_state", "pending_decision_id", "repairs_since_review",
    "review_repair_rounds", "astra_diagnostics_used", "format_retries_used", "accepted_by", "deadline_ts",
    "policy_hash", "wake_ts", "models_json",
}


def _row(cursor: sqlite3.Cursor, row: tuple) -> dict[str, Any]:
    return {col[0]: row[i] for i, col in enumerate(cursor.description)}


class Store:
    def __init__(self, path: str | Path, read_only: bool = False):
        """read_only opens an existing database with mode=ro: no DDL, no pragmas that write, no new files."""
        self.path = Path(path)
        self.read_only = read_only
        self._local = threading.local()
        if read_only:
            if not self.path.is_file():
                raise BuildctlError(f"no controller database at {self.path}")
            version = schema_version(self.conn())
            if version < len(MIGRATIONS):
                raise BuildctlError(f"controller database schema {version} predates this release "
                                    f"({len(MIGRATIONS)}); start a worker or run `buildctl migrate-db` first")
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = self.conn()
        conn.executescript(DDL)
        migrate(conn)

    def conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            if self.read_only:
                conn = sqlite3.connect(f"{self.path.resolve().as_uri()}?mode=ro", uri=True, timeout=30,
                                       isolation_level=None)
            else:
                conn = sqlite3.connect(self.path, timeout=30, isolation_level=None)
            conn.row_factory = _row
            if not self.read_only:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute("PRAGMA synchronous=FULL")
            conn.execute("PRAGMA busy_timeout=30000")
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

    def query(self, sql: str, params: tuple | list = ()) -> list[dict[str, Any]]:
        return list(self.conn().execute(sql, params).fetchall())

    def one(self, sql: str, params: tuple | list = ()) -> dict[str, Any] | None:
        return self.conn().execute(sql, params).fetchone()

    def task(self, task_id: str) -> dict[str, Any] | None:
        row = self.one("SELECT * FROM tasks WHERE task_id=?", (task_id,))
        if row is not None:
            row["ctx"] = json.loads(row["ctx_json"])
            row["models"] = json.loads(row["models_json"])
            row["provenance"] = json.loads(row["provenance_json"])
        return row

    def events(self, task_id: str) -> list[dict[str, Any]]:
        rows = self.query("SELECT * FROM events WHERE task_id=? ORDER BY seq", (task_id,))
        for row in rows:
            row["payload"] = json.loads(row["payload_json"])
        return rows


def schema_version(conn: sqlite3.Connection) -> int:
    return int(conn.execute("PRAGMA user_version").fetchone()["user_version"])


def migrate(conn: sqlite3.Connection) -> int:
    """Apply pending migrations, each in one immediate transaction that re-reads the version first, so concurrent
    workers starting together apply each migration exactly once."""
    while schema_version(conn) < len(MIGRATIONS):
        conn.execute("BEGIN IMMEDIATE")
        try:
            current = schema_version(conn)
            if current < len(MIGRATIONS):
                for statement in (s.strip() for s in MIGRATIONS[current].split(";")):
                    if statement:
                        conn.execute(statement)
                conn.execute(f"PRAGMA user_version = {current + 1}")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        conn.execute("COMMIT")
    return schema_version(conn)


def add_event(conn: sqlite3.Connection, task_id: str | None, type_: str, payload: dict,
              key: str | None = None) -> bool:
    """Append an event. Returns False (and writes nothing) for a duplicate idempotency key."""
    try:
        conn.execute(
            "INSERT INTO events(task_id, type, payload_json, idempotency_key, created_at) VALUES (?,?,?,?,?)",
            (task_id, type_, json.dumps(payload, sort_keys=True), key, utc_now()),
        )
    except sqlite3.IntegrityError:
        return False
    return True


def cas_update(conn: sqlite3.Connection, task_id: str, expected_version: int, event_type: str,
               payload: dict, key: str | None = None, **fields: Any) -> bool:
    """Compare-and-swap task update plus its event, in the caller's transaction."""
    unknown = set(fields) - _TASK_COLUMNS
    if unknown:
        raise ValueError(f"unknown task columns: {sorted(unknown)}")
    if "state" in fields and fields["state"] not in ALL_STATES:
        raise ValueError(f"unknown state {fields['state']}")
    current = conn.execute("SELECT version FROM tasks WHERE task_id=?", (task_id,)).fetchone()
    if current is None or current["version"] != expected_version:
        return False
    if not add_event(conn, task_id, event_type, payload, key):
        return False
    fields["updated_at"] = utc_now()
    assignments = ", ".join(f"{name}=?" for name in fields)
    cursor = conn.execute(
        f"UPDATE tasks SET {assignments}, version=version+1 WHERE task_id=? AND version=?",
        [*fields.values(), task_id, expected_version],
    )
    if cursor.rowcount != 1:
        raise sqlite3.OperationalError("task version changed inside an immediate transaction")
    return True


def claim_lease(conn: sqlite3.Connection, task_id: str, worker_id: str, ttl: float, now: float) -> bool:
    row = conn.execute("SELECT worker_id, expires_ts FROM worker_leases WHERE task_id=?", (task_id,)).fetchone()
    if row is not None and row["worker_id"] != worker_id and row["expires_ts"] > now:
        return False
    conn.execute(
        "INSERT INTO worker_leases(task_id, worker_id, expires_ts, heartbeat_ts) VALUES (?,?,?,?) "
        "ON CONFLICT(task_id) DO UPDATE SET worker_id=excluded.worker_id, "
        "expires_ts=excluded.expires_ts, heartbeat_ts=excluded.heartbeat_ts",
        (task_id, worker_id, now + ttl, now),
    )
    return True


def renew_lease(conn: sqlite3.Connection, task_id: str, worker_id: str, ttl: float, now: float) -> bool:
    cursor = conn.execute(
        "UPDATE worker_leases SET expires_ts=?, heartbeat_ts=? WHERE task_id=? AND worker_id=?",
        (now + ttl, now, task_id, worker_id),
    )
    return cursor.rowcount == 1


def release_lease(conn: sqlite3.Connection, task_id: str, worker_id: str) -> None:
    conn.execute("DELETE FROM worker_leases WHERE task_id=? AND worker_id=?", (task_id, worker_id))
