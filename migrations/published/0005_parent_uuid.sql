-- Parents by uuid (docs/cms-publish-protocol.md 8.1, docs/uuid-release-plan.md
-- step 2). Same column as the host database's migrations/0025_parent_uuid.sql.
-- The publisher writes it; a site that writes submissions may leave it out.
ALTER TABLE pages ADD COLUMN parent_uuid TEXT;
ALTER TABLE tags ADD COLUMN parent_uuid TEXT;
CREATE INDEX idx_pages_parent_uuid ON pages(parent_uuid);
CREATE INDEX idx_pages_page_type_parent_uuid ON pages(page_type, parent_uuid);

-- Filling the column is not an edit, so updated_at must not move.
DROP TRIGGER pages_updated_at;
DROP TRIGGER tags_updated_at;
UPDATE pages SET parent_uuid = (SELECT parent.uuid FROM pages parent WHERE parent.id = pages.page_id) WHERE page_id IS NOT NULL;
UPDATE tags SET parent_uuid = (SELECT parent.uuid FROM tags parent WHERE parent.id = tags.parent_tag) WHERE parent_tag IS NOT NULL;
CREATE TRIGGER pages_updated_at AFTER UPDATE ON pages WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE pages SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;
CREATE TRIGGER tags_updated_at AFTER UPDATE ON tags WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
    UPDATE tags SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;
