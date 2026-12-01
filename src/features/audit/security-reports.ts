// ============================================================
// Workforce security reports (G7; A.6.8).
//
// Anyone signed in can report a suspected security event. The report gets a
// reference the reporter keeps (their acknowledgement), and is routed to the
// incident receiver (AUDIT_MONITOR) as a reference and category only: the
// description stays in the CMS behind audit:read, so the reporting channel is
// not a way to move personal data or PHI out. A responder acknowledges it with
// a severity and an optional assignee, then closes it with an outcome and a
// case reference. Every step is an audit event in the same batch as its change.
// Unrouted reports are retried by cron; one left unacknowledged for a day is
// escalated once.
// ============================================================

import type { AppContext } from '../../core/http/context';
import type { Env } from '../../types';
import { captureSelfAuthorization } from '../../core/auth/access/access-authorization';
import { mutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { classFor } from '../../core/compliance/classification/model';
import { monitorSource } from '../../core/compliance/audit/audit-outages';
import { abortIf } from '../../core/db/transaction-guard';
import { REFERENCE_PATTERN, REVIEW_OUTCOMES } from './signal-review';

export const REPORT_CATEGORIES = ['phishing', 'lost-device', 'unauthorized-access', 'data-disclosure', 'malware', 'other'] as const;
export const REPORT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export const MAX_DESCRIPTION = 1000;
export const ESCALATE_AFTER_HOURS = 24;
const MAX_ROUTE_ATTEMPTS = 8;

export type ReportCategory = typeof REPORT_CATEGORIES[number];

export interface SecurityReport {
  id: string;
  reference: string;
  category: ReportCategory;
  description: string;
  reportedBy: number;
  reportedAt: string;
  state: 'received' | 'acknowledged' | 'closed';
  severity: string | null;
  assignee: number | null;
  routedAt: string | null;
  escalatedAt: string | null;
}

interface ReportRow {
  id: string; reference: string; category: ReportCategory; description: string; reported_by: number; reported_at: string;
  state: SecurityReport['state']; severity: string | null; assignee: number | null; route_attempts: number;
  routed_at: string | null; escalated_at: string | null;
}
const toReport = (row: ReportRow): SecurityReport => ({
  id: row.id, reference: row.reference, category: row.category, description: row.description, reportedBy: row.reported_by,
  reportedAt: row.reported_at, state: row.state, severity: row.severity, assignee: row.assignee,
  routedAt: row.routed_at, escalatedAt: row.escalated_at,
});

async function authority(c: AppContext) {
  const captured = await captureSelfAuthorization(c.env, c.get('user'));
  if (!captured.allowed) throw new Error('Report authority unavailable');
  return captured;
}

/** Record a report and try to route it at once. Returns its reference. */
export async function submitReport(c: AppContext, category: ReportCategory, description: string): Promise<string> {
  const auth = await authority(c);
  const id = crypto.randomUUID();
  const reference = `SR-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  const evidence = mutationAuditEvidence(c, {
    action: 'security.report', entityType: 'security_report', entityId: reference, detail: { category },
  }, classFor(auth.policy, 'table', 'security_reports') ?? 'pii', { requirePreviousChange: true, policy: auth.policy });
  await c.env.DB.batch([
    auth.guard(),
    c.env.DB.prepare('INSERT INTO security_reports (id, reference, category, description, reported_by) VALUES (?, ?, ?, ?, ?)')
      .bind(id, reference, category, description, Number(c.get('user').sub)),
    evidence.write,
    evidence.guard,
  ]);
  await routeReport(c.env, id).catch(() => false);
  return reference;
}

/** POST one alert to the incident receiver. Reference and category only. */
async function sendAlert(env: Env, kind: 'workforce-report' | 'workforce-report-escalation', report: Pick<SecurityReport, 'id' | 'reference' | 'category' | 'reportedAt'>): Promise<boolean> {
  const source = monitorSource(env);
  if (!env.AUDIT_MONITOR || !source) return false;
  try {
    const response = await env.AUDIT_MONITOR.fetch('https://audit-monitor.internal/incidents', {
      method: 'POST', signal: AbortSignal.timeout(2000),
      headers: { 'content-type': 'application/json', 'Idempotency-Key': `${kind}:${report.id}` },
      body: JSON.stringify({ version: 1, kind, source, reference: report.reference, category: report.category,
        reportedAt: new Date(`${report.reportedAt.replace(' ', 'T')}${report.reportedAt.endsWith('Z') ? '' : 'Z'}`).toISOString() }),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Route one unrouted report, recording the attempt either way. */
export async function routeReport(env: Env, id: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT * FROM security_reports WHERE id = ? AND routed_at IS NULL').bind(id).first<ReportRow>();
  if (!row || row.route_attempts >= MAX_ROUTE_ATTEMPTS || !env.AUDIT_MONITOR || !monitorSource(env)) return false;
  const delivered = await sendAlert(env, 'workforce-report', toReport(row));
  const attempts = row.route_attempts + 1;
  const backoff = Math.min(3600, 60 * 2 ** Math.min(attempts - 1, 6));
  await env.DB.prepare(`UPDATE security_reports SET route_attempts = ?, next_route_at = ?,
    routed_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE routed_at END WHERE id = ?`)
    .bind(attempts, Math.floor(Date.now() / 1000) + backoff, delivered ? 1 : 0, id).run();
  return delivered;
}

/** Cron step: retry unrouted reports and escalate ones nobody acknowledged in time. */
export async function routeReports(env: Env, limit = 10): Promise<{ routed: number; escalated: number; open: number }> {
  const now = Math.floor(Date.now() / 1000);
  const due = await env.DB.prepare(`SELECT id FROM security_reports WHERE routed_at IS NULL AND route_attempts < ? AND next_route_at <= ?
    ORDER BY rowid LIMIT ?`).bind(MAX_ROUTE_ATTEMPTS, now, limit).all<{ id: string }>();
  let routed = 0;
  for (const { id } of due.results) if (await routeReport(env, id)) routed++;
  const stale = await env.DB.prepare(`SELECT * FROM security_reports WHERE state = 'received' AND escalated_at IS NULL
    AND reported_at <= datetime('now', ?) ORDER BY rowid LIMIT ?`).bind(`-${ESCALATE_AFTER_HOURS} hours`, limit).all<ReportRow>();
  let escalated = 0;
  for (const row of stale.results) {
    if (await sendAlert(env, 'workforce-report-escalation', toReport(row))) {
      await env.DB.prepare('UPDATE security_reports SET escalated_at = CURRENT_TIMESTAMP WHERE id = ? AND escalated_at IS NULL').bind(row.id).run();
      escalated++;
    }
  }
  const open = (await env.DB.prepare("SELECT COUNT(*) AS n FROM security_reports WHERE state <> 'closed'").first<{ n: number }>())?.n ?? 0;
  return { routed, escalated, open };
}

export async function openReports(env: Env, limit = 100): Promise<SecurityReport[]> {
  const { results } = await env.DB.prepare("SELECT * FROM security_reports WHERE state <> 'closed' ORDER BY rowid LIMIT ?").bind(limit).all<ReportRow>();
  return results.map(toReport);
}

export async function reportByReference(env: Env, reference: string): Promise<SecurityReport | null> {
  const row = await env.DB.prepare('SELECT * FROM security_reports WHERE reference = ?').bind(reference).first<ReportRow>();
  return row ? toReport(row) : null;
}

/** Move a report between triage states with its audit event in the same batch. */
async function triage(c: AppContext, report: SecurityReport, from: SecurityReport['state'], action: string,
  update: { sql: string; args: unknown[] }, detail: Record<string, unknown>): Promise<boolean> {
  const auth = await authority(c);
  const evidence = mutationAuditEvidence(c, { action, entityType: 'security_report', entityId: report.reference, detail },
    classFor(auth.policy, 'table', 'security_reports') ?? 'pii', { requirePreviousChange: true, policy: auth.policy });
  const user = Number(c.get('user').sub);
  try {
    await c.env.DB.batch([
      auth.guard(),
      c.env.DB.prepare(`UPDATE security_reports SET ${update.sql} WHERE id = ? AND state = ?`).bind(...update.args, user, report.id, from),
      evidence.write,
      evidence.guard,
      abortIf(c.env, 'EXISTS (SELECT 1 FROM security_reports WHERE id = ? AND state = ?)', [report.id, from]),
    ]);
    return true;
  } catch (error) {
    if ((await reportByReference(c.env, report.reference))?.state !== from) return false;
    throw error;
  }
}

export function acknowledgeReport(c: AppContext, report: SecurityReport, severity: string, assignee: number | null): Promise<boolean> {
  return triage(c, report, 'received', 'security.report-acknowledge', {
    sql: "state = 'acknowledged', severity = ?, assignee = ?, acknowledged_by = ?, acknowledged_at = CURRENT_TIMESTAMP",
    args: [severity, assignee],
  }, { severity, assignee, category: report.category });
}

export function closeReport(c: AppContext, report: SecurityReport, outcome: string, caseReference: string | null): Promise<boolean> {
  return triage(c, report, 'acknowledged', 'security.report-close', {
    sql: "state = 'closed', outcome = ?, case_reference = ?, closed_by = ?, closed_at = CURRENT_TIMESTAMP",
    args: [outcome, caseReference],
  }, { outcome, case_reference: caseReference, category: report.category });
}

export const validOutcome = (value: string) => (REVIEW_OUTCOMES as readonly string[]).includes(value);
export const validCaseReference = (value: string) => REFERENCE_PATTERN.test(value);
