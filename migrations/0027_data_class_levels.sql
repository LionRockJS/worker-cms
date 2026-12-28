-- Two more data classes, confidential and spi, between pii and phi
-- (src/core/compliance/classification/model.ts).
--
-- Stored levels were 1 (pii) and 2 (phi), which leaves no room between them.
-- They become 10, 20, 30 and 40. SQLite cannot change a CHECK, so both level
-- tables are rebuilt. Dropping data_class_floors also drops the triggers on it:
-- the core ones are recreated here, and the trash ones by
-- 0028_enable_trash_data_class_levels.sql. Safe to run on a fresh install.
--
-- Code from before this file reads the new levels as invalid and refuses
-- classified reads, publishing and public media until the new code is deployed.
CREATE TABLE data_class_floors_copy AS SELECT container_kind, container_key, CASE level WHEN 1 THEN 10 WHEN 2 THEN 40 ELSE level END AS level FROM data_class_floors;
CREATE TABLE page_sensitivity_floors_copy AS SELECT uuid, CASE level WHEN 1 THEN 10 WHEN 2 THEN 40 ELSE level END AS level FROM page_sensitivity_floors;
DROP TABLE data_class_floors;
DROP TABLE page_sensitivity_floors;

CREATE TABLE IF NOT EXISTS data_class_floors (
  container_kind TEXT NOT NULL,
  container_key TEXT NOT NULL,
  level INTEGER NOT NULL CHECK(level IN (10, 20, 30, 40)),
  PRIMARY KEY(container_kind, container_key)
);
CREATE TABLE IF NOT EXISTS page_sensitivity_floors (
  uuid TEXT PRIMARY KEY NOT NULL,
  level INTEGER NOT NULL CHECK(level IN (10, 20, 30, 40))
);

-- Copied before the triggers exist, so nothing is derived from the old rows.
INSERT INTO data_class_floors (container_kind, container_key, level) SELECT container_kind, container_key, level FROM data_class_floors_copy;
INSERT INTO page_sensitivity_floors (uuid, level) SELECT uuid, level FROM page_sensitivity_floors_copy;
DROP TABLE data_class_floors_copy;
DROP TABLE page_sensitivity_floors_copy;

DROP TRIGGER sensitivity_class_insert;
DROP TRIGGER sensitivity_class_update;
CREATE TRIGGER IF NOT EXISTS sensitivity_class_insert AFTER INSERT ON data_classes
WHEN NEW.class IN ('pii', 'confidential', 'spi', 'phi') AND NEW.container_kind IN ('page_type', 'taxonomy', 'media_prefix', 'plugin', 'table')
AND length(trim(NEW.container_key)) > 0
BEGIN
  INSERT INTO data_class_floors (container_kind, container_key, level)
  VALUES (NEW.container_kind, NEW.container_key, CASE NEW.class WHEN 'phi' THEN 40 WHEN 'spi' THEN 30 WHEN 'confidential' THEN 20 ELSE 10 END)
  ON CONFLICT(container_kind, container_key) DO UPDATE SET level = MAX(data_class_floors.level, excluded.level);
END;
CREATE TRIGGER IF NOT EXISTS sensitivity_class_update AFTER UPDATE ON data_classes
WHEN NEW.class IN ('pii', 'confidential', 'spi', 'phi') AND NEW.container_kind IN ('page_type', 'taxonomy', 'media_prefix', 'plugin', 'table')
AND length(trim(NEW.container_key)) > 0
BEGIN
  INSERT INTO data_class_floors (container_kind, container_key, level)
  VALUES (NEW.container_kind, NEW.container_key, CASE NEW.class WHEN 'phi' THEN 40 WHEN 'spi' THEN 30 WHEN 'confidential' THEN 20 ELSE 10 END)
  ON CONFLICT(container_kind, container_key) DO UPDATE SET level = MAX(data_class_floors.level, excluded.level);
END;
CREATE TRIGGER IF NOT EXISTS sensitivity_policy_insert AFTER INSERT ON data_class_floors BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE container_kind = NEW.container_kind AND container_key = NEW.container_key GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;
CREATE TRIGGER IF NOT EXISTS sensitivity_policy_update AFTER UPDATE ON data_class_floors WHEN NEW.level > OLD.level BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_page_sources WHERE container_kind = NEW.container_kind AND container_key = NEW.container_key GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_class_floors_insert AFTER INSERT ON data_class_floors BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_class_floors_update AFTER UPDATE ON data_class_floors BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;
CREATE TRIGGER IF NOT EXISTS classification_version_data_class_floors_delete AFTER DELETE ON data_class_floors BEGIN
  UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Classification version unavailable') END;
END;

-- A mutation that resolved the old levels must not commit against the new ones.
UPDATE classification_policy_version SET version = version + 1 WHERE id = 1;
