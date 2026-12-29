-- feature: credits
-- Additive upgrade for credit refunds (Plugin §10.6, F09): adds payer_user_id
-- and quantity to plugin_charge_receipts and creates plugin_refund_receipts.
-- Safe to run on both upgraded databases and fresh installs.
CREATE TABLE plugin_charge_receipts_next(
    plugin_id TEXT NOT NULL,
    charge_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response TEXT NOT NULL,
    payer_user_id INTEGER,
    quantity INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (plugin_id, charge_id)
);
INSERT INTO plugin_charge_receipts_next (plugin_id, charge_id, fingerprint, response)
SELECT plugin_id, charge_id, fingerprint, response FROM plugin_charge_receipts;
DROP TABLE plugin_charge_receipts;
ALTER TABLE plugin_charge_receipts_next RENAME TO plugin_charge_receipts;

CREATE TABLE IF NOT EXISTS plugin_refund_receipts(
    plugin_id TEXT NOT NULL,
    refund_id TEXT NOT NULL,
    charge_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    refunded INTEGER NOT NULL,
    currency TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    PRIMARY KEY (plugin_id, refund_id)
);
CREATE INDEX IF NOT EXISTS idx_plugin_refund_receipts_charge ON plugin_refund_receipts(plugin_id, charge_id);
