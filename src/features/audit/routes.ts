import { notice, readNotice } from '../../core/http/notice';
import { captureAccessAuthorization } from '../../core/auth/access/access-authorization';
import { recordPolicyDenial } from '../../core/compliance/audit/denials';
// The audit log reader.
//
// Read-only on purpose: nothing here updates or deletes audit_events. Pruning
// belongs to the retention sweep alone, so there is no route an operator could
// use to edit their own trail.

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { releaseExpectation, runReleaseDrill } from './release-drill';
import { auditClassesPage, auditPage, auditReviewPage, securityReportPage } from './template';
import { acknowledgeReport, closeReport, MAX_DESCRIPTION, openReports, REPORT_CATEGORIES, REPORT_SEVERITIES, reportByReference, submitReport, validCaseReference, validOutcome, type ReportCategory } from './security-reports';
import { archiveHealth, reviewSignals } from './signals';
import type { Env, Variables } from '../../types';
import type { AppContext } from '../../core/http/context';
import { dashboardPagination } from '../../core/render/pagination';
import { renderPage } from '../../core/render/chrome';
import { dashboardPageNumber, dashboardPageSize } from '../../core/http/list-query';
import { contextActor } from '../../core/compliance/audit/envelope';
import { logAudit, writeAuditRows } from '../../core/compliance/audit/writers';
import { mutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { auditUnavailable, flushReadAudit, recordRead, recordTableReads } from '../../core/compliance/audit/access-log';
import { abortIf } from '../../core/db/transaction-guard';
import { outageEnabled, recordAuditOutage } from '../../core/compliance/audit/audit-outages';
import { outagePage, readOutage, reconcileOutage, type OutageReview } from './outages';
import { lastSignalReview, REFERENCE_PATTERN, REVIEW_OUTCOMES, reviewIntervalDays, reviewOverdue, SIGNAL_REVIEW_ACTION,
  SIGNAL_REVIEW_TARGET, type ReviewOutcome } from './signal-review';
import { classificationPolicyGuard } from '../../core/compliance/classification/guards';
import {
  CONTAINER_KINDS,
  DATA_CLASSES,
  classAtLevelSql,
  classFor,
  classLevel,
  isDataClass,
  strongestClass,
  type ContainerKind,
  type DataClass,
  type DataClassRow,
} from '../../core/compliance/classification/model';
import { clearDataClassCache, resolveDataClasses } from '../../core/compliance/classification/resolve';
import { declassify, isLowering, MAX_REASON, ownClass, type DeclassifyTarget } from './declassify';
import { requirePermission } from '../../core/auth/access/guards';
import { requireAdminFormToken } from '../../core/http/admin-form-token';
import { userCan } from '../../core/auth/access/permissions';

export const auditRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

auditRoutes.post('/audit/release-drills', requirePermission('audit:read'), requirePermission('menu:manage'),
  bodyLimit({ maxSize: 1024 }), async (c) => {
    const expected = releaseExpectation(await c.req.json().catch(() => null));
    if (!expected) return c.json({ failure: 'invalid-release-expectation' }, 400);
    const receipt = await runReleaseDrill(c.env, expected);
    c.header('Cache-Control', 'no-store');
    if ('failure' in receipt) {
      const mismatch = receipt.failure === 'profile-mismatch' || receipt.failure === 'release-mismatch';
      return c.json(receipt, mismatch ? 409 : 503);
    }
    return c.json(receipt);
  });

const EVENT_CLASSES = ['auth', 'read', 'mutation', 'export', 'admin'];
const OUTCOMES = ['success', 'denied', 'error'];

/** An action filter is slug-like by construction, so anything else is dropped. */
function safeActionFilter(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 64);
}

function oneOf(value: string | undefined, allowed: string[]): string {
  const candidate = (value ?? '').trim();
  return allowed.includes(candidate) ? candidate : '';
}

