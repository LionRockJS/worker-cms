import { adminLayout } from '../../core/render/admin-layout';
import type { BaseTemplateProps } from '../../core/render/layout-types';
import { renderView } from '../../core/render/client-view';
import { DATA_CLASSES, publishable, type DataClass } from '../../core/compliance/classification/model';
import type { ArchiveHealth, ReviewSignal } from './signals';
import type { outagePage } from './outages';
import type { SignalReview } from './signal-review';

interface AuditPagination {
  total: number;
  totalPages: number;
  currentPage: number;
  pageSize: number;
  previousHref: string;
  nextHref: string;
}

interface AuditEventRow {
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

/** What the Actor column shows. A row with no user is not a gap in the record:
 *  a contributor can act on its own behalf, and a refused sign-in never got far
 *  enough to name an account. */
function actorLabel(row: AuditEventRow): string {
  if (row.acting_via) return `plugin:${row.acting_via}`;
  if (row.actor_name) return row.actor_name;
  if (row.actor_user_id) return `#${row.actor_user_id}`;
  return '—';
}

function targetLabel(row: AuditEventRow): string {
  if (!row.target_type) return '—';
  if (row.target_id) return `${row.target_type} #${row.target_id}`;
  if (row.target_count !== null) return `${row.target_type} ×${row.target_count}`;
  return row.target_type;
}

export async function auditPage(views: Fetcher, opts: BaseTemplateProps & {
  events: AuditEventRow[];
  total: number;
  pagination?: AuditPagination;
  eventClass?: string;
  outcome?: string;
  action?: string;
}): Promise<string> {
  const { events, total, pagination, eventClass = '', outcome = '', action = '' } = opts;
  const showPagination = (pagination?.totalPages ?? 1) > 1;
  const rangeFrom = total === 0 || !pagination ? 0 : (pagination.currentPage - 1) * pagination.pageSize + 1;
  const rangeTo = rangeFrom === 0 ? 0 : rangeFrom + events.length - 1;
  const body = await renderView(views, '/templates/audit.json', {
    eventCountLabel: `${total} event${total === 1 ? '' : 's'}`,
    hasEvents: events.length > 0,
    filterAction: '/admin/audit',
    eventClass,
    outcome,
    action,
    classOptions: ['auth', 'read', 'mutation', 'export', 'admin'].map((value) => ({
      value,
      selected: value === eventClass,
    })),
    outcomeOptions: ['success', 'denied', 'error'].map((value) => ({
      value,
      selected: value === outcome,
    })),
    events: events.map((row) => ({
      // Raw timestamp: the view formats it with l10n_date in the admin's
      // locale and the CMS's configured timezone.
      occurredAt: row.occurred_at,
      action: row.action,
      eventClass: row.event_class,
      outcome: row.outcome,
      isDenied: row.outcome !== 'success',
      actorLabel: actorLabel(row),
      actorRoles: row.actor_roles ?? '',
      hasActorRoles: !!row.actor_roles,
      targetLabel: targetLabel(row),
      sourceIp: row.source_ip ?? '—',
      detail: row.detail ?? '',
      hasDetail: !!row.detail,
    })),
    showPagination,
    ...(showPagination && pagination ? {
      total,
      rangeFrom,
      rangeTo,
      currentPage: pagination.currentPage,
      totalPages: pagination.totalPages,
      hasPreviousPage: !!pagination.previousHref,
      previousHref: pagination.previousHref,
      hasNextPage: !!pagination.nextHref,
      nextHref: pagination.nextHref,
    } : {}),
  });

  return adminLayout(views, opts, { title: 'Audit Log', body });
}

interface DataClassRow {
  id: number;
  container_kind: string;
  container_key: string;
  class: string;
  note: string | null;
  created_at: string;
}

export async function auditClassesPage(views: Fetcher, opts: BaseTemplateProps & {
  classes: DataClassRow[];
  flash?: string;
  canManage?: boolean;
  canDeclassify?: boolean;
}): Promise<string> {
  const { classes, flash, canManage = false, canDeclassify = false } = opts;
  const body = await renderView(views, '/templates/audit-classes.json', {
    flash,
    hasFlash: !!flash,
    canManage,
    canDeclassify,
    hasActions: canManage || canDeclassify,
    declassifyAction: '/admin/audit/classes/declassify',
    hasClasses: classes.length > 0,
    countLabel: `${classes.length} classified container${classes.length === 1 ? '' : 's'}`,
    addAction: '/admin/audit/classes',
    auditHref: '/admin/audit',
    kindOptions: ['page_type', 'taxonomy', 'media_prefix', 'plugin', 'table'].map((value) => ({ value })),
    classOptions: DATA_CLASSES.map((value) => ({ value })),
    classes: classes.map((row) => ({
      kind: row.container_kind,
      key: row.container_key,
      class: row.class,
      isRestricted: !publishable(row.class as DataClass),
      note: row.note ?? '',
      hasNote: !!row.note,
      createdAt: row.created_at,
    })),
  });

  return adminLayout(views, opts, { title: 'Data Classification', body });
}

export async function auditReviewPage(views: Fetcher, opts: BaseTemplateProps & {
  signals: ReviewSignal[];
  health: ArchiveHealth;
  outages?: Awaited<ReturnType<typeof outagePage>>;
  canReconcile?: boolean;
  lastReview?: SignalReview | null;
  reviewOverdue?: boolean;
  reviewIntervalDays?: number;
  flash?: string;
}): Promise<string> {
  const { signals, health } = opts;
  const flagged = signals.reduce((sum, signal) => sum + signal.rows.length, 0);
  const failures = (health.verification ?? []).filter((seal) => !seal.contentOk || !seal.chainOk);

  const body = await renderView(views, '/templates/audit-review.json', {
    auditHref: '/admin/audit',
    classesHref: '/admin/audit/classes',
    flagged,
    hasFlagged: flagged > 0,
    outageEnabled: !!opts.outages?.enabled,
    outageAvailable: !!opts.outages?.available,
    outageCheckedAt: opts.outages?.health?.checkedAt ?? null,
    outageHealthy: !!opts.outages?.health && opts.outages.health.primaryWritable
      && opts.outages.health.classificationAvailable && opts.outages.health.journalWritable
      && opts.outages.health.archiveHealthy && opts.outages.health.admissionReady && opts.outages.health.alertDeliveryHealthy
      && opts.outages.health.monitorConfigured && opts.outages.health.monitorReachable
      && Date.now() - Date.parse(opts.outages.health.checkedAt) >= -60_000
      && Date.now() - Date.parse(opts.outages.health.checkedAt) <= 15 * 60_000,
    outageNextHref: opts.outages?.nextCursor ? `/admin/audit/review?outage_cursor=${encodeURIComponent(opts.outages.nextCursor)}` : null,
    outageItems: (opts.outages?.items ?? []).map(item => ({ ...item,
      detailHref: `/admin/audit/outages/${item.id}`, reconcileAction: `/admin/audit/outages/${item.id}/reconcile`,
      canReconcile: !!opts.canReconcile && !item.review,
    })),
    summaryLabel: flagged === 0
      ? 'Nothing flagged'
      : `${flagged} finding${flagged === 1 ? '' : 's'} to review`,

    // Archive
    bucketBound: health.bucketBound,
    seals: health.seals,
    hasSeals: health.seals > 0,
    coverage: health.fromSeq === null ? '—' : `${health.fromSeq}–${health.toSeq}`,
    backlog: health.backlog,
    oldestUnarchived: health.oldestUnarchived,
    hasBacklog: health.backlog > 0,
    verification: (health.verification ?? []).map((seal) => ({
      r2Key: seal.r2Key,
      range: `${seal.firstSeq}–${seal.lastSeq}`,
      ok: seal.contentOk && seal.chainOk,
      contentOk: seal.contentOk,
      chainOk: seal.chainOk,
      missing: !!seal.missing,
    })),
    hasVerification: (health.verification ?? []).length > 0,
    verifiedCount: (health.verification ?? []).length,
    failureCount: failures.length,
    hasFailures: failures.length > 0,
    verifiedSeq: health.verifiedSeq,
    anchorConfigured: health.anchorConfigured,
    anchoredSeq: health.anchoredSeq,
    pendingSince: health.pendingSince,
    archiveFault: health.fault ? health.fault.split(':')[0] : null,
    archiveFaultKey: health.fault ? health.fault.split(':').slice(1).join(':') : null,
    archiveFaultAt: health.faultAt,

    // Signal review (W13)
    lastReview: opts.lastReview ?? null,
    hasLastReview: !!opts.lastReview,
    reviewOverdue: opts.reviewOverdue ?? true,
    reviewIntervalDays: opts.reviewIntervalDays ?? 7,
    recordReviewAction: '/admin/audit/review/record',
    flash: opts.flash,
    hasFlash: !!opts.flash,

    // Signals
    signals: signals.map((signal) => ({
      id: signal.id,
      titleKey: `audit.signal.${signal.id}`,
      helpKey: `audit.signal.${signal.id}_help`,
      threshold: signal.threshold,
      windowHours: signal.windowHours,
      rows: signal.rows,
      hasRows: signal.rows.length > 0,
    })),
  });

  return adminLayout(views, opts, { title: 'Audit Review', body });
}

/** G7 (A.6.8): the report form, and the receipt shown once a report is recorded. */
export async function securityReportPage(views: Fetcher, opts: BaseTemplateProps & {
  categories: readonly string[];
  maxLength: number;
  received?: string;
  error?: string;
}): Promise<string> {
  const body = await renderView(views, '/templates/security-report.json', {
    action: '/admin/profile/security-report',
    maxLength: opts.maxLength,
    categories: opts.categories.map((value) => ({ value, labelKey: `view_strings.sections_security_report.category_${value.replace(/-/g, '_')}` })),
    received: opts.received ?? '',
    hasReceived: !!opts.received,
    error: opts.error ?? '',
    hasError: !!opts.error,
  });
  return adminLayout(views, opts, { title: 'Report a security concern', body });
}
