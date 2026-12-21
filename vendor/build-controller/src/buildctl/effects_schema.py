"""Additive SQLite schema for durable external effects."""
EFFECTS_DDL = """
CREATE TABLE IF NOT EXISTS external_effects (
  idempotency_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, adapter TEXT NOT NULL,
  parameter_hash TEXT NOT NULL, binding_json TEXT NOT NULL DEFAULT '{}', expected_revision TEXT, status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, effect_receipt_json TEXT, readback_json TEXT,
  last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_external_effects_task ON external_effects(task_id, status);
"""
