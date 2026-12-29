-- feature: plugins
-- Idempotent operation receipts for POST /__cms/pages/unpublish and
-- DELETE /__cms/files (Plugin §15.3, H42/H43/H56).
CREATE TABLE IF NOT EXISTS plugin_operation_receipts(
    plugin_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    actor_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status INTEGER,
    response_json TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    completed_at DATETIME,
    PRIMARY KEY (plugin_id, operation_id)
);
