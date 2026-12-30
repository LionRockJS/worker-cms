-- feature: plugins
-- The object generation a file deletion may remove (Plugin §15.3, F9). R2 and D1
-- commit separately: a retry resumes against this generation, never a replacement.
CREATE TABLE IF NOT EXISTS plugin_file_deletions (
    plugin_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    file_key TEXT NOT NULL,
    generation TEXT,
    PRIMARY KEY (plugin_id, operation_id)
);

-- R2 has no conditional delete. One writer per file key at a time keeps an
-- upload from landing between a deletion's check and its effect.
CREATE TABLE IF NOT EXISTS plugin_file_leases (
    file_key TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires INTEGER NOT NULL
);
