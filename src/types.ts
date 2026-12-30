// ============================================================
// Shared TypeScript types
// ============================================================

declare global {
  /** Query surface shared by a raw D1 binding and a D1 Sessions API client. */
  type D1DatabaseClient = Pick<D1DatabaseSession, 'prepare' | 'batch'>;
}

export const USER_ROLES = ['admin', 'editor', 'moderator', 'viewer'] as const;

export type UserRole = typeof USER_ROLES[number];

// ── Capability-based authorization ────────────────────────────────────────────
// Roles are mapped to a least-privilege set of capabilities; routes require a
// specific capability rather than just "is an editor". See utils/roles.ts.
export const PERMISSIONS = [
  'content:read',     // view draft page metadata and editor-side read APIs
  'content:write',    // create / edit pages, weight, page-tag associations
  'content:publish',  // publish / unpublish
  'content:delete',   // move a page to trash (soft delete)
  'content:import',   // CSV / JSON bulk import
  'content:raw',      // view the stored lect JSON (sealed values as ciphertext) and save it verbatim
  'trash:restore',    // restore a page from trash
  'trash:purge',      // permanently delete from trash (destructive)
  'tag:write',        // create / edit / delete tags (terms)
  'taxonomy:write',   // create / edit / delete taxonomies
  'media:upload',     // upload media to R2
  'media:regulated',  // fetch media the public routes withhold as regulated
  'plugin:access',    // reach the plugin admin proxy (with the plugin's own permission)
  'plugin:manage',    // register / enable / disable / configure plugins
  'menu:manage',      // configure admin system/menu settings
  'pagetype:write',   // create / edit / delete database-defined page types
  'blocktype:write',  // create / edit / delete database-defined block types
  'users:manage',     // view users and assign their roles
  'roles:manage',     // create / edit / delete roles and their permissions
  'credits:spend-shared',
  'credits:share',    // transfer a shared wallet balance to a user
  'audit:read',       // read the audit log (the reading is itself audited)
  'pii:reveal',       // see personal data in clear rather than masked
  'pii:erase',        // destroy the keys of a person's encrypted fields (irreversible)
  'records:hold',     // place and release holds that block permanent deletion
  'classes:declassify', // lower or remove a data classification, with a recorded reason
] as const;

export type Permission = typeof PERMISSIONS[number];

/** Human-readable descriptions for the Roles admin permission picker. */
export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  'content:read': 'View draft content metadata',
  'content:write': 'Create and edit pages',
  'content:publish': 'Publish and unpublish pages',
  'content:delete': 'Move pages to trash',
  'content:import': 'Bulk import (CSV / JSON)',
  'content:raw': 'View and save a page\'s stored lect JSON directly (also needs pii:reveal)',
  'trash:restore': 'Restore pages from trash',
  'trash:purge': 'Permanently delete from trash',
  'tag:write': 'Create and edit tags',
  'taxonomy:write': 'Manage taxonomies',
  'media:upload': 'Upload media',
  'media:regulated': 'Download regulated media (withheld from public URLs)',
  'plugin:access': 'Reach plugin admin pages (with that plugin\'s own permission)',
  'plugin:manage': 'Register and configure plugins',
  'menu:manage': 'Manage system settings',
  'pagetype:write': 'Manage page types',
  'blocktype:write': 'Manage block types',
  'users:manage': 'Manage users and their roles',
  'roles:manage': 'Manage roles and permissions',
  'credits:spend-shared': 'Pay charges from the shared wallet',
  'credits:share': 'Transfer a shared wallet balance to a user',
  'audit:read': 'Read the audit log',
  'pii:reveal': 'See personal data in clear (names, email, phone) rather than masked',
  'pii:erase': "Erase a person's encrypted fields by destroying their pages' keys (irreversible)",
  'records:hold': 'Place and release holds that block permanent deletion',
  'classes:declassify': 'Lower or remove a data classification, with a recorded reason (pages under it lose its protection)',
};

export interface User {
  id: number;
  oauth_id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  role: string;
  /** The login account this user signs in through (docs/sub-account-plan.md). */
  login_account_id?: number | null;
}

/** The user columns a session is issued for and guarded against
 *  (auth/sessions and compliance/audit/session-evidence). */
export interface AuthDbUser {
  id: number;
  email: string;
  name: string;
  role: string;
}

// Access token – short-lived (15 min)
// Refresh token – long-lived (7 days), also stored in DB for revocation
export interface JWTPayload {
  sub: string;         // user id
  email: string;
  name: string;
  role: string;
  type: 'access' | 'refresh' | 'oauth_state'; // 'oauth_state' = short-lived PKCE state cookie, never an auth token
  sid?: string;        // stable, revocable sessions.id (access tokens)
  jti?: string;        // unique token id (refresh tokens only)
  iss?: string;        // always set by signJWT; verified on every token
  aud?: string;        // always set by signJWT; verified on every token
  exp: number;
  iat: number;
}

