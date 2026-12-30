-- feature: plugins
-- Service grants an administrator allowed from the Edit Plugin screen
-- (Security §5). Only the token's digest is kept; the plugin holds the token.
-- Bound to the registration, its URL and this CMS's origin, so a copied
-- database or a moved plugin needs a fresh approval.
CREATE TABLE IF NOT EXISTS plugin_service_grants(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plugin_row_id INTEGER NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    url TEXT NOT NULL,
    tenant TEXT NOT NULL,
    job TEXT NOT NULL,
    sha256 TEXT NOT NULL UNIQUE,
    -- The approved actions, types, file prefixes, disclosed types and destination.
    policy TEXT NOT NULL CHECK(json_valid(policy)),
    -- Unix seconds.
    expires INTEGER NOT NULL,
    -- 1 once the plugin confirmed that it stored the token.
    confirmed INTEGER NOT NULL DEFAULT 0,
    approved_by TEXT NOT NULL DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plugin_service_grants_job ON plugin_service_grants(plugin_row_id, job);
