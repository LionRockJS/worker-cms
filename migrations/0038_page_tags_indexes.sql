-- Same indexes as the published database. Without them, every lookup of a page's
-- tags or a tag's pages, and the cascade from a deleted page, scans page_tags.
-- A fresh install already has them from the baseline.
CREATE INDEX IF NOT EXISTS idx_page_tags_page_id ON page_tags(page_id);
CREATE INDEX IF NOT EXISTS idx_page_tags_tag_id ON page_tags(tag_id);
