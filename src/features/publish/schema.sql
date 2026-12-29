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