interface AuditEventRow {
  event_id: string;
  data_class: DataClass | 'none';
  occurred_at: string;
  action: string;
  outcome: string;
  event_class: string;
  actor_user_id: string | null;
  actor_roles: string | null;
  acting_via: string | null;
  actor_name: string | null;
  source_ip: string | null;
  target_type: string | null;
  target_id: string | null;
  target_count: number | null;
  detail: string | null;
}

auditRoutes.get('/audit', requirePermission('audit:read'), async (c) => {
  const eventClass = oneOf(c.req.query('class'), EVENT_CLASSES);
  const outcome = oneOf(c.req.query('outcome'), OUTCOMES);
  const action = safeActionFilter(c.req.query('action'));

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (eventClass) { conditions.push('ae.event_class = ?'); params.push(eventClass); }
  if (outcome) { conditions.push('ae.outcome = ?'); params.push(outcome); }
  // Not LIKE: D1 refuses patterns over 50 bytes, and an action can be longer.
  if (action) { conditions.push('substr(ae.action, 1, ?) = ?'); params.push(action.length, action); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const pageSize = dashboardPageSize(c.req.query('pagesize'));
  const requestedPage = dashboardPageNumber(c.req.query('page'));

  const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM audit_events ae ${where}`)
    .bind(...params)
    .first<{ total: number }>();
  const total = countRow?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(requestedPage, totalPages);

  // The actor's name is resolved at read time rather than stored, so an erased
  // account simply stops resolving and the row keeps its internal id. The cast
  // bridges actor_user_id's TEXT affinity to users.id without giving up the
  // primary-key index on the users side.
  const rows = await c.env.DB.prepare(
    `SELECT ae.event_id, ae.data_class, ae.occurred_at, ae.action, ae.outcome, ae.event_class, ae.actor_user_id, ae.actor_roles,
            ae.acting_via, ae.source_ip, ae.target_type, ae.target_id, ae.target_count, ae.detail,
            u.name AS actor_name
       FROM audit_events ae
       LEFT JOIN users u ON u.id = CAST(ae.actor_user_id AS INTEGER)
       ${where}
      ORDER BY ae.seq DESC
      LIMIT ? OFFSET ?`,
  ).bind(...params, pageSize, (currentPage - 1) * pageSize).all<AuditEventRow>();
  recordTableReads('user.audit-actor-read', 'users', rows.results.filter(row => row.actor_name !== null && row.actor_user_id !== null).map(row => row.actor_user_id!));

  for (const dataClass of ['none', ...DATA_CLASSES] as const) {
    const ids = rows.results.filter(row => row.data_class === dataClass).map(row => row.event_id);
    if (ids.length) recordRead({ action: 'audit.events-read', kind: 'table', key: 'audit_events', targetType: 'audit_event', ids, count: ids.length, minimumClass: dataClass === 'none' ? undefined : dataClass });
  }

  // dashboardPagination reads only the pagination block, and its third argument
  // carries the active filters into every page link (blank values are dropped).
  const pagination = dashboardPagination(
    '/admin/audit',
    { results: [], pagination: { total, totalPages, currentPage, limit: pageSize } },
    { class: eventClass, outcome, action },
  );

  // Reading the trail is itself recorded, with the filters that were applied —
  // "who looked at whose history" is a question an audit asks too.
  logAudit(c, 'audit.read', 'audit', undefined, {
    ...(eventClass ? { class: eventClass } : {}),
    ...(outcome ? { outcome } : {}),
    ...(action ? { action } : {}),
    results: total,
  });

  return renderPage(c, auditPage, {
    events: rows.results,
    total,
    pagination,
    eventClass,
    outcome,
    action,
  });
});

// ── Container classification ──────────────────────────────────────────────────
// Viewing the policy needs audit:read; changing it is a system setting and
// needs menu:manage, because classifying a container is what turns read
// logging — and, for spi and phi, fail-closed serving — on for it.
// Lowering or removing one additionally needs classes:declassify and a reason
// (see declassify.ts).

auditRoutes.get('/audit/classes', requirePermission('audit:read'), async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT d.id, d.container_kind, d.container_key,
      CASE WHEN f.level IS NULL THEN d.class ELSE ${classAtLevelSql('f.level')} END AS class, d.note, d.created_at
     FROM data_classes d LEFT JOIN data_class_floors f ON f.container_kind = d.container_kind AND f.container_key = d.container_key
     UNION ALL SELECT 0, f.container_kind, f.container_key, ${classAtLevelSql('f.level')},
       'Retained classification; removal requires review.', '' FROM data_class_floors f
       WHERE NOT EXISTS (SELECT 1 FROM data_classes d WHERE d.container_kind = f.container_kind AND d.container_key = f.container_key)
     ORDER BY container_kind, container_key`,
  ).all<DataClassRow>();
  const effective = await resolveDataClasses(c.env);
  if (!effective.ok) return auditUnavailable(c);
  for (const row of rows.results) row.class = classFor(effective, row.container_kind as ContainerKind, row.container_key) ?? row.class;
  recordTableReads('audit.classes-read', 'data_classes', rows.results.filter(row => row.id > 0).map(row => row.id));
  const retained = rows.results.filter(row => row.id === 0);
  if (retained.length) recordRead({ action: 'audit.class-floors-read', kind: 'table', key: 'data_classes', targetType: 'data_class_floor',
    ids: retained.map(row => `${row.container_kind}:${row.container_key}`), count: retained.length,
    minimumClass: classFor(effective, 'table', 'data_class_floors') ?? undefined, detail: { source_table: 'data_class_floors' } });

  return renderPage(c, auditClassesPage, {
    classes: rows.results,
    flash: await readNotice(c) || undefined,
    canManage: await userCan(c, 'menu:manage'),
    canDeclassify: await userCan(c, 'classes:declassify'),
  });
});

