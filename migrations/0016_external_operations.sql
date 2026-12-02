-- W4b R5 external operations (docs/audit/plans/w4b-r5-operation-contract-2026-12-01.md).
-- The table is also in the baseline (src/core/schema.sql), so it is created
-- idempotently here. The marker columns exist only in this migration: SQLite
-- cannot add a column idempotently, and a fresh install applies this file too.
CREATE TABLE IF NOT EXISTS external_operations (
    id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 64),
    kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 64),
    destination TEXT NOT NULL CHECK(length(destination) BETWEEN 1 AND 200),
    targets TEXT NOT NULL CHECK(json_valid(targets) AND json_type(targets) = 'array' AND length(CAST(targets AS BLOB)) <= 65536),
    actor TEXT NOT NULL CHECK(json_valid(actor) AND length(CAST(actor AS BLOB)) <= 1024),
    data_class TEXT NOT NULL CHECK(length(data_class) BETWEEN 1 AND 32),
    state TEXT NOT NULL CHECK(state IN ('sent', 'done', 'uncertain', 'withheld', 'resolved')),
    attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts >= 1),
    lease_until INTEGER NOT NULL,
    resolution TEXT CHECK(resolution IS NULL OR resolution IN ('confirmed', 'reapplied', 'superseded', 'abandoned', 'manual')),
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_external_operations_open ON external_operations (state, lease_until);
ALTER TABLE pages ADD COLUMN last_operation_id TEXT;
ALTER TABLE tags ADD COLUMN last_operation_id TEXT;
