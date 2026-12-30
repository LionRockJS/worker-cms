import type { DataClass, Env, Page, PageVersion } from '../types';
import type { AuditActor } from '../core/compliance/audit/types';
import type { UiTranslator } from '../core/i18n';
import type { AppContext } from '../core/http/context';
import type { LivePageSnapshot, PagePublicationStatus } from '../contracts/publish';

/** A trusted caller can bind its current credential proof to the core writer. */
export interface SubmissionIngestAuthority {
  check(): D1PreparedStatement[];
  dataClass: DataClass | 'none';
  detail: Record<string, unknown>;
}

export interface EditorPublicationState {
  isPublished: boolean;
  publicationStatus: PagePublicationStatus;
  liveVersionId?: number;
  isLiveSynced: boolean;
}

export interface DraftPublicationRow extends Page {
  isPublished: boolean;
  publicationStatus?: PagePublicationStatus;
  liveWeight?: number;
  hasLiveWeightDrift?: boolean;
  hasLiveLectDrift?: boolean;
}

export type PublishRefusal = 'invalid_publication_window' | 'submission' | 'regulated' | 'classification_unavailable' | 'writes_unavailable' | 'rules_unavailable' | 'no_target';

export interface PublishOutcome {
  /** Targets that were attempted, in order. */
  targets: string[];
  /** Target ids whose publish/unpublish threw. */
  failures: string[];
  /** Two tags with one slug: why the target that keeps a tag catalogue is in
   *  `failures`. Names both tags, for the user. */
  conflict?: string;
  /** Containment proceeded with incomplete audit evidence for these targets. */
  auditFailures?: string[];
  /**
   * Set when the page never reached an adapter. Either it is a submission
   * mirror — publishing one would upsert the original live row it shares a uuid
   * with, and unpublishing/trashing one would DELETE that live row — or it holds
   * regulated data, which is never published, or deployment write containment
   * prevents any publication, or the plugin that decides what this page type
   * publishes is away and the CMS has no record of its rules, or no target
   * may receive its page type.
   */
  refused?: boolean;
  /** Which refusal it was, for the message the admin sees. */
  refusedReason?: PublishRefusal;
}

/** Whether any target confirmed the page, so it may be announced as published. */
export const reachedTarget = (outcome: PublishOutcome) => !outcome.refused && outcome.targets.length > outcome.failures.length;

export interface BulkPublishOutcome {
  targets: string[];
  failures: string[];
  /** See PublishOutcome. */
  conflict?: string;
  /** Pages handed to a target, in input order. A page no target may receive is
   *  in neither this list nor `refused`. */
  published: Page[];
  /** The subset of `published` that at least one target confirmed. Only these
   *  may be announced as published. */
  confirmed: Page[];
  /** Page id → the targets that take the page and did not confirm it. */
  failedTargets: Map<number, string[]>;
  /** Pages skipped before an adapter: all input under deployment containment;
   * otherwise submission mirrors, regulated pages, then unknown rules. */
  refused: Page[];
  /** The regulated subset of `refused`. A policy refusal, not a structural one,
   *  so a caller that reports per-page outcomes can say which it was. */
  refusedRegulated: Page[];
  /** The subset of `refused` whose publishing rules are not known yet. Unlike
   *  the others it can be published once its plugin has answered. */
  refusedRules?: Page[];
  invalidWindows?: Page[];
  /** Whole-deployment containment; separate from record-level PHI refusals. */
  refusedReason?: 'writes_unavailable';
}

export interface BulkUnpublishOutcome {
  targets: string[];
  failures: string[];
  auditFailures?: string[];
  refusedCount: number;
}

export type DashboardPageRow = Page & { isDraftMissing?: boolean; tagNames?: string[] };

export interface DashboardStatusFilterLink {
  label: string;
  translationKey?: string;
  href: string;
  isActive: boolean;
}

export interface DashboardPublicationQuery {
  pageType?: string;
  requestedPage: number;
  pageSize: number;
  statusFilter: PagePublicationStatus;
  now: Date;
}

export interface PublicationService {
  pendingWithdrawals(env: Env, uuids: string[]): Promise<Set<string>>;
  reserveWithdrawals(env: Env, uuids: string[]): Promise<D1PreparedStatement[]>;
  dispatchReservedWithdrawals(env: Env, pages: Array<{ uuid: string; submission_origin?: number | boolean }>, actor?: AuditActor): Promise<BulkUnpublishOutcome>;
  publishPageToTargets(env: Env, pageId: number, actor?: AuditActor): Promise<PublishOutcome | null>;
  publishPagesToTargets(env: Env, pages: Page[], actor?: AuditActor, beforeDispatch?: (uuids: string[]) => Promise<void>): Promise<BulkPublishOutcome>;
  unpublishPageFromTargets(env: Env, uuid: string, isSubmission?: boolean, actor?: AuditActor): Promise<PublishOutcome>;
  unpublishPagesFromTargets(env: Env, pages: Array<{ uuid: string; submission_origin?: number | boolean }>, actor?: AuditActor, beforeDispatch?: (uuids: string[]) => Promise<void>): Promise<BulkUnpublishOutcome>;
  publishTagToTargets(env: Env, tagId: number, actor?: AuditActor): Promise<PublishOutcome>;
  publishTagsToTargets(env: Env, tagIds?: number[], actor?: AuditActor): Promise<PublishOutcome & { count: number; refusedCount?: number }>;
  removeTagFromTargets(env: Env, tagId: number | null, actor?: AuditActor, scope?: undefined, uuid?: string): Promise<PublishOutcome>;
  isD1Live(env: Env, uuid: string): Promise<boolean>;
  annotateDraftPages(env: Env, pages: Page[], now?: Date): Promise<DraftPublicationRow[]>;
  editorPublicationState(env: Env, page: Page, versions: PromiseLike<{ results: PageVersion[] }>): Promise<EditorPublicationState>;
  filterDraftIdsByStatus(env: Env, pages: Page[], pageTypes: string[], status: PagePublicationStatus, actor?: AuditActor): Promise<number[]>;
  liveMapForDraftPages(env: Env, pages: Page[], actor?: AuditActor): Promise<Map<string, LivePageSnapshot>>;
  filteredDashboardPages(c: AppContext, options: DashboardPublicationQuery): Promise<{
    results: Array<DashboardPageRow & DraftPublicationRow>;
    pagination: { total: number; currentPage: number; totalPages: number; limit: number };
  }>;
  dashboardStatusFilterLinks(routeBase: string, status: PagePublicationStatus | ''): DashboardStatusFilterLink[];
  renderLiveVersionBadge(t: UiTranslator): string;
  dashboardPublishedTags(c: AppContext, pageIds: number[]): Promise<Array<{ pageId: number; name: string }>>;
  submissionMirrorIds(env: Env, pageIds: number[]): Promise<Set<number>>;
  /** Page types that sites write and this CMS only imports. */
  submissionTypes(env: Env): Promise<Set<string>>;
  ingestSubmissions(env: Env, actor?: AuditActor, authority?: SubmissionIngestAuthority): Promise<{ scanned: number; created: number; more: boolean }>;
  eraseSubmissionSources(env: Env): Promise<number>;
  publishedCopies(env: Env, uuids: string[], includeRecipients?: boolean): Promise<string[]>;
  publishFlash(outcome: PublishOutcome): string;
}
