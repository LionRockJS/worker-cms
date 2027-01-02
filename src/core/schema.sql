-- ============================================================
-- Core CMS schema — always present, in every feature profile.
--
-- Holds identity, the content model (pages/tags/versions), roles and
-- settings: everything the admin shell cannot boot without. Optional
-- tables live in schema/cms/features/*.sql and are appended by
-- scripts/build-migrations.mjs.
-- ============================================================

-- 1. Users – one per person, populated on first OAuth login. A family
--    member (docs/sub-account-plan.md) has no OAuth ID of its own, and every
--    member carries the family login account's email, so neither column is
--    unique-and-required here: login_accounts.email is the unique address.
--    Databases created before this keep the old constraints and need the
--    fresh-database cutover before they can hold families.
CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Legacy primary sign-in key; linked identities live in user_oauth_identities.
    oauth_id TEXT UNIQUE,
    -- A copy of the login account's email, kept in step with it.
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    -- role: comma-separated list of admin | editor | moderator | viewer
    role TEXT NOT NULL DEFAULT 'viewer',
    disabled_at DATETIME,
    ip_unrestricted INTEGER NOT NULL DEFAULT 0 CHECK(ip_unrestricted IN (0, 1)),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
    -- login_account_id and can_manage_profiles are added by
    -- migrations/0019_login_accounts.sql (SQLite cannot add a column idempotently).
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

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

-- 1b. Login accounts – who signs in. Each user (a person) belongs to one;
--     an 'individual' account has exactly one user, a 'profiles' account
--     is a family whose members choose their user after sign-in.
--     See docs/sub-account-plan.md.
CREATE TABLE IF NOT EXISTS login_accounts(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    login_mode TEXT NOT NULL DEFAULT 'individual' CHECK(login_mode IN ('individual', 'profiles')),
    disabled_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- 2. Sessions – stores hashed refresh tokens for revocation support
CREATE TABLE IF NOT EXISTS sessions(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    refresh_token_hash TEXT UNIQUE NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    -- Previous hash is retained briefly to tolerate concurrent token rotation.
    previous_refresh_token_hash TEXT,
    rotated_at DATETIME,
    -- Last refresh made on behalf of a person. Background keepalives rotate
    -- the token without moving it, so an abandoned tab still goes idle.
    last_activity_at DATETIME,
    -- pin_verified_at DATETIME is added by migrations/0020_session_pin_verification.sql.
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- 2b. Last sign-in per account, for access review (A.5.18). Written with each
--     new session in the same transaction as its auth.login receipt. Kept out
--     of users so a sign-in is never a profile change.
CREATE TABLE IF NOT EXISTS user_sign_ins(
    user_id INTEGER PRIMARY KEY,
    last_sign_in_at DATETIME NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- 3. Multiple OAuth identities linked to one CMS user.
CREATE TABLE IF NOT EXISTS user_oauth_identities(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    oauth_id TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    UNIQUE(provider, provider_user_id)
);

-- 4. Taxonomies – groupings that tags belong to (e.g. Categories, Topics)
CREATE TABLE IF NOT EXISTS taxonomies(
    id INTEGER UNIQUE DEFAULT ((( strftime('%s','now') - 1563741060 ) * 100000) + (RANDOM() & 65535)) NOT NULL,
    uuid TEXT UNIQUE DEFAULT (lower(hex( randomblob(4)) || '-' || hex( randomblob(2)) || '-' || '4' || substr( hex( randomblob(2)), 2)
    || '-' || substr('AB89', 1 + (abs(random()) % 4) , 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) ) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    name TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL UNIQUE
);

-- 5. Tags – terms within a taxonomy. Taxonomies are referenced by stable slug
--    so a taxonomy rebuild does not invalidate tag relationships.
CREATE TABLE IF NOT EXISTS tags(
    id INTEGER UNIQUE DEFAULT ((( strftime('%s','now') - 1563741060 ) * 100000) + (RANDOM() & 65535)) NOT NULL,
    uuid TEXT UNIQUE DEFAULT (lower(hex( randomblob(4)) || '-' || hex( randomblob(2)) || '-' || '4' || substr( hex( randomblob(2)), 2)
    || '-' || substr('AB89', 1 + (abs(random()) % 4) , 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) ) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    weight INTEGER DEFAULT 5,
    taxonomy_slug TEXT,
    parent_tag INTEGER REFERENCES tags(id) ON DELETE SET NULL,
    lect TEXT
    -- W4b R5: last_operation_id TEXT is added by migrations/0016_external_operations.sql; see pages.
    -- parent_uuid TEXT is added by migrations/0025_parent_uuid.sql; see pages.
);

-- 6. Pages (the draft/working copy)
--
-- Named `pages`, the same as the published database's table, so one physical
-- database can be a publish target for one host and the working set of the
-- next — publish A → B, B → C. Because the name no longer says which database
-- it belongs to, comments and docs disambiguate by binding: `DB.pages` is this
-- table, `PUBLISHED_DB.pages` is the published one (src/features/publish/published.sql).
CREATE TABLE IF NOT EXISTS pages(
    id INTEGER UNIQUE DEFAULT ((( strftime('%s','now') - 1563741060 ) * 100000) + (RANDOM() & 65535)) NOT NULL,
    uuid TEXT UNIQUE DEFAULT (lower(hex( randomblob(4)) || '-' || hex( randomblob(2)) || '-' || '4' || substr( hex( randomblob(2)), 2)
    || '-' || substr('AB89', 1 + (abs(random()) % 4) , 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) ) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    weight INTEGER DEFAULT 5,
    start DATETIME,
    end DATETIME,
    -- IANA tz name or UTC offset (e.g. 'Asia/Hong_Kong', '+0800') for start/end.
    timezone TEXT,
    page_type TEXT,
    -- `lect` is the working copy and the single source of truth for a draft.
    -- page_versions is an append-only backup log: the newest row mirrors this
    -- column, older rows are restore candidates. There is deliberately no
    -- current-version pointer — it could name a snapshot other than `lect`.
    lect TEXT,
    -- Parent page. Deliberately NOT a foreign key, which makes this table's
    -- shape identical to PUBLISHED_DB.pages(page_id) and lets a page be handled
    -- independently of its parent's state. Two consequences:
    --
    --   * Deleting a parent no longer cascade-deletes its children. That
    --     cascade destroyed them outright — trashDraftPage copies only the page
    --     it was given, so children were hard-deleted, never reaching trash.
    --     They are now left in place with a page_id that resolves to nothing,
    --     which every reader already tolerates (parentPageOption returns no
    --     option, restore re-links only a parent that is live again).
    --   * Nothing rejects a parent id that does not exist, so writers validate
    --     it themselves: resolveParentPageId() on the admin form path, and an
    --     explicit existence check in the plugin create API.
    page_id INTEGER,
    creator INTEGER,
    editors TEXT
    -- W4b R5: last_operation_id TEXT is added by migrations/0016_external_operations.sql (SQLite cannot add a
    -- column idempotently, so it lives only in the numbered migration). It names
    -- the external operation that last wrote this row's content into this
    -- database from outside it; local edits never set it. Same in both databases.
    -- parent_uuid TEXT (uuid of the parent, valid outside this database) is added
    -- the same way, by migrations/0025_parent_uuid.sql with the triggers that keep it.
);

-- 7. Page Versions – supports version browsing and snapshots
-- Page policies survive trash and restore, which preserve the page UUID.
-- A missing or disabled policy retains legacy role-based access.
CREATE TABLE IF NOT EXISTS page_access_policies (
    page_uuid TEXT PRIMARY KEY NOT NULL,
    owner_id INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    group_role TEXT,
    mode INTEGER NOT NULL CHECK (
        mode BETWEEN 0 AND 666 AND mode / 100 IN (0, 4, 6)
        AND mode / 10 % 10 IN (0, 4, 6) AND mode % 10 IN (0, 4, 6)
    ),
    revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS page_edit_grants (
    page_uuid TEXT NOT NULL REFERENCES page_access_policies(page_uuid) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (page_uuid, user_id)
);
CREATE INDEX IF NOT EXISTS idx_page_edit_grants_user ON page_edit_grants(user_id, page_uuid);

CREATE TABLE IF NOT EXISTS page_versions(
    id INTEGER UNIQUE DEFAULT ((( strftime('%s','now') - 1563741060 ) * 100000) + (RANDOM() & 65535)) NOT NULL,
    uuid TEXT UNIQUE DEFAULT (lower(hex( randomblob(4)) || '-' || hex( randomblob(2)) || '-' || '4' || substr( hex( randomblob(2)), 2)
    || '-' || substr('AB89', 1 + (abs(random()) % 4) , 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) ) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    page_id INTEGER NOT NULL,
    lect TEXT,
    action TEXT,
    FOREIGN KEY (page_id) REFERENCES pages (id) ON DELETE CASCADE
);

-- 8. Page Tags — same name and shape as PUBLISHED_DB.page_tags, so tag links
--    chain host-to-host alongside the pages they belong to.
CREATE TABLE IF NOT EXISTS page_tags(
    id INTEGER UNIQUE DEFAULT ((( strftime('%s','now') - 1563741060 ) * 100000) + (RANDOM() & 65535)) NOT NULL,
    uuid TEXT UNIQUE DEFAULT (lower(hex( randomblob(4)) || '-' || hex( randomblob(2)) || '-' || '4' || substr( hex( randomblob(2)), 2)
    || '-' || substr('AB89', 1 + (abs(random()) % 4) , 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) ) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    page_id INTEGER,
    tag_id INTEGER NOT NULL,
    weight INTEGER DEFAULT 5,
    FOREIGN KEY (page_id) REFERENCES pages (id) ON DELETE CASCADE
);

-- 9. Audit log for admin mutations (who did what, when)
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    user_email TEXT NOT NULL,
    action TEXT NOT NULL,            -- e.g. 'page.create', 'page.publish', 'taxonomy.delete', 'media.upload'
    entity_type TEXT NOT NULL,       -- 'page' | 'tag' | 'taxonomy' | 'media' | ...
    entity_id TEXT,
    detail TEXT,                     -- small JSON blob (slug, filename); never content bodies
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 9b. Audit events – supersedes audit_log. One stream for mutations, reads,
--     authentication and exports, carrying the request context a compliance
--     audit asks for. See docs/audit/plans/access-logging-design-2026-10-29.md.
--     audit_log is left in place as history; nothing writes to it any more.
CREATE TABLE IF NOT EXISTS audit_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,   -- orders events written in the same millisecond
    event_id TEXT NOT NULL UNIQUE,           -- uuid; the same id in D1, the archive and any SIEM
    occurred_at TEXT NOT NULL,               -- ISO-8601 UTC with ms, set in code, never CURRENT_TIMESTAMP
    event_class TEXT NOT NULL,               -- 'auth' | 'read' | 'mutation' | 'export' | 'admin'
    data_class TEXT NOT NULL DEFAULT 'none', -- 'none' | 'pii' | 'confidential' | 'spi' | 'phi'; set once containers are classified
    retention_class TEXT NOT NULL,           -- what the retention sweep goes by
    action TEXT NOT NULL,                    -- e.g. 'page.create', 'auth.login', 'media.upload'
    outcome TEXT NOT NULL DEFAULT 'success', -- 'success' | 'denied' | 'error'
    -- Internal user id only, never an email: the viewer joins users for a
    -- display name, so an erased account leaves the row intact with nothing
    -- left to resolve. NULL means no signed-in user — a contributor acting on
    -- its own, or an unauthenticated request.
    actor_user_id TEXT,
    actor_roles TEXT,                        -- role snapshot at the time; forensic, not identifying
    acting_via TEXT,                         -- contributor/plugin id when one is acting
    session_sid TEXT,                        -- JWTPayload.sid, so a session can be traced or revoked
    request_id TEXT,                         -- CF-Ray
    source_ip TEXT,
    user_agent TEXT,
    target_type TEXT,                        -- 'page' | 'media' | 'tag' | 'user' | 'query' | ...
    -- One target, the common case, kept scalar so it is indexable: "everything
    -- that touched page 101" is the question an investigation starts from.
    target_id TEXT,
    target_ids TEXT,                         -- JSON array when there are many, capped
    target_count INTEGER,                    -- authoritative even when target_ids is capped
    container_key TEXT,                      -- the classified container this touched
    query_fingerprint TEXT,                  -- hash of search criteria; never the raw terms
    detail TEXT                              -- small JSON (slug, filename); never content bodies
);

-- 9c. Data classification – which containers hold regulated data.
--     Empty by default, which is what makes read logging inert: core resolves
--     this table on any request that read something and records nothing when
--     the container is unclassified. Policy lives in data rather than in the
--     build profile, so an install cannot drop its audit control by editing
--     cms.features.json. Classification is per container, never per row: a row
--     test fails the moment a container that was clean starts holding
--     regulated data.
CREATE TABLE IF NOT EXISTS data_classes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- 'page_type' | 'taxonomy' | 'media_prefix' | 'plugin' | 'table'
    container_kind TEXT NOT NULL,
    -- the page type slug, R2 key prefix, contributor id or table name
    container_key TEXT NOT NULL,
    -- 'pii' | 'confidential' | 'spi' | 'phi', strictest last. 'spi' and 'phi'
    -- additionally make a failed audit write fail the request, so neither is
    -- served without a record of who received it.
    class TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (container_kind, container_key)
);

-- 10. Roles – custom roles, plus built-in roles once their permissions are
--     customized. Built-in roles (admin/editor/moderator/viewer) are implicit
--     in code (USER_ROLES) and only appear here after being edited.
CREATE TABLE IF NOT EXISTS roles(
    ip_allowlist TEXT NOT NULL DEFAULT '[]',
    name TEXT PRIMARY KEY,           -- slug-like role key
    label TEXT NOT NULL,
    -- 1 = a built-in role with customized permissions; 0 = a custom role
    builtin INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- 11. Role permissions – grants for any role listed in `roles`. A built-in role
--     with no override here falls back to its code default; the 'admin' role is
--     always granted every permission in code and is not stored.
--     Core, not part of the users/roles admin feature: every authenticated
--     request resolves permissions through this table.
CREATE TABLE IF NOT EXISTS role_permissions(
    role TEXT NOT NULL,
    permission TEXT NOT NULL,
    PRIMARY KEY (role, permission)
);

-- 12. Admin settings – small key/value store for runtime CMS preferences.
CREATE TABLE IF NOT EXISTS settings(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- ── Indexes ──────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_pages_page_type_name ON pages(page_type, name);
CREATE INDEX IF NOT EXISTS idx_pages_page_type_slug ON pages(page_type, slug);
CREATE INDEX IF NOT EXISTS idx_pages_slug ON pages(slug);
CREATE INDEX IF NOT EXISTS idx_page_versions_page_id_created_at ON page_versions(page_id, created_at);
CREATE INDEX IF NOT EXISTS idx_page_tags_page_id ON page_tags(page_id);
CREATE INDEX IF NOT EXISTS idx_page_tags_tag_id ON page_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_tags_taxonomy_slug_weight_name ON tags(taxonomy_slug, weight, name);
CREATE INDEX IF NOT EXISTS idx_tags_parent_tag ON tags(parent_tag);
CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log (created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_occurred ON audit_events (occurred_at);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events (actor_user_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_audit_events_target ON audit_events (target_type, target_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_audit_events_retention ON audit_events (retention_class, occurred_at);

-- Revocation must not depend on the primary audit stream being writable.
-- Pending evidence is committed with the revocation, delivered idempotently,
-- and never pruned until its exact primary event has been verified.
-- W4b R5 external operations: one row per effect outside the private D1
-- transaction (publication, withdrawal; later hooks and queue sends), so one
-- interrupted by a Worker exit or with an uncertain result can be found,
-- looked up at its destination and reconciled. Metadata only: never content.
-- See docs/audit/plans/w4b-r5-operation-contract-2026-12-01.md.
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
CREATE TABLE IF NOT EXISTS audit_mutation_outbox (
    event_id TEXT PRIMARY KEY NOT NULL,
    envelope TEXT NOT NULL CHECK(json_valid(envelope) AND length(CAST(envelope AS BLOB)) <= 16384
      AND json_extract(envelope, '$.row.eventId') IS event_id),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0 AND attempts <= 8),
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_mutation_outbox_due ON audit_mutation_outbox (attempts, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_user_oauth_identities_user_id ON user_oauth_identities(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_previous_refresh ON sessions(previous_refresh_token_hash);

-- A page owned by a family member stays private to that member: group and
-- others digits 0 and no group role. Share it through page_edit_grants.
-- Every writer (admin route, plugins, imports) is held to this.
CREATE TRIGGER IF NOT EXISTS family_page_policy_insert BEFORE INSERT ON page_access_policies
WHEN (NEW.mode % 100 <> 0 OR NEW.group_role IS NOT NULL) AND EXISTS (SELECT 1 FROM users u
  JOIN login_accounts a ON a.id = u.login_account_id WHERE u.id = NEW.owner_id AND a.login_mode = 'profiles') BEGIN
  SELECT RAISE(ABORT, 'family_page_policy');
END;
CREATE TRIGGER IF NOT EXISTS family_page_policy_update BEFORE UPDATE ON page_access_policies
WHEN (NEW.mode % 100 <> 0 OR NEW.group_role IS NOT NULL) AND EXISTS (SELECT 1 FROM users u
  JOIN login_accounts a ON a.id = u.login_account_id WHERE u.id = NEW.owner_id AND a.login_mode = 'profiles') BEGIN
  SELECT RAISE(ABORT, 'family_page_policy');
END;

-- ── Triggers for updated_at column automatic updates ─────────
CREATE TRIGGER IF NOT EXISTS users_updated_at AFTER UPDATE ON users WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE users SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS roles_updated_at AFTER UPDATE ON roles WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE roles SET updated_at = CURRENT_TIMESTAMP WHERE name = old.name;
END;

CREATE TRIGGER IF NOT EXISTS taxonomies_updated_at AFTER UPDATE ON taxonomies WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE taxonomies SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS tags_updated_at AFTER UPDATE ON tags WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE tags SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS pages_updated_at AFTER UPDATE ON pages WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE pages SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS page_versions_updated_at AFTER UPDATE ON page_versions WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE page_versions SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS page_tags_updated_at AFTER UPDATE ON page_tags WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE page_tags SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS user_oauth_identities_updated_at
AFTER UPDATE ON user_oauth_identities
WHEN old.updated_at < CURRENT_TIMESTAMP
BEGIN
    UPDATE user_oauth_identities SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;

-- ── Locales ──────────────────────────────────────────────────
-- Core, not part of the i18n feature: the admin chrome resolves the viewer's
-- locale on every render (utils/i18n localeRegistry + resolveUiLocale), so the
-- CMS cannot serve a page without these tables. The i18n FEATURE is the admin
-- UI for editing them, which is optional; the data is not.

CREATE TABLE IF NOT EXISTS locales(
    code TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    content_enabled INTEGER NOT NULL DEFAULT 1 CHECK (content_enabled IN (0, 1)),
    ui_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ui_enabled IN (0, 1)),
    direction TEXT NOT NULL DEFAULT 'ltr' CHECK (direction IN ('ltr', 'rtl')),
    fallback_code TEXT REFERENCES locales(code) ON DELETE SET NULL,
    weight INTEGER NOT NULL DEFAULT 0,
    builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO locales (code, label, content_enabled, ui_enabled, direction, fallback_code, weight, builtin) VALUES
    ('mis', 'Unspecified language', 1, 0, 'ltr', NULL, 0, 1),
    ('en', 'English', 1, 1, 'ltr', NULL, 10, 1),
    ('zh-hant', '繁體中文', 1, 1, 'ltr', 'en', 20, 1),
    ('zh-hans', '简体中文', 1, 1, 'ltr', 'en', 30, 1);

CREATE TABLE IF NOT EXISTS locale_messages(
    locale_code TEXT NOT NULL REFERENCES locales(code) ON DELETE CASCADE,
    message_key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_by TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (locale_code, message_key)
);

CREATE INDEX IF NOT EXISTS idx_locales_content ON locales(content_enabled, weight, code);
CREATE INDEX IF NOT EXISTS idx_locales_ui ON locales(ui_enabled, weight, code);
CREATE INDEX IF NOT EXISTS idx_locale_messages_locale ON locale_messages(locale_code, message_key);

CREATE TRIGGER IF NOT EXISTS locales_updated_at
AFTER UPDATE ON locales
BEGIN
    UPDATE locales SET updated_at = CURRENT_TIMESTAMP WHERE code = NEW.code;
END;

CREATE TRIGGER IF NOT EXISTS locale_messages_updated_at
AFTER UPDATE ON locale_messages
BEGIN
    UPDATE locale_messages
    SET updated_at = CURRENT_TIMESTAMP
    WHERE locale_code = NEW.locale_code AND message_key = NEW.message_key;
END;

-- Sensitivity is monotonic until a governed declassification workflow exists.
-- No foreign key: floors survive deletion, trashing and restoration of a UUID.
-- Levels: pii 10, confidential 20, spi 30, phi 40 (classification/model.ts).
CREATE TABLE IF NOT EXISTS data_class_floors (
  container_kind TEXT NOT NULL,
  container_key TEXT NOT NULL,
  level INTEGER NOT NULL CHECK(level IN (10, 20, 30, 40)),
  PRIMARY KEY(container_kind, container_key)
);
CREATE TABLE IF NOT EXISTS page_sensitivity_floors (
  uuid TEXT PRIMARY KEY NOT NULL,
  level INTEGER NOT NULL CHECK(level IN (10, 20, 30, 40))
);

-- Per-page data keys for sealed lect fields (src/core/compliance/field-crypto).
-- Keyed by page UUID with no foreign key, so keys survive trash and restore.
-- Shredding clears wrapped_dek and keeps the row as the record of erasure.
CREATE TABLE IF NOT EXISTS page_keys (
  page_uuid TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  kek_kid INTEGER NOT NULL CHECK(kek_kid >= 1),
  wrapped_dek TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
  shredded_at DATETIME,
  CHECK((wrapped_dek IS NULL) = (shredded_at IS NOT NULL)),
  PRIMARY KEY(page_uuid, version)
) WITHOUT ROWID;

-- Blind search index over sealed lect fields (src/core/search/blind-index.ts):
-- HMAC tokens of normalized grams, no plaintext. Keyed by page UUID so rows
-- survive trash and restore; rebuilt after every write, removed on purge.
CREATE TABLE IF NOT EXISTS page_blind_tokens (
  page_uuid TEXT NOT NULL,
  field TEXT NOT NULL,
  idx_kid INTEGER NOT NULL CHECK(idx_kid >= 1),
  token TEXT NOT NULL,
  PRIMARY KEY(field, idx_kid, token, page_uuid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_page_blind_tokens_page ON page_blind_tokens(page_uuid);

CREATE VIEW IF NOT EXISTS sensitivity_page_sources AS
SELECT p.uuid, f.level, f.container_kind, f.container_key FROM pages p
JOIN data_class_floors f ON f.container_kind = 'page_type' AND f.container_key = COALESCE(p.page_type, 'default')
UNION ALL
SELECT p.uuid, f.level, f.container_kind, f.container_key FROM page_tags pt
JOIN pages p ON p.id = pt.page_id JOIN tags t ON t.id = pt.tag_id
JOIN data_class_floors f ON f.container_kind = 'taxonomy' AND f.container_key = COALESCE(t.taxonomy_slug, 'default');

CREATE TRIGGER IF NOT EXISTS sensitivity_class_insert AFTER INSERT ON data_classes
WHEN NEW.class IN ('pii', 'confidential', 'spi', 'phi') AND NEW.container_kind IN ('page_type', 'taxonomy', 'media_prefix', 'plugin', 'table')
AND length(trim(NEW.container_key)) > 0
BEGIN
  INSERT INTO data_class_floors (container_kind, container_key, level)
  VALUES (NEW.container_kind, NEW.container_key, CASE NEW.class WHEN 'phi' THEN 40 WHEN 'spi' THEN 30 WHEN 'confidential' THEN 20 ELSE 10 END)
  ON CONFLICT(container_kind, container_key) DO UPDATE SET level = MAX(data_class_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_class_update AFTER UPDATE ON data_classes
WHEN NEW.class IN ('pii', 'confidential', 'spi', 'phi') AND NEW.container_kind IN ('page_type', 'taxonomy', 'media_prefix', 'plugin', 'table')
AND length(trim(NEW.container_key)) > 0
BEGIN
  INSERT INTO data_class_floors (container_kind, container_key, level)
  VALUES (NEW.container_kind, NEW.container_key, CASE NEW.class WHEN 'phi' THEN 40 WHEN 'spi' THEN 30 WHEN 'confidential' THEN 20 ELSE 10 END)
  ON CONFLICT(container_kind, container_key) DO UPDATE SET level = MAX(data_class_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_page_insert AFTER INSERT ON pages BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE uuid = NEW.uuid GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_page_update AFTER UPDATE OF page_type, uuid ON pages BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level) SELECT NEW.uuid, level FROM page_sensitivity_floors WHERE uuid = OLD.uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE uuid = NEW.uuid GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_link_insert AFTER INSERT ON page_tags BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE uuid = (SELECT uuid FROM pages WHERE id = NEW.page_id) GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_link_update AFTER UPDATE OF tag_id, page_id ON page_tags BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE uuid = (SELECT uuid FROM pages WHERE id = NEW.page_id) GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_tag_update AFTER UPDATE OF taxonomy_slug ON tags BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE uuid IN (SELECT p.uuid FROM pages p JOIN page_tags pt ON pt.page_id = p.id WHERE pt.tag_id = NEW.id) GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_policy_insert AFTER INSERT ON data_class_floors BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE container_kind = NEW.container_kind AND container_key = NEW.container_key GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_policy_update AFTER UPDATE ON data_class_floors WHEN NEW.level > OLD.level BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE container_kind = NEW.container_kind AND container_key = NEW.container_key GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;

-- Idempotent upgrade: retain all classifications still observable at migration.
CREATE TRIGGER IF NOT EXISTS sensitivity_tag_move_guard BEFORE UPDATE OF taxonomy_slug ON tags
WHEN COALESCE(OLD.taxonomy_slug, 'default') <> COALESCE(NEW.taxonomy_slug, 'default')
AND COALESCE((SELECT level FROM data_class_floors WHERE container_kind = 'taxonomy' AND container_key = COALESCE(OLD.taxonomy_slug, 'default')), 0)
  > COALESCE((SELECT level FROM data_class_floors WHERE container_kind = 'taxonomy' AND container_key = COALESCE(NEW.taxonomy_slug, 'default')), 0)
BEGIN
  SELECT RAISE(ABORT, 'sensitivity_reduction_requires_review');
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_taxonomy_rename AFTER UPDATE OF slug ON taxonomies
WHEN OLD.slug <> NEW.slug
BEGIN
  INSERT INTO data_class_floors (container_kind, container_key, level)
  SELECT 'taxonomy', NEW.slug, level FROM data_class_floors WHERE container_kind = 'taxonomy' AND container_key = OLD.slug
  ON CONFLICT(container_kind, container_key) DO UPDATE SET level = MAX(data_class_floors.level, excluded.level);
END;

CREATE TRIGGER IF NOT EXISTS sensitivity_retype_guard BEFORE UPDATE OF page_type ON pages
WHEN COALESCE(OLD.page_type, 'default') <> COALESCE(NEW.page_type, 'default')
AND COALESCE((SELECT level FROM page_sensitivity_floors WHERE uuid = OLD.uuid), 0)
  > COALESCE((SELECT level FROM data_class_floors WHERE container_kind = 'page_type' AND container_key = COALESCE(NEW.page_type, 'default')), 0)
BEGIN
  SELECT RAISE(ABORT, 'sensitivity_reduction_requires_review');
END;

INSERT INTO data_class_floors (container_kind, container_key, level)
SELECT container_kind, container_key, CASE class WHEN 'phi' THEN 40 WHEN 'spi' THEN 30 WHEN 'confidential' THEN 20 ELSE 10 END FROM data_classes
WHERE class IN ('pii', 'confidential', 'spi', 'phi') AND container_kind IN ('page_type', 'taxonomy', 'media_prefix', 'plugin', 'table')
AND length(trim(container_key)) > 0
ON CONFLICT(container_kind, container_key) DO UPDATE SET level = MAX(data_class_floors.level, excluded.level);
INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources  GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);

-- Classification policy generation: changes, including change-and-restore,
-- invalidate previously resolved mutation classifications.
CREATE TABLE IF NOT EXISTS classification_policy_version (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version >= 0)
);
INSERT OR IGNORE INTO classification_policy_version (id, version) VALUES (1, 0);
CREATE TRIGGER IF NOT EXISTS classification_version_data_classes_insert AFTER INSERT ON data_classes BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_classes_update AFTER UPDATE ON data_classes BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_classes_delete AFTER DELETE ON data_classes BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_class_floors_insert AFTER INSERT ON data_class_floors BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_class_floors_update AFTER UPDATE ON data_class_floors BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_class_floors_delete AFTER DELETE ON data_class_floors BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;

-- Records under hold (W12). Purging a held page from trash is refused, by hand
-- or by retention, until the hold is released or its keep_until date passes. Keyed by page uuid, which a page
-- keeps through trash and restore, so a hold can be placed before deletion.
-- Released holds are kept as the record of who held what, when and why.
CREATE TABLE IF NOT EXISTS record_holds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_uuid TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    placed_by INTEGER NOT NULL,
    placed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    released_by INTEGER,
    released_at TEXT,
    -- Set when a plugin placed the hold (its id); placed_by is then the acting user, or 0.
    placed_by_plugin TEXT,
    -- Last day kept (YYYY-MM-DD). After it the hold no longer counts, with
    -- nothing to release; NULL holds until someone releases it.
    keep_until TEXT CHECK (keep_until IS NULL OR keep_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_record_holds_active ON record_holds (page_uuid) WHERE released_at IS NULL;
