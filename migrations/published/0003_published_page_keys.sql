-- Additive upgrade for published databases created before published_page_keys
-- joined the baseline (src/features/publish/published.sql). Delete once applied everywhere.
-- Data keys for sealed lect fields of page types that publish ciphertext,
-- wrapped under PII_PUBLISH_KEK (src/features/publish/projection.ts). Named
-- apart from the host's own page_keys so this database can also be the next
-- host's working set. Replaced on every publish of the page, removed on unpublish.
CREATE TABLE IF NOT EXISTS published_page_keys (
    page_uuid TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version >= 1),
    wrapped_dek TEXT NOT NULL,
    PRIMARY KEY(page_uuid, version)
) WITHOUT ROWID;
