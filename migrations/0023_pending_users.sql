-- Only one open grant can reserve an address or a provider identity.
CREATE TABLE IF NOT EXISTS pending_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    email TEXT NOT NULL COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    roles TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('any','google','apple','github','microsoft')),
    provider_user_id TEXT NOT NULL DEFAULT '',
    tenant_id TEXT NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME,
    claimed_user_id INTEGER,
    claimed_at DATETIME,
    revoked_at DATETIME,
    CHECK(claimed_at IS NULL OR revoked_at IS NULL),
    CHECK(provider <> 'any' OR provider_user_id = ''),
    CHECK(provider = 'microsoft' OR tenant_id = ''),
    CHECK(provider <> 'microsoft' OR tenant_id <> '' OR provider_user_id <> '')
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_email ON pending_users(email)
    WHERE claimed_at IS NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_identity ON pending_users(provider, tenant_id, provider_user_id)
    WHERE claimed_at IS NULL AND revoked_at IS NULL AND provider_user_id <> '';