auditRoutes.post('/audit/classes', requirePermission('menu:manage'), requireAdminFormToken, async (c) => {
  const form = await c.req.formData();
  const kind = String(form.get('container_kind') ?? '');
  const key = String(form.get('container_key') ?? '').trim();
  const dataClass = String(form.get('class') ?? '');
  const note = String(form.get('note') ?? '').trim();

  if (!CONTAINER_KINDS.includes(kind as ContainerKind) || !DATA_CLASSES.includes(dataClass as DataClass) || !key) {
    return c.redirect(`/admin/audit/classes?${await notice(c, 'audit.flash.invalid')}`);
  }
  const effective = await resolveDataClasses(c.env, true);
  if (!effective.ok) return auditUnavailable(c);
  // Lowering the container's own class is a declassification.
  if (isLowering(ownClass(effective, kind as ContainerKind, key), dataClass as DataClass)) {
    if (!await userCan(c, 'classes:declassify')) {
      return c.json({ error: 'Lowering a classification needs the classes:declassify permission' }, 403, { 'Cache-Control': 'no-store' });
    }
    return declassifyResponse(c, kind as ContainerKind, key, dataClass as DataClass, String(form.get('reason') ?? ''), note);
  }
  // A narrower media prefix under a stricter broader one cannot lower it either.
  if (classLevel(classFor(effective, kind as ContainerKind, key)) > classLevel(dataClass as DataClass)) {
    return c.json({ error: 'Classification reduction requires a reviewed declassification process' }, 409, { 'Cache-Control': 'no-store' });
  }

  // The classification and its attributable evidence share one D1 transaction.
  // The note can contain free text and is deliberately excluded from the event.
  // Re-classification updates the same policy without deleting its sensitivity floor.
  try {
    const authorization = await captureAccessAuthorization(c.env, c.get('user'), 'menu:manage');
    if (!authorization.allowed) {
      await recordPolicyDenial(c, 'management_permission_changed');
      return c.text('Forbidden: classification management permission changed', 403);
    }
    const evidence = mutationAuditEvidence(c, {
      action: 'data_class.set', entityType: 'settings', entityId: `${kind}:${key}`, detail: { class: dataClass, classification_policy_version_before: effective.version, classification_policy_version_after: effective.version! + 2 },
    }, dataClass as DataClass);
    await c.env.DB.batch([
      authorization.guard(),
      classificationPolicyGuard(c.env, effective),
      c.env.DB.prepare(
        `INSERT INTO data_classes (container_kind, container_key, class, note) VALUES (?, ?, ?, ?)
         ON CONFLICT(container_kind, container_key) DO UPDATE SET class = excluded.class, note = excluded.note`,
      ).bind(kind, key, dataClass, note || null),
      evidence.write,
      evidence.guard,
      classificationPolicyGuard(c.env, { ...effective, version: effective.version! + 2 }),
      abortIf(c.env, 'NOT EXISTS (SELECT 1 FROM data_classes WHERE container_kind = ? AND container_key = ? AND class = ? AND note IS ?)',
        [kind, key, dataClass, note || null]),
    ]);
  } catch {
    // A failed transaction can have an unknown outcome if the connection was
    // lost after commit. Do not promise a rollback or automatically retry it.
    console.error('classification policy transaction failed');
    // The failed statement is unknown. Report a coarse classification incident
    // without asserting that the audit INSERT or the transaction failed to commit.
    await recordAuditOutage(c.env, 'classification', [], contextActor(c), undefined, { captureIncomplete: true });
    return c.json({ error: 'Classification change unavailable' }, 503, { 'Cache-Control': 'no-store' });
  } finally {
    clearDataClassCache();
  }

  return c.redirect(`/admin/audit/classes?${await notice(c, 'audit.flash.saved')}`);
});

