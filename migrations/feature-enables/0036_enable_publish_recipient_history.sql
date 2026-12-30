-- feature: publish
-- Pages sent to targets whose publication nobody has confirmed yet. The first
-- confirmation removes the row and announces the publish event (P23, P24).
CREATE TABLE IF NOT EXISTS publish_unannounced (
    page_uuid TEXT PRIMARY KEY
);

-- Deliveries made before 0034 left no recipient record. Take them from the
-- operation journal: the last thing sent to a destination for a page was a
-- publication, or a removal it never confirmed. The journal keeps a limited
-- period, so older deliveries still need checking by hand.
INSERT OR IGNORE INTO publish_recipients (page_uuid, recipient, target_id)
SELECT page_uuid, destination, destination FROM (
    SELECT target.value AS page_uuid, o.destination, o.kind, o.state, o.resolution, MAX(o.rowid)
    FROM external_operations o, json_each(o.targets) target
    WHERE o.kind IN ('publish.page', 'publish.unpublish') AND o.state <> 'withheld'
      AND (o.destination IN ('d1', 'r2') OR o.destination LIKE 'plugin:%')
    GROUP BY target.value, o.destination
) WHERE kind = 'publish.page'
    OR NOT (state = 'done' OR (state = 'resolved' AND resolution IN ('confirmed', 'reapplied')));
