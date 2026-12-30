-- feature: publish

-- Submission sources to erase from the published database (W12). Purging a
-- submission mirror records its uuid here in the same batch; the source row is
-- deleted after the purge commits and erased_at confirms it. A row with no
-- erased_at is retried by cron. Ingest never mirrors a uuid listed here, so a
-- restored published database cannot bring an erased submission back.
CREATE TABLE IF NOT EXISTS submission_erasures (
    uuid TEXT PRIMARY KEY,
    requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    erased_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_submission_erasures_pending ON submission_erasures (requested_at) WHERE erased_at IS NULL;

-- Append-only policy revisions. An empty rules array revokes all approvals.
CREATE TABLE IF NOT EXISTS publication_approvals (
    version INTEGER PRIMARY KEY CHECK (version > 0),
    rules TEXT NOT NULL CHECK (json_valid(rules) AND json_type(rules) = 'array'),
    approved_by INTEGER NOT NULL,
    approved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Monotonic per-(target, page_uuid) delivery revision counters (Plugin §12).
-- Never reset on trash or restore; retries reuse the revision stored for last_operation_id.
CREATE TABLE IF NOT EXISTS publish_page_revisions (
    target_id TEXT NOT NULL,
    page_uuid TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    last_operation_id TEXT NOT NULL,
    PRIMARY KEY (target_id, page_uuid)
);
-- Keep possible recipients even when a plugin or store is unavailable.
CREATE TABLE IF NOT EXISTS publish_recipients (
    page_uuid TEXT NOT NULL,
    recipient TEXT NOT NULL,
    target_id TEXT NOT NULL,
    PRIMARY KEY (page_uuid, recipient)
);

-- A store-wide lease serializes page changes, including the shared R2 index.
CREATE TABLE IF NOT EXISTS publish_store_leases (
    destination TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires INTEGER NOT NULL
);

-- The revision row owns ordering. This row survives loss of the draft or acknowledgement.
CREATE TABLE IF NOT EXISTS publish_withdrawals (
    recipient TEXT NOT NULL,
    target_id TEXT NOT NULL,
    page_uuid TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL,
    PRIMARY KEY (recipient, page_uuid)
);
CREATE INDEX IF NOT EXISTS idx_publish_withdrawals_due ON publish_withdrawals(retry_at);

-- Pages sent to targets whose publication nobody has confirmed yet. The first
-- confirmation removes the row and announces the publish event (P23, P24).
CREATE TABLE IF NOT EXISTS publish_unannounced (
    page_uuid TEXT PRIMARY KEY
);
