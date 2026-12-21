"""Additive SQLite schema for resource claims and dependency admission."""

COORDINATION_DDL = """
CREATE TABLE IF NOT EXISTS coordination_claims (
  task_id TEXT NOT NULL, resource TEXT NOT NULL, mode TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (task_id, resource),
  CHECK (mode IN ('read','write'))
);
CREATE TABLE IF NOT EXISTS coordination_dependencies (
  task_id TEXT NOT NULL, depends_on TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on), CHECK (task_id <> depends_on)
);
CREATE TABLE IF NOT EXISTS coordination_leases (
  resource TEXT NOT NULL, task_id TEXT NOT NULL, lease_id TEXT NOT NULL,
  mode TEXT NOT NULL, generation INTEGER NOT NULL, expires_ts REAL NOT NULL, acquired_ts REAL NOT NULL,
  PRIMARY KEY (resource, task_id), UNIQUE (lease_id, resource)
);
CREATE TABLE IF NOT EXISTS coordination_generations (
  resource TEXT PRIMARY KEY, generation INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_coord_claims_resource ON coordination_claims(resource, mode);
CREATE INDEX IF NOT EXISTS ix_coord_deps_dep ON coordination_dependencies(depends_on);
"""