export interface Page {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  name: string;
  slug: string;
  weight: number;
  start: string | null;
  end: string | null;
  /** IANA timezone name (e.g. 'Asia/Hong_Kong') for the start/end window. */
  timezone: string | null;
  page_type: string | null;
  /**
   * The working copy, and the source of truth for a draft. `page_versions`
   * holds append-only snapshots; its newest row mirrors this value.
   */
  lect: string | null;
  page_id: number | null;
  /** The parent's uuid, which other databases know it by. Kept in step by the
   *  triggers in migrations/0025_parent_uuid.sql. */
  parent_uuid: string | null;
  /** Original draft parent id retained while a child page sits in trash. */
  source_page_id?: number | null;
  creator: number | null;
  editors: string | null;
  /** W4b R5: external operation that last wrote this row from outside its database. */
  last_operation_id?: string | null;
}

export interface PageVersion {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  page_id: number;
  lect: string | null;
  action: string | null;
}

export interface PageTag {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  page_id: number | null;
  tag_id: number;
  weight: number;
}

export interface Tag {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  name: string;
  slug: string;
  weight: number;
  taxonomy_slug: string | null;
  parent_tag: number | null;
  /** See Page.parent_uuid. */
  parent_uuid: string | null;
  lect: string | null;
  /** W4b R5: see Page.last_operation_id. */
  last_operation_id?: string | null;
}

export interface Taxonomy {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  name: string;
  slug: string;
}

/** A runtime-editable page type stored in the `page_types` table. */
export interface PageType {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  /** The page-type key (e.g. 'event'); becomes the blueprint map key. */
  slug: string;
  name: string;
  /** JSON array of BlueprintEntry. */
  blueprint: string;
  /** Optional JSON arrays of names (block-type slugs / taxonomy slugs). */
  block_lists: string | null;
  taxonomy_lists: string | null;
  weight: number;
}

/** A runtime-editable block definition stored in the `block_types` table. */
export interface BlockType {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  /** The block-type key (e.g. 'logos'); becomes the blocks map key. */
  slug: string;
  name: string;
  /** JSON array of BlueprintEntry for this block's fields. */
  blueprint: string;
  weight: number;
}

// ── Audit shapes carried in the per-request context ──────────────────────────
// Defined here so core/http/request-context can hold them without importing
// core/compliance. compliance/classification/model and compliance/audit/types
// re-export them; import from there in compliance code.

export type ContainerKind = 'page_type' | 'taxonomy' | 'media_prefix' | 'plugin' | 'table';
/** Strictest last. What each one changes is in compliance/classification/model.ts. */
export type DataClass = 'pii' | 'confidential' | 'spi' | 'phi';

/** Exact matches keyed `kind:key`, plus retained media prefixes. */
export interface DataClassMap {
  exact: Map<string, DataClass>;
  prefixes: Array<{ key: string; class: DataClass }>;
  size: number;
  /**
   * False when the lookup could not be answered or contains invalid policy.
   * Consumers must withhold sensitive reads/publication rather than treating
   * unknown policy as unclassified.
   */
  ok: boolean;
  /** Persistent generation read in the same statement as the classification. */
  version?: number;
}

/** Who the action is attributed to. A contributor acting on its own behalf, or
 *  a sign-in that never identified anyone, has no user — hence the nulls. */
export interface AuditActor {
  userId: string | null;
  roles: string | null;
  sessionSid: string | null;
  via: string | null;
}

/** Request details every event carries. All null off a request — a queued job
 *  replays an action with no inbound headers of its own. */
export interface AuditRequest {
  requestId: string | null;
  sourceIp: string | null;
  userAgent: string | null;
}

/** One announced read, before classification has been applied. */
export interface PendingRead {
  /** 'page.read' | 'page.list' | 'page.search' | 'media.read' | ... */
  action: string;
  kind: ContainerKind;
  /** The container: a page type slug, an R2 key, a contributor id. */
  key: string;
  /** 'page' | 'media' | 'query' | ... */
  targetType: string;
  ids: string[];
  /** Rows returned, which may exceed ids.length once capped. */
  count: number;
  /** Hash of the criteria for a search; never the terms themselves. */
  queryFingerprint?: string;
  /** Set by a caller that knows better than the request context — a
   *  contributor API read acting for a user. */
  actor?: AuditActor;
  /** Host-owned metadata only; never bodies, query terms or credentials. */
  detail?: Record<string, unknown>;
  eventClass?: 'read' | 'export';
  /** Trusted source sensitivity (e.g. an audit row); policy can raise it, never lower it. */
  minimumClass?: DataClass;
  /** Trusted UUID provenance for deferred metadata whose draft ID may be gone. */
  uuidById?: Record<string, string>;
}

