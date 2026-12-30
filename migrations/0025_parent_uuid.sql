-- Parents by uuid (docs/cms-core-protocol.md 4.3, docs/uuid-release-plan.md step 2).
-- An id is only valid inside one database, so a page or tag also keeps the uuid
-- of its parent. The column, its index and its triggers exist only in this
-- migration: SQLite cannot add a column idempotently, and a fresh install
-- applies this file too.
ALTER TABLE pages ADD COLUMN parent_uuid TEXT;
ALTER TABLE tags ADD COLUMN parent_uuid TEXT;
CREATE INDEX idx_pages_parent_uuid ON pages(parent_uuid);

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

-- Every writer sets page_id or parent_tag; these keep parent_uuid in step, so no
-- writer can forget it. A writer that sets both itself is left alone.
CREATE TRIGGER pages_parent_insert AFTER INSERT ON pages WHEN NEW.page_id IS NOT NULL AND NEW.parent_uuid IS NULL BEGIN
    UPDATE pages SET parent_uuid = (SELECT parent.uuid FROM pages parent WHERE parent.id = NEW.page_id) WHERE id = NEW.id;
END;
CREATE TRIGGER pages_parent_update AFTER UPDATE OF page_id ON pages
WHEN NEW.page_id IS NOT OLD.page_id AND NEW.parent_uuid IS OLD.parent_uuid BEGIN
    UPDATE pages SET parent_uuid = (SELECT parent.uuid FROM pages parent WHERE parent.id = NEW.page_id) WHERE id = NEW.id;
END;
-- A page can arrive before its parent. It then has parent_uuid without page_id,
-- and is linked when the parent is created, restored or imported.
CREATE TRIGGER pages_parent_arrival AFTER INSERT ON pages BEGIN
    UPDATE pages SET page_id = NEW.id WHERE parent_uuid = NEW.uuid AND page_id IS NOT NEW.id;
END;
CREATE TRIGGER tags_parent_insert AFTER INSERT ON tags WHEN NEW.parent_tag IS NOT NULL AND NEW.parent_uuid IS NULL BEGIN
    UPDATE tags SET parent_uuid = (SELECT parent.uuid FROM tags parent WHERE parent.id = NEW.parent_tag) WHERE id = NEW.id;
END;
CREATE TRIGGER tags_parent_update AFTER UPDATE OF parent_tag ON tags WHEN NEW.parent_tag IS NOT OLD.parent_tag BEGIN
    UPDATE tags SET parent_uuid = (SELECT parent.uuid FROM tags parent WHERE parent.id = NEW.parent_tag) WHERE id = NEW.id;
END;

-- Submission types start as the page types that this site has imported before
-- (docs/cms-publish-protocol.md section 11). A type that also has pages made here
-- is left out, since pages of a listed type can no longer be published.
INSERT INTO settings (key, value)
SELECT 'submissions.types', json_group_array(page_type) FROM (
    SELECT page_type FROM (
        SELECT p.page_type,
            EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = p.id AND v.action = 'ingest-submission') AS imported,
            EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = p.id AND v.action = 'pull-published') AS pulled
        FROM pages p WHERE p.page_type IS NOT NULL)
    GROUP BY page_type HAVING MAX(imported) = 1 AND MIN(MAX(imported, pulled)) = 1 ORDER BY page_type)
HAVING COUNT(*) > 0
ON CONFLICT(key) DO NOTHING;
