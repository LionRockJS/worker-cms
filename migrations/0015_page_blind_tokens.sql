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