auditRoutes.post('/audit/classes/declassify', requirePermission('classes:declassify'), requireAdminFormToken, async (c) => {
  const form = await c.req.formData();
  const kind = String(form.get('container_kind') ?? '');
  const key = String(form.get('container_key') ?? '').trim();
  const to = String(form.get('class') ?? 'none');
  if (!CONTAINER_KINDS.includes(kind as ContainerKind) || !key || !(to === 'none' || DATA_CLASSES.includes(to as DataClass))) {
    return c.redirect(`/admin/audit/classes?${await notice(c, 'audit.flash.invalid')}`);
  }
  return declassifyResponse(c, kind as ContainerKind, key, to as DeclassifyTarget, String(form.get('reason') ?? ''));
});

async function declassifyResponse(c: AppContext, kind: ContainerKind, key: string, to: DeclassifyTarget, rawReason: string, note?: string) {
  const reason = rawReason.trim();
  if (!reason || reason.length > MAX_REASON) return c.redirect(`/admin/audit/classes?${await notice(c, 'audit.flash.reason_required')}`);
  const outcome = await declassify(c, { kind, key, to, reason, note });
  if (outcome === 'denied') return c.text('Forbidden: declassification permission changed', 403);
  if (outcome === 'unavailable') return c.json({ error: 'Classification change unavailable' }, 503, { 'Cache-Control': 'no-store' });
  const flash = outcome === 'done' ? 'audit.flash.declassified'
    : outcome === 'declared_fields' ? 'audit.flash.declared_fields' : 'audit.flash.invalid';
  return c.redirect(`/admin/audit/classes?${await notice(c, flash)}`);
}

// ── Review ────────────────────────────────────────────────────────────────────
// Detection and archive health in one screen. Recording a trail nobody examines
// satisfies no regime — ISO 27001 A 8.16, SOC 2 CC7.2, NIST AU-6 and HIPAA
// §164.308(a)(1)(ii)(D) all require the log be reviewed — so this is the screen
// that makes reviewing it a minute's work rather than a query-writing exercise.

