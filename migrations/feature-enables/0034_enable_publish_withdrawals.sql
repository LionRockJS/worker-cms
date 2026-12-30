-- feature: publish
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
