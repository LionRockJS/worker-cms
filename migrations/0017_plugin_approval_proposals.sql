-- G4 (A.5.3) plugin trust-grant proposals, for databases that already
-- applied the baseline (src/features/plugins/schema.sql). Idempotent.
-- G4 (A.5.3): a plugin trust grant proposed by one administrator and applied
-- only when another approves it. Used when REGULATED_MODE or
-- INDEPENDENT_APPROVAL_REQUIRED is on. `base` fingerprints the plugin's
-- registration when proposed; a changed registration makes the proposal stale.
CREATE TABLE IF NOT EXISTS plugin_approval_proposals(
    id TEXT PRIMARY KEY NOT NULL,
    plugin_row_id INTEGER NOT NULL,
    action TEXT NOT NULL CHECK(length(action) BETWEEN 1 AND 64),
    approval_key TEXT CHECK(approval_key IS NULL OR length(approval_key) <= 512),
    access TEXT CHECK(access IS NULL OR length(access) <= 16),
    base TEXT NOT NULL CHECK(json_valid(base)),
    proposed_by INTEGER NOT NULL,
    proposed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'approving', 'approved', 'rejected', 'stale')),
    decided_by INTEGER,
    decided_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_plugin_approval_proposals_state ON plugin_approval_proposals(state, plugin_row_id);
