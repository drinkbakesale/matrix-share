"""Additive schema for bounded repair context, capacity and delivery metrics."""

DDL = """
CREATE TABLE IF NOT EXISTS task_capsules (
  task_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS repair_history (
  attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, finding_id TEXT,
  failure_class TEXT NOT NULL, expected_json TEXT NOT NULL, observed_json TEXT NOT NULL,
  hypothesis TEXT NOT NULL, next_experiment TEXT NOT NULL, diagnosis_key TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_repair_history_task ON repair_history(task_id, finding_id, created_at);
CREATE TABLE IF NOT EXISTS provider_capacity (
  provider TEXT NOT NULL, account_key TEXT NOT NULL, cooldown_until REAL NOT NULL DEFAULT 0,
  active_calls INTEGER NOT NULL DEFAULT 0, lease_until REAL NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, PRIMARY KEY(provider, account_key)
);
CREATE TABLE IF NOT EXISTS efficiency_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, call_id TEXT,
  known_tokens INTEGER, unknown_tokens INTEGER NOT NULL DEFAULT 0, external_ops INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0, observed INTEGER NOT NULL DEFAULT 0, user_interventions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
"""


def install(conn) -> None:
    conn.executescript(DDL)
