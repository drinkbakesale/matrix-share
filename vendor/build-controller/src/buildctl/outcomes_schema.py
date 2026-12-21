"""Additive SQLite schema for quality, delivery and finding disposition truth.

This schema deliberately keeps the three dimensions separate.  The controller may
install :data:`DDL` in its normal migration list; ``install`` is also useful to
small offline tools and tests.
"""

from __future__ import annotations

DDL = """
CREATE TABLE IF NOT EXISTS review_artifact_hashes (
  review_id TEXT PRIMARY KEY, artifact_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outcome_overrides (
  task_id TEXT PRIMARY KEY, disposition TEXT NOT NULL,
  accepted_by TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL,
  candidate_commit TEXT, contract_version INTEGER
);
CREATE TABLE IF NOT EXISTS finding_successors (
  task_id TEXT NOT NULL, finding_id TEXT NOT NULL, successor_task_id TEXT,
  successor_finding_id TEXT NOT NULL, relation TEXT NOT NULL DEFAULT 'deferred',
  contract_hash TEXT, evidence_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, finding_id, successor_task_id, successor_finding_id)
);
CREATE INDEX IF NOT EXISTS ix_finding_successors_target
  ON finding_successors(successor_task_id, successor_finding_id);
"""


def install(conn) -> None:
    """Install the additive tables on an open SQLite connection."""
    conn.executescript(DDL)