auditRoutes.get('/audit/review', requirePermission('audit:read'), async (c) => {
  const [signals, health, outages] = await Promise.all([
    reviewSignals(c.env),
    archiveHealth(c.env),
    outagePage(c.env, (c.req.query('outage_cursor') ?? '').slice(0, 2048) || undefined),
  ]);
  for (const signal of signals) {
    recordTableReads('user.audit-actor-read', 'users', signal.rows.flatMap(row => row.user_id == null ? [] : [row.user_id]));
    if (!signal.rows.length) continue;
    const minimumClass = strongestClass(signal.rows.map(row => row.data_class));
    recordRead({ action: 'audit.signal-read', kind: 'table', key: 'audit_events', targetType: 'audit_signal', ids: [signal.id], count: signal.rows.length,
      minimumClass: minimumClass === 'none' ? undefined : minimumClass });
  }

  // Opening the review is itself a read of the trail.
  logAudit(c, 'audit.review', 'audit', undefined, {
    flagged: signals.reduce((sum, signal) => sum + signal.rows.length, 0),
  });

  const lastReview = await lastSignalReview(c.env);
  return renderPage(c, auditReviewPage, { signals, health, outages,
    canReconcile: await userCan(c, 'menu:manage'),
    lastReview, reviewOverdue: reviewOverdue(c.env, lastReview), reviewIntervalDays: reviewIntervalDays(c.env),
    flash: await readNotice(c) || undefined });
});

// Records that a person examined the signals and what they decided (W13). The
// receipt names the counts reviewed, the outcome and, for anything opened, a
// case reference. It is the evidence of review cadence; opening the screen
// (audit.review above) is not.
auditRoutes.post('/audit/review/record', requirePermission('audit:read'), async (c) => {
  const form = await c.req.formData();
  const outcome = String(form.get('outcome') ?? '') as ReviewOutcome;
  const reference = String(form.get('reference') ?? '').trim();
  if (!REVIEW_OUTCOMES.includes(outcome) || (reference && !REFERENCE_PATTERN.test(reference))
      || (outcome === 'incident-opened' && !reference)) {
    return c.redirect(`/admin/audit/review?${await notice(c, 'Choose an outcome; an opened incident needs a case reference')}`);
  }
  const signals = await reviewSignals(c.env);
  try {
    await writeAuditRows(c, [{ action: SIGNAL_REVIEW_ACTION, eventClass: 'admin', dataClass: 'none', retentionClass: 'admin_config',
      outcome: 'success', targetType: SIGNAL_REVIEW_TARGET, targetId: null, targetIds: null, targetCount: 0, containerKey: null,
      queryFingerprint: null, detail: { outcome, reference: reference || null,
        flagged: Object.fromEntries(signals.map(signal => [signal.id, signal.rows.length])) },
    }], contextActor(c), true);
  } catch { return auditUnavailable(c); }
  return c.redirect(`/admin/audit/review?${await notice(c, 'Review recorded')}`);
});

auditRoutes.get('/audit/outages/:id', requirePermission('audit:read'), async (c) => {
  if (!outageEnabled(c.env)) return c.notFound();
  try {
    const incident = await readOutage(c.env, c.req.param('id'));
    if (!incident) return c.notFound();
    const dataClass = strongestClass(incident.records.map(row => isDataClass(row.dataClass) ? row.dataClass : null));
    await writeAuditRows(c, [{ action: 'audit.outage.read', eventClass: 'admin', dataClass,
      retentionClass: dataClass === 'none' ? 'admin_config' : `${dataClass}_access`, outcome: 'success', targetType: 'audit_outage', targetId: incident.id,
      targetIds: null, targetCount: 1, containerKey: null, queryFingerprint: null, detail: null,
    }], contextActor(c), true);
    return c.json(incident, 200, { 'Cache-Control': 'no-store' });
  } catch { return auditUnavailable(c); }
});

auditRoutes.post('/audit/outages/:id/reconcile', requirePermission('audit:read'), requirePermission('menu:manage'), async (c) => {
  const form = await c.req.formData();
  try {
    await reconcileOutage(c.env, c.req.param('id'), contextActor(c), {
      disposition: String(form.get('disposition') ?? '') as OutageReview['disposition'],
      evidenceRef: String(form.get('evidence_ref') ?? '').trim(),
      evidenceSha256: String(form.get('evidence_sha256') ?? '').trim(),
    });
    return c.redirect('/admin/audit/review');
  } catch {
    return c.json({ error: 'Review not saved; verify evidence and retry after repair' }, 409, { 'Cache-Control': 'no-store' });
  }
});

