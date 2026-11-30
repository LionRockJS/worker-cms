-- Per-page data keys for sealed lect fields (src/core/compliance/field-crypto).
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
