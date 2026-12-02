-- W4b R5 destination markers (docs/audit/plans/w4b-r5-operation-contract-2026-12-01.md).
-- Same columns as the host database's migrations/0016_external_operations.sql,
-- so pages and tags keep one shape in both. Publication sets them from R5b on.
ALTER TABLE pages ADD COLUMN last_operation_id TEXT;
ALTER TABLE tags ADD COLUMN last_operation_id TEXT;
