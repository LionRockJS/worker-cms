-- Publish §8.1. Keep the old names writable during the site rollout.
-- Existing values are backfilled without changing the publication timestamp.

ALTER TABLE pages ADD COLUMN parent_id INTEGER;
DROP TRIGGER pages_updated_at;
UPDATE pages SET parent_id = page_id WHERE page_id IS NOT NULL;
CREATE TRIGGER pages_updated_at AFTER UPDATE ON pages WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
  UPDATE pages SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;
CREATE TRIGGER pages_parent_insert AFTER INSERT ON pages WHEN NEW.parent_id IS NOT NEW.page_id BEGIN
  SELECT RAISE(ABORT, 'conflicting parent ids') WHERE NEW.parent_id IS NOT NULL AND NEW.page_id IS NOT NULL;
  UPDATE pages SET parent_id = COALESCE(NEW.parent_id, NEW.page_id), page_id = COALESCE(NEW.parent_id, NEW.page_id) WHERE id = NEW.id;
END;
CREATE TRIGGER pages_parent_update AFTER UPDATE OF parent_id, page_id ON pages
WHEN NEW.parent_id IS NOT NEW.page_id BEGIN
  SELECT RAISE(ABORT, 'conflicting parent ids') WHERE NEW.parent_id IS NOT OLD.parent_id AND NEW.page_id IS NOT OLD.page_id;
  UPDATE pages SET parent_id = NEW.page_id WHERE id = NEW.id AND NEW.parent_id IS OLD.parent_id;
  UPDATE pages SET page_id = NEW.parent_id WHERE id = NEW.id AND NEW.page_id IS OLD.page_id;
END;
CREATE INDEX idx_pages_parent_id ON pages(parent_id);

ALTER TABLE tags ADD COLUMN parent_id INTEGER;
DROP TRIGGER tags_updated_at;
UPDATE tags SET parent_id = parent_tag WHERE parent_tag IS NOT NULL;
CREATE TRIGGER tags_updated_at AFTER UPDATE ON tags WHEN old.updated_at < CURRENT_TIMESTAMP BEGIN
  UPDATE tags SET updated_at = CURRENT_TIMESTAMP WHERE id = old.id;
END;
CREATE TRIGGER tags_parent_insert AFTER INSERT ON tags WHEN NEW.parent_id IS NOT NEW.parent_tag BEGIN
  SELECT RAISE(ABORT, 'conflicting parent ids') WHERE NEW.parent_id IS NOT NULL AND NEW.parent_tag IS NOT NULL;
  UPDATE tags SET parent_id = COALESCE(NEW.parent_id, NEW.parent_tag), parent_tag = COALESCE(NEW.parent_id, NEW.parent_tag) WHERE id = NEW.id;
END;
CREATE TRIGGER tags_parent_update AFTER UPDATE OF parent_id, parent_tag ON tags
WHEN NEW.parent_id IS NOT NEW.parent_tag BEGIN
  SELECT RAISE(ABORT, 'conflicting parent ids') WHERE NEW.parent_id IS NOT OLD.parent_id AND NEW.parent_tag IS NOT OLD.parent_tag;
  UPDATE tags SET parent_id = NEW.parent_tag WHERE id = NEW.id AND NEW.parent_id IS OLD.parent_id;
  UPDATE tags SET parent_tag = NEW.parent_id WHERE id = NEW.id AND NEW.parent_tag IS OLD.parent_tag;
END;
CREATE INDEX idx_tags_parent_id ON tags(parent_id);
