"""Additive SQLite schema for durable candidate delivery."""

DDL = r'''
CREATE TABLE IF NOT EXISTS delivery_enrollments (
  enrollment_id TEXT PRIMARY KEY, repo_path TEXT NOT NULL, destination_ref TEXT NOT NULL,
  destination_kind TEXT NOT NULL, environment_id TEXT NOT NULL, checks_json TEXT NOT NULL,
  authority_json TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_enrollment ON delivery_enrollments(repo_path, destination_ref, status);
CREATE TABLE IF NOT EXISTS delivery_records (
  delivery_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, candidate_commit TEXT NOT NULL,
  contract_hash TEXT NOT NULL, destination_identity TEXT NOT NULL, environment_identity TEXT NOT NULL,
  destination_ref TEXT NOT NULL, destination_kind TEXT NOT NULL, repo_path TEXT NOT NULL,
  base_commit TEXT NOT NULL, plan_json TEXT NOT NULL, plan_hash TEXT NOT NULL,
  state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_wake_ts REAL,
  detail TEXT, error_class TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(task_id, candidate_commit, destination_identity, environment_identity)
);
CREATE INDEX IF NOT EXISTS idx_delivery_queue ON delivery_records(state, next_wake_ts, created_at);
CREATE TABLE IF NOT EXISTS delivery_checks (
  delivery_id TEXT NOT NULL, check_id TEXT NOT NULL, argv_json TEXT NOT NULL,
  cwd TEXT NOT NULL, timeout_seconds REAL NOT NULL DEFAULT 300, status TEXT NOT NULL DEFAULT 'pending',
  result_json TEXT, result_hash TEXT, PRIMARY KEY(delivery_id, check_id)
);
CREATE TABLE IF NOT EXISTS delivery_operations (
  operation_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
  target_ref TEXT NOT NULL, expected_old_sha TEXT NOT NULL, integration_sha TEXT NOT NULL,
  candidate_commit TEXT NOT NULL, contract_hash TEXT NOT NULL, environment_identity TEXT NOT NULL,
  evidence_hash TEXT NOT NULL, state TEXT NOT NULL, error_class TEXT, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_receipts (
  receipt_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, delivery_id TEXT NOT NULL,
  task_id TEXT NOT NULL, target_ref TEXT NOT NULL, old_sha TEXT NOT NULL, new_sha TEXT NOT NULL,
  candidate_commit TEXT NOT NULL, evidence_hash TEXT NOT NULL, observed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
'''
