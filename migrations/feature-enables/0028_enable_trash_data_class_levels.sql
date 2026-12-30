-- The trash half of 0027_data_class_levels.sql, which rebuilt data_class_floors
-- and so dropped the triggers that raise trashed pages when a class is set.
-- feature: trash
--
-- A site that turned trash off but still has the trash tables needs this file
-- too: classification refuses to resolve while these triggers are missing.
CREATE TRIGGER IF NOT EXISTS sensitivity_trash_policy_insert AFTER INSERT ON data_class_floors BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_trash_sources WHERE container_kind = NEW.container_kind AND container_key = NEW.container_key GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;
CREATE TRIGGER IF NOT EXISTS sensitivity_trash_policy_update AFTER UPDATE ON data_class_floors WHEN NEW.level > OLD.level BEGIN
  INSERT INTO page_sensitivity_floors (uuid, level)
  SELECT uuid, MAX(level) FROM sensitivity_trash_sources WHERE container_kind = NEW.container_kind AND container_key = NEW.container_key GROUP BY uuid
  ON CONFLICT(uuid) DO UPDATE SET level = MAX(page_sensitivity_floors.level, excluded.level);
END;