// ── Workforce security reports (G7, A.6.8) ───────────────────────────────────
// The form lives under /admin/profile so everyone signed in, viewers included,
// can reach it. Triage is a JSON API for audit readers.
const reportHeaders = { 'Cache-Control': 'no-store' } as const;

auditRoutes.get('/profile/security-report', async (c) => {
  const received = c.req.query('received') ?? '';
  return renderPage(c, securityReportPage, {
    categories: REPORT_CATEGORIES,
    maxLength: MAX_DESCRIPTION,
    received: /^SR-[0-9A-F]{8}$/.test(received) ? received : undefined,
    error: c.req.query('error') ? 'view_strings.sections_security_report.invalid' : undefined,
  });
});

auditRoutes.post('/profile/security-report', async (c) => {
  const form = await c.req.formData();
  const category = String(form.get('category') ?? '') as ReportCategory;
  const description = String(form.get('description') ?? '').trim();
  if (!REPORT_CATEGORIES.includes(category) || !description || description.length > MAX_DESCRIPTION) {
    return c.redirect('/admin/profile/security-report?error=invalid');
  }
  try {
    const reference = await submitReport(c, category, description);
    return c.redirect(`/admin/profile/security-report?received=${reference}`);
  } catch {
    return auditUnavailable(c);
  }
});

auditRoutes.get('/audit/reports', requirePermission('audit:read'), async (c) => {
  try {
    const reports = await openReports(c.env);
    recordTableReads('security.reports-read', 'security_reports', reports.map(({ id }) => id));
    const refused = await flushReadAudit(c);
    if (refused) return refused;
    return c.json({ reports }, 200, reportHeaders);
  } catch {
    return auditUnavailable(c);
  }
});

auditRoutes.post('/audit/reports/:reference/acknowledge', requirePermission('audit:read'), async (c) => {
  const input = await c.req.json<{ severity?: unknown; assignee?: unknown }>().catch(() => null);
  const severity = typeof input?.severity === 'string' ? input.severity : '';
  const assignee = input?.assignee === undefined || input.assignee === null ? null : Number(input.assignee);
  if (!(REPORT_SEVERITIES as readonly string[]).includes(severity) || (assignee !== null && !Number.isSafeInteger(assignee))) {
    return c.json({ error: 'invalid_triage' }, 400, reportHeaders);
  }
  const report = await reportByReference(c.env, c.req.param('reference'));
  if (!report) return c.json({ error: 'report_not_found' }, 404, reportHeaders);
  try {
    if (!await acknowledgeReport(c, report, severity, assignee)) return c.json({ error: 'report_not_received', state: report.state }, 409, reportHeaders);
  } catch { return auditUnavailable(c); }
  return c.json({ reference: report.reference, state: 'acknowledged' }, 200, reportHeaders);
});

auditRoutes.post('/audit/reports/:reference/close', requirePermission('audit:read'), async (c) => {
  const input = await c.req.json<{ outcome?: unknown; caseReference?: unknown }>().catch(() => null);
  const outcome = typeof input?.outcome === 'string' ? input.outcome : '';
  const caseReference = typeof input?.caseReference === 'string' && input.caseReference.trim() ? input.caseReference.trim() : null;
  if (!validOutcome(outcome) || (caseReference !== null && !validCaseReference(caseReference))
      || (outcome === 'incident-opened' && !caseReference)) {
    return c.json({ error: 'invalid_outcome' }, 400, reportHeaders);
  }
  const report = await reportByReference(c.env, c.req.param('reference'));
  if (!report) return c.json({ error: 'report_not_found' }, 404, reportHeaders);
  try {
    if (!await closeReport(c, report, outcome, caseReference)) return c.json({ error: 'report_not_acknowledged', state: report.state }, 409, reportHeaders);
  } catch { return auditUnavailable(c); }
  return c.json({ reference: report.reference, state: 'closed' }, 200, reportHeaders);
});