/**
 * The queue message body a durable background job is announced with. Core
 * declares the wire shape because the Worker's `queue()` handler and the
 * ADMIN_JOBS_QUEUE binding type are part of the entrypoint, which cannot be
 * contributed by a feature — only the handling of the message can.
 */
export interface CmsAdminJobMessage {
  kind: 'cms_admin_job';
  jobId: string;
}

// ============================================================
// Cloudflare Worker environment bindings
// ============================================================
export interface Env {
  /** Opt-in strict deployment readiness. Only true/false are accepted. */
  REGULATED_MODE?: string;
  /** G4 (A.5.3): 'true' requires a second administrator to approve plugin trust grants (always on with REGULATED_MODE). */
  INDEPENDENT_APPROVAL_REQUIRED?: string;
  /** JSON array of {kind,key,class: public|pii|confidential|spi|phi}; must match live classification. */
  REGULATED_INVENTORY?: string;
  DB: D1DatabaseClient;
  PUBLISHED_DB?: D1DatabaseClient;
  VIEWS: Fetcher;
  /** Cloudflare Worker version metadata; changes on every deploy. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  /** Optional manual fallback for local/dev environments without version metadata. */
  VIEW_REVISION?: string;
  SECURITY_TXT_CONTACT?: string;
  SECURITY_TXT_EXPIRES?: string;
  MEDIA_BUCKET?: R2Bucket;
  MEDIA_SCANNER?: Fetcher;
  MAX_UPLOAD_MB?: string | number;
  /** Settings import changes applied per request (default 25). */
  MAX_IMPORT_CHANGES?: string | number;
  MEDIA_SCAN_REQUIRED?: string;
  /** Private cache for plugin Liquid/JSON views; enabled per plugin. */
  PLUGIN_VIEWS_BUCKET?: R2Bucket;
  /** Self-hosted, read-only plugin source directory (injected by server scripts). */
  PLUGIN_LOCAL_VIEWS?: Fetcher;
  /** Self-hosted Nginx acceleration opt-in; injected from the server .env. */
  PLUGIN_VIEWS_NGINX?: string;
  /** Where the audit sweep writes sealed archive segments. Without it the
   *  sweep does nothing at all — it never prunes what it could not archive. */
  AUDIT_BUCKET?: R2Bucket;
  /** Opt-in private outage journal and monitoring, independent of the primary table. */
  AUDIT_OUTAGE_MONITORING?: string;
  /** Private diagnostic journal, separate from the archive bucket and primary D1. */
  AUDIT_OUTAGE_BUCKET?: R2Bucket;
  /** Deployment-owned receiver for PHI-free alerts/heartbeats, not a user-configured URL. */
  AUDIT_MONITOR?: Fetcher;
  /** Opaque deployment-owned monitor identity; never a patient/user identifier. */
  AUDIT_MONITOR_SOURCE?: string;
  /** Archive lag alert threshold (seconds); defaults to 3600, not a standards mandate. */
  AUDIT_ARCHIVE_MAX_LAG_SECONDS?: string;
  /** Days between recorded signal reviews before one is overdue (W13); defaults to 7. */
  AUDIT_REVIEW_INTERVAL_DAYS?: string;
  /** Cloudflare Images binding used for media thumbnails; falls back to the original when unbound. */
  IMAGES?: ImagesBinding;
  /** Self-hosting thumbnail service used when IMAGES is unbound (docker/resize.mjs,
   *  bound by scripts/build-workerd.mjs): POST /thumbnail?width=&height= with the image
   *  body, answered with image/webp. */
  IMAGE_RESIZER?: Fetcher;
  /** Comma-separated built-in publish targets ("d1", "r2"). Defaults to "d1".
   *  Plugin publish targets are discovered from manifests, not listed here. */
  PUBLISH_TARGETS?: string;
  /** Bucket for the "r2" publish target (static JSON snapshots). */
  PUBLISH_BUCKET?: R2Bucket;
  PUBLISH_APPROVALS_REQUIRED?: string;
  PAGE_SYNC: DurableObjectNamespace;
  /** Sharded single-use admin form-token coordinators. */
  CMS_REPLAY?: DurableObjectNamespace;
  FORM_ONCE: DurableObjectNamespace;
  /** Comma-separated list of plugin service-binding names, e.g. "PLUGIN_EVENTS,PLUGIN_SEO". */
  PLUGINS?: string;
  /** Fallback key for signing outbound requests to legacy plugin registrations. */
  PLUGIN_SECRET?: string;
  /** Decoy x-plugin-secret no real plugin holds. Presenting it to /__cms is
   *  recorded as a canary_credential denial and bans the caller's IP from /auth. */
  CANARY_PLUGIN_SECRET?: string;
  /** Protected actions require proof unless explicitly set to "false" for legacy registrations. Only a host-signed
   *  x-acting-user-token names the acting user (and payer). See plugins/acting-user.ts. */
  PLUGIN_ACTING_USER_STRICT?: string;
  /** "true" once copies delivered before recipients were recorded are accounted for. */
  PUBLISH_WITHDRAWALS_RECONCILED?: string;
  /** Operator-provisioned service job policy. Contains token digests, never credentials. */
  PLUGIN_SERVICE_GRANTS?: string;
  /** Comma-separated permissions a family member's roles may grant (profiles feature). */
  PROFILE_MEMBER_PERMISSIONS?: string;
  /** "true" pauses all database writes for maintenance: requests other than
   *  static assets get 503, scheduled work is skipped, queued jobs are retried. */
  WRITE_PAUSE?: string;
  /** "true" lets the cron sweep store grouped fields of old pages as single keys.
   *  Without it the sweep only logs how many would change. See core/pages/flat-key-sweep.ts. */
  FLAT_KEY_SWEEP?: string;
  /** Queue for CMS-owned admin background jobs, such as long plugin actions. */
  ADMIN_JOBS_QUEUE?: Queue<CmsAdminJobMessage>;
  /** HMAC-SHA256 secret for signing JWTs – set via `wrangler secret put JWT_SECRET` */
  JWT_SECRET: string;
  /** JSON keyring for sealed lect fields: {kek:{current,keys}, idx:{current,keys}} (field-crypto/keyring.ts). */
  PII_KEYRING?: string;
  /** Legacy setting. Publication no longer exports keys. */
  PII_PUBLISH_KEK?: string;
  /**
   * Comma-separated list of enabled OAuth providers,
   * e.g. "github,google,microsoft,apple,eventuai".
   * Only providers listed here will show as login options.
   */
  ENABLED_PROVIDERS: string;
  /** Per-provider OAuth client IDs (set in wrangler.toml [vars]) */
  GITHUB_CLIENT_ID?: string;
  GOOGLE_CLIENT_ID?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_TENANT?: string;
  MICROSOFT_PENDING_EMAIL?: string;
  APPLE_CLIENT_ID?: string;
  EVENTUAI_CLIENT_ID?: string;
  /** Per-provider OAuth client secrets (set via `wrangler secret put`) */
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  APPLE_CLIENT_SECRET?: string;
  EVENTUAI_CLIENT_SECRET?: string;
  /** Shared OAuth redirect URI registered with all providers */
  OAUTH_REDIRECT_URI: string;
  CANONICAL_ORIGIN?: string;
  /** Seconds a session survives without a refresh. Between ACCESS_TOKEN_TTL
   *  and REFRESH_TOKEN_TTL; defaults to 8 hours. Required in regulated mode. */
  SESSION_IDLE_TTL?: string;
  /** Days a page stays in trash before "Purge expired" may remove it. Unset
   *  (the default) offers no retention purge; nothing is ever purged by cron. */
  TRASH_RETENTION_DAYS?: string;
  /** Days a finished admin job keeps its request body and user snapshot. Unset
   *  (the default) keeps them; cron clears them once set. */
  JOB_RETENTION_DAYS?: string;
  SITE_TITLE: string;
  /** Default timezone for a page's start/end window when none is set.
   *  UTC offset (e.g. "+0800") or IANA name. Falls back to "+0800". */
  DEFAULT_TIMEZONE?: string;
  /**
   * Optional comma-separated email-domain allowlist for new sign-ups,
   * e.g. "cowise.co,eventuai.com". Unset = open registration (viewer role).
   */
  ALLOWED_EMAIL_DOMAINS?: string;
  /** JSON role allowlist applied only at account creation. Entries match a
   * provider plus providerUserId or a provider-verified email. */
  INITIAL_USER_ROLES?: string;
  /** Workers Rate Limiting bindings (optional – absent in local dev/tests). */
  AUTH_RATE_LIMITER?: RateLimiter;
  UPLOAD_RATE_LIMITER?: RateLimiter;
}

/** Raw bindings supplied by Cloudflare before request/job-scoped sessions are created. */
export type WorkerEnv = Omit<Env, 'DB' | 'PUBLISHED_DB'> & {
  DB: D1Database;
  PUBLISHED_DB?: D1Database;
};

/** Shape of a Workers Rate Limiting binding. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Hono context variables set by the auth middleware
export interface Variables {
  user: JWTPayload;
  /** Server-assigned correlation for the settings import item currently being applied. */
  configImport?: { attempt_id: string; section: string; item: number };
  /** Set by requirePageSync when access came from a plugin sync grant: its expiry in seconds. */
  syncGrantExp?: number;
  /** Set by plugin authentication: the user a /__cms caller acts for, null for none. */
  actingUser?: { id: number; verified: boolean; session?: boolean; member?: boolean } | null;
}
