-- Core §§4.3, 9. Check inside the writing transaction, including parent
-- arrival, restoration, imports, and moves made by concurrent editors.
-- UNION bounds traversal even if existing data already contains a loop.
-- An unresolved parent_uuid may refer to a parent arriving later.

CREATE TRIGGER pages_no_parent_loop_insert AFTER INSERT ON pages
WHEN (NEW.page_id IS NOT NULL OR NEW.parent_uuid IS NOT NULL)
BEGIN
    SELECT RAISE(ABORT, 'parent_loop') WHERE EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT COALESCE(NEW.page_id, (SELECT id FROM pages WHERE uuid = NEW.parent_uuid))
            UNION
            SELECT COALESCE(p.page_id, (SELECT id FROM pages WHERE uuid = p.parent_uuid))
            FROM pages p JOIN ancestors a ON p.id = a.id
        )
        SELECT 1 FROM ancestors WHERE id = NEW.id
    );
END;

CREATE TRIGGER pages_no_parent_loop_update AFTER UPDATE OF page_id, parent_uuid ON pages
WHEN (NEW.page_id IS NOT NULL OR NEW.parent_uuid IS NOT NULL)
 AND (NEW.page_id IS NOT OLD.page_id OR NEW.parent_uuid IS NOT OLD.parent_uuid)
BEGIN
    SELECT RAISE(ABORT, 'parent_loop') WHERE EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT COALESCE(NEW.page_id, (SELECT id FROM pages WHERE uuid = NEW.parent_uuid))
            UNION
            SELECT COALESCE(p.page_id, (SELECT id FROM pages WHERE uuid = p.parent_uuid))
            FROM pages p JOIN ancestors a ON p.id = a.id
        )
        SELECT 1 FROM ancestors WHERE id = NEW.id
    );
END;

CREATE TRIGGER tags_no_parent_loop_insert AFTER INSERT ON tags
WHEN (NEW.parent_tag IS NOT NULL OR NEW.parent_uuid IS NOT NULL)
BEGIN
    SELECT RAISE(ABORT, 'parent_loop') WHERE EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT COALESCE(NEW.parent_tag, (SELECT id FROM tags WHERE uuid = NEW.parent_uuid))
            UNION
            SELECT COALESCE(p.parent_tag, (SELECT id FROM tags WHERE uuid = p.parent_uuid))
            FROM tags p JOIN ancestors a ON p.id = a.id
        )
        SELECT 1 FROM ancestors WHERE id = NEW.id
    );
END;

CREATE TRIGGER tags_no_parent_loop_update AFTER UPDATE OF parent_tag, parent_uuid ON tags
WHEN (NEW.parent_tag IS NOT NULL OR NEW.parent_uuid IS NOT NULL)
 AND (NEW.parent_tag IS NOT OLD.parent_tag OR NEW.parent_uuid IS NOT OLD.parent_uuid)
BEGIN
    SELECT RAISE(ABORT, 'parent_loop') WHERE EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT COALESCE(NEW.parent_tag, (SELECT id FROM tags WHERE uuid = NEW.parent_uuid))
            UNION
            SELECT COALESCE(p.parent_tag, (SELECT id FROM tags WHERE uuid = p.parent_uuid))
            FROM tags p JOIN ancestors a ON p.id = a.id
        )
        SELECT 1 FROM ancestors WHERE id = NEW.id
    );
END;
