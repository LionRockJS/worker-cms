-- feature: publish
-- Monotonic per-(target, page_uuid) delivery revision counters (Plugin §12).
CREATE TABLE IF NOT EXISTS publish_page_revisions (
    target_id TEXT NOT NULL,
    page_uuid TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    last_operation_id TEXT NOT NULL,
    PRIMARY KEY (target_id, page_uuid)
);
