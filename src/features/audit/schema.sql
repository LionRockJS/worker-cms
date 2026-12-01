-- Feature: audit — the audit log reader, the archive and the retention sweep.
-- feature: audit
--
-- audit_events and data_classes are deliberately NOT here: recording must not
-- be droppable, so they live in the core schema. What this fragment owns is
-- what only the sweep touches — the seal ledger that makes the archive
-- verifiable.
--
-- requires: core

-- One row per archived segment. The sweep writes the segment to R2, records it
-- here, and only then prunes the rows it covers from D1.
CREATE TABLE IF NOT EXISTS audit_seals(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- The seq range this segment covers. Completeness is proven by the ranges
    -- joining end to end, which timestamps cannot do: Workers freezes the clock
    -- between I/O, so every event in one request shares one occurred_at.
    first_seq INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    event_count INTEGER NOT NULL,
    -- SHA-256 over the segment's canonical NDJSON.
    segment_hash TEXT NOT NULL,
    -- The previous seal's rolling_hash, so a segment cannot be replaced in
    -- isolation: swapping one breaks every seal after it.
    prev_hash TEXT,
    -- SHA-256(prev_hash || segment_hash).
    rolling_hash TEXT NOT NULL,
    r2_key TEXT NOT NULL,
    sealed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_seals_last_seq ON audit_seals (last_seq);

-- W5 archive protection. Additive only: audit_seals keeps its shape, and the
-- columns below never ALTER an existing table, so the enable migration that
-- carries this fragment is safe on a database that already has seals.

-- One row (id = 1). The sweep lease serialises cron runs, so two ticks cannot
-- archive overlapping ranges; the seal insert itself is also a compare-and-swap
-- on the chain head, so even a runner whose lease lapsed cannot fork the chain.
-- verified_seq is the prune ceiling: rows are deleted only up to the last seal
-- whose archived bytes were read back and matched. anchored_seq is how far the
-- chain has been handed to the independent checkpoint receiver.
CREATE TABLE IF NOT EXISTS audit_archive_state(
    id INTEGER PRIMARY KEY CHECK (id = 1),
    lease_holder TEXT,
    lease_expires_at INTEGER NOT NULL DEFAULT 0,
    verified_seq INTEGER NOT NULL DEFAULT 0,
    verified_hash TEXT,
    verified_at TEXT,
    anchored_seq INTEGER NOT NULL DEFAULT 0,
    anchored_at TEXT,
    -- Coarse fault fingerprint (kind plus segment key), so a persisting fault
    -- raises one incident rather than one per tick.
    fault TEXT,
    fault_at TEXT,
    -- Where the orphan reconciler resumes its bounded walk of the bucket.
    orphan_cursor TEXT
);

INSERT OR IGNORE INTO audit_archive_state (id) VALUES (1);

-- The segment a run intends to seal, frozen before the object is written.
-- Keyed by the chain position it extends, so there is only ever one candidate
-- per position: a retry recomputes these exact rows, checks any existing object
-- against segment_hash instead of overwriting it, and seals from this row.
CREATE TABLE IF NOT EXISTS audit_archive_intents(
    cursor_seq INTEGER PRIMARY KEY,
    first_seq INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    event_count INTEGER NOT NULL,
    segment_hash TEXT NOT NULL,
    prev_hash TEXT,
    rolling_hash TEXT NOT NULL,
    r2_key TEXT NOT NULL,
    -- Canonical segment format version; see SEGMENT_FORMATS in sweep.ts.
    format INTEGER NOT NULL,
    frozen_at TEXT NOT NULL
);

-- Archive objects found with no seal behind them. Never deleted by the CMS:
-- with a bucket lock they cannot be, and either way they are evidence.
-- status: superseded (inside sealed coverage, lines identical to the sealed
-- copy), divergent (inside coverage, lines differ) or unsealed (outside it).
CREATE TABLE IF NOT EXISTS audit_archive_orphans(
    r2_key TEXT PRIMARY KEY,
    first_seq INTEGER,
    last_seq INTEGER,
    object_hash TEXT,
    status TEXT NOT NULL,
    observed_at TEXT NOT NULL
);

-- G7 (A.6.8): security concerns reported by anyone signed in. The description
-- stays here, behind audit:read; alerts to the incident receiver carry only the
-- reference and category. Triage records acknowledgement, severity, assignee
-- and a closing outcome with a case reference, never free text.
CREATE TABLE IF NOT EXISTS security_reports(
    id TEXT PRIMARY KEY NOT NULL,
    reference TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL CHECK(category IN ('phishing', 'lost-device', 'unauthorized-access', 'data-disclosure', 'malware', 'other')),
    description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 1000),
    reported_by INTEGER NOT NULL,
    reported_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    state TEXT NOT NULL DEFAULT 'received' CHECK(state IN ('received', 'acknowledged', 'closed')),
    severity TEXT CHECK(severity IS NULL OR severity IN ('low', 'medium', 'high', 'critical')),
    assignee INTEGER,
    acknowledged_by INTEGER,
    acknowledged_at DATETIME,
    outcome TEXT CHECK(outcome IS NULL OR outcome IN ('no-action', 'false-positive', 'incident-opened')),
    case_reference TEXT CHECK(case_reference IS NULL OR length(case_reference) <= 120),
    closed_by INTEGER,
    closed_at DATETIME,
    route_attempts INTEGER NOT NULL DEFAULT 0,
    next_route_at INTEGER NOT NULL DEFAULT 0,
    routed_at DATETIME,
    escalated_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_security_reports_state ON security_reports(state, reported_at);
