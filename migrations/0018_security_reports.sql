-- G7 (A.6.8) workforce security reports, for databases that already applied
-- the baseline (src/features/audit/schema.sql). Idempotent.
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
