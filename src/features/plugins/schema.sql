-- Feature: plugins — the plugin registry and its admin-approval tables.
-- feature: plugins
-- Dropping this removes the whole extensibility platform: plugin admin
-- proxying, hooks, delegated page types and pinned plugin assets.

-- Plugins – database-driven plugin registry (URL transport). Each row is a
-- plugin reached over HTTPS at `{url}/__plugin/...`. The CMS forwards the
-- plugin's own `secret` (falling back to env PLUGIN_SECRET when NULL).
CREATE TABLE IF NOT EXISTS plugins(
    id INTEGER UNIQUE DEFAULT ((( strftime('%s','now') - 1563741060 ) * 100000) + (RANDOM() & 65535)) NOT NULL,
    uuid TEXT UNIQUE DEFAULT (lower(hex( randomblob(4)) || '-' || hex( randomblob(2)) || '-' || '4' || substr( hex( randomblob(2)), 2)
    || '-' || substr('AB89', 1 + (abs(random()) % 4) , 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) ) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    -- Admin-friendly label for the manage UI (the manifest name is preferred when reachable).
    label TEXT NOT NULL DEFAULT '',
    -- Base URL; the CMS calls {url}/__plugin/manifest, /hooks/*, /admin/*, /publish/*.
    url TEXT NOT NULL UNIQUE,
    -- 1 = active (manifest resolved + content types merged); 0 = registered but inert.
    enabled INTEGER NOT NULL DEFAULT 1,
    -- Optional JSON config (reserved for forwarding plugin settings).
    config TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    -- Per-plugin shared secret; NULL falls back to env PLUGIN_SECRET.
    secret TEXT
);

-- Pinned plugin identity — binds a registry row to the manifest id it first
-- resolved with (trust on first use).
--
-- Everything else a plugin owns (asset, page-type and file-prefix approvals,
-- plugin_state, tenant enrollment, limit/credit settings) is keyed by the
-- MANIFEST id, which the plugin Worker asserts about itself and can change at
-- any time. Without this table a second plugin could claim an id already in
-- use — or one left behind by a deleted plugin — and inherit its approvals.
-- The UNIQUE constraint makes a manifest id belong to exactly one row, and the
-- registry refuses to resolve a plugin whose manifest stops matching its pin.
CREATE TABLE IF NOT EXISTS plugin_identity_approvals(
    -- plugins.id of the owning registry row (the row, not the manifest).
    -- ON DELETE CASCADE so an unregistered plugin releases its id: the admin
    -- delete route already does this explicitly, but a row removed any other
    -- way must not leave a pin that blocks re-registering the same plugin.
    plugin_row_id INTEGER PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
    manifest_id TEXT NOT NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    -- Email of the admin who re-approved a changed identity; empty when the
    -- pin was taken automatically on first resolution.
    approved_by TEXT NOT NULL DEFAULT ''
);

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

-- Admin-approved, integrity-pinned plugin assets.
CREATE TABLE IF NOT EXISTS plugin_asset_approvals(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    plugin_id TEXT NOT NULL,
    path TEXT NOT NULL,
    integrity TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    UNIQUE(plugin_id, path)
);

-- Manifest-requested host capabilities require separate local approval.
-- G4 (A.5.3): a plugin trust grant proposed by one administrator and applied
-- only when another approves it. Used when REGULATED_MODE or
-- INDEPENDENT_APPROVAL_REQUIRED is on. `base` fingerprints the plugin's
-- registration when proposed; a changed registration makes the proposal stale.
CREATE TABLE IF NOT EXISTS plugin_approval_proposals(
    id TEXT PRIMARY KEY NOT NULL,
    plugin_row_id INTEGER NOT NULL,
    action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 64),
    approval_key TEXT CHECK(approval_key IS NULL OR length(approval_key) <= 512),
    access TEXT CHECK(access IS NULL OR length(access) <= 16),
    base TEXT NOT NULL CHECK(json_valid(base)),
    proposed_by INTEGER NOT NULL,
    proposed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'approving', 'approved', 'rejected', 'stale')),
    decided_by INTEGER,
    decided_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_plugin_approval_proposals_state ON plugin_approval_proposals(state, plugin_row_id);

CREATE TABLE IF NOT EXISTS plugin_capability_approvals(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    plugin_id TEXT NOT NULL REFERENCES plugin_identity_approvals(manifest_id) ON DELETE CASCADE,
    capability TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    UNIQUE(plugin_id, capability)
);

-- Admin-approved delegated plugin page-type access.
CREATE TABLE IF NOT EXISTS plugin_page_type_approvals(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    plugin_id TEXT NOT NULL,
    page_type TEXT NOT NULL,
    access TEXT NOT NULL CHECK(access IN ('read', 'write')),
    approved_by TEXT NOT NULL,
    UNIQUE(plugin_id, page_type, access)
);

-- Admin-approved plugin file prefixes. A prefix is globally reserved so two
-- plugins cannot write the same folder (or nested folders under one another).
CREATE TABLE IF NOT EXISTS plugin_file_prefix_approvals(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    plugin_id TEXT NOT NULL,
    prefix TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    UNIQUE(plugin_id, prefix),
    UNIQUE(prefix)
);

-- Host-owned per-plugin state, read and written by the plugin Worker over
-- /__cms/state. A plugin Worker serving several CMS hosts must not be the
-- system of record for any one host's data: keeping it here means the record
-- is backed up, auditable and deleted with the host that owns it, instead of
-- outliving it in the plugin's own KV.
--
-- `value` is opaque JSON the CMS never parses. NOT for secrets — D1 is
-- plaintext at rest, so credentials stay in the plugin's Worker secrets.
-- The primary key serves both point reads and `WHERE plugin_id = ?` scans,
-- so no extra index is needed.
CREATE TABLE IF NOT EXISTS plugin_state(
    -- Manifest id of the owning plugin, as in the approval tables above.
    plugin_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    PRIMARY KEY (plugin_id, key)
);

-- Host-owned atomic counters, advanced by the plugin Worker over
-- /__cms/sequences (document numbers such as PO-2026-0001). Kept apart from
-- plugin_state because a counter must be advanced in one statement, and
-- deliberately NOT dropped when a plugin is unregistered: re-registering it
-- must never hand out a number that was already issued.
CREATE TABLE IF NOT EXISTS plugin_sequences(
    plugin_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    PRIMARY KEY (plugin_id, key)
);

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

CREATE INDEX IF NOT EXISTS idx_plugins_enabled ON plugins(enabled, sort_order);
CREATE INDEX IF NOT EXISTS idx_plugin_asset_approvals_plugin ON plugin_asset_approvals(plugin_id);
CREATE INDEX IF NOT EXISTS idx_plugin_page_type_approvals_plugin ON plugin_page_type_approvals(plugin_id);
CREATE INDEX IF NOT EXISTS idx_plugin_file_prefix_approvals_plugin ON plugin_file_prefix_approvals(plugin_id);

-- Preserve access for roles that could already reach plugin admin pages before
-- the CMS-side `plugin:access` key was added to the gate. This is a no-op on a
-- fresh install, where role_permissions has no plugin permissions yet, and is
-- repeated by migrations/0004_enable_plugins_access.sql for existing installs.
INSERT OR IGNORE INTO role_permissions (role, permission)
SELECT DISTINCT role, 'plugin:access'
FROM role_permissions
WHERE permission NOT IN (
    'content:read', 'content:write', 'content:publish', 'content:delete', 'content:import',
    'trash:restore', 'trash:purge', 'tag:write', 'taxonomy:write', 'media:upload',
    'plugin:access', 'plugin:manage', 'menu:manage', 'pagetype:write', 'blocktype:write',
    'users:manage', 'roles:manage', 'credits:share'
);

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
