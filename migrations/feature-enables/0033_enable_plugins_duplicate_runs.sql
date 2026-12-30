-- feature: plugins
-- Single-use continuations for §9.8. Store identities, never source content.
CREATE TABLE IF NOT EXISTS plugin_duplicate_runs(
    run_id TEXT PRIMARY KEY,
    binding TEXT NOT NULL,
    cursor INTEGER UNIQUE,
    after_id INTEGER NOT NULL DEFAULT 0,
    expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plugin_duplicate_expiry ON plugin_duplicate_runs(expires);
CREATE TABLE IF NOT EXISTS plugin_duplicate_sources(
    run_id TEXT NOT NULL REFERENCES plugin_duplicate_runs(run_id) ON DELETE CASCADE,
    source_id INTEGER NOT NULL,
    source_uuid TEXT NOT NULL,
    PRIMARY KEY(run_id, source_id)
);
