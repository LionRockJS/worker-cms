-- Host copy of each plugin's page-type rules, for databases that already
-- applied the baseline (src/features/plugins/schema.sql). Idempotent.
-- What each plugin last declared about the page types it may write: ownership,
-- publishLect and sensitiveFields (see type-rules.ts). The manifest is remote,
-- so without this copy an unreachable plugin's rules would stop applying, and a
-- plugin could weaken its own privacy labels unnoticed.
CREATE TABLE IF NOT EXISTS plugin_type_rules(
    plugin_row_id INTEGER PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
    rules TEXT NOT NULL CHECK(json_valid(rules)),
    -- Milliseconds: a manifest fetched before this cannot replace the record.
    saved_at INTEGER NOT NULL
);
