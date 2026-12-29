import { IpAccessUnavailableError } from './core/auth/access/ip-policy';
import { auditRequestFrom } from './core/compliance/audit/envelope';
import { ServiceMutationUnavailableError } from './core/compliance/audit/receipts';
import { SettingsMutationUnavailableError } from './core/compliance/evidence/settings-mutation-evidence';
import { PageTagEvidenceUnavailableError } from './core/compliance/evidence/pages/tag-associations';
import { PageLifecycleUnavailableError } from './core/pages/trash-lifecycle';
import { ContentBatchEvidenceUnavailableError } from './core/compliance/evidence/pages/batch';
import { BodyTooLargeError } from './core/http/body-limit';
import { limitRequestBody } from './core/http/request-body-limit';
import { securityTxt } from './core/security/request/security-txt';
import { baitPathBan } from './core/security/request/bait-paths';
import { pauseExempt, writePausedResponse, writesPaused, WRITE_PAUSE_RETRY_SECONDS } from './core/http/write-pause';
// ============================================================
// 0xCMS - main entry point
//
// Routes:
//   /auth/*   – OAuth 2.1 login / callback / logout / refresh
//   /admin/*  – Protected CMS admin UI (editor roles required)
//   /         – Public site (reads from live content tables)
// ============================================================

import { Hono } from 'hono';
import { authRoutes } from './routes/auth';
import { adminRoutes } from './routes/admin';
import { publicRouters } from './features/routers';
import { runFeatureMonitoringWork, runFeatureScheduledWork } from './features/services';
import { errorPage } from './core/render/errors';
import { canonicalHostResponse, rejectCrossOriginMutation } from './core/security/request/origin';
import { withRouteHeaders, withSecurityHeaders } from './core/security/request/response-headers';
import { accessLog, auditUnavailable, ReadAuditUnavailableError } from './core/compliance/audit/access-log';
import { assertRegulatedReady } from './core/compliance/regulated/profile';
import { assertRegulatedWritesAllowed, isPluginApprovalRevocation, regulatedRequestWriteBlocked, RegulatedWritesUnavailableError } from './core/compliance/regulated/writes';
import { FieldCryptoError } from './core/compliance/field-crypto/keyring';
import { runFlatKeySweep } from './core/pages/flat-key-sweep';
import { runSealedFieldSweep } from './core/pages/sealed-field-sweep';
import { raiseSensitiveFieldClasses } from './core/compliance/evidence/classification/sensitive-field-classes';
import { featureInstalled } from './features';
import { currentCspNonce, generateCspNonce, requestContext } from './core/http/request-context';
import { viewRevision } from './core/http/view-revision';
import type { Env, Variables, WorkerEnv } from './types';
import { drainAuditMutationOutbox } from './core/compliance/audit/audit-mutation-outbox';
import { markInterruptedOperations } from './core/compliance/operations/external-operations';
import { pruneFinishedOperations } from './core/compliance/evidence/operation-retention';
import { backlogMetrics, overBudget } from './core/compliance/operations/backlog';
import { pruneWithoutArchive } from './core/compliance/audit/audit-retention';
import { SessionEvidenceUnavailableError } from './core/compliance/audit/session-evidence';
import { AuthDenialEvidenceUnavailableError } from './core/compliance/audit/denials';
import { maintainSessionHygiene } from './core/auth/sessions/sessions';
import { coreExtensions } from './core/extensions';
import { withD1Sessions } from './core/db/d1-sessions';
import { loadCustomIconSprite } from './core/settings/icons';
import { imagePreviewDocument } from './core/render/image-preview';
import { CUSTOM_ICON_SPRITE_PATH } from './core/render/icon-sprite';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

const MIN_JWT_SECRET_LENGTH = 32;
let warnedWeakJwtSecret = false;

app.use('*', async (c, next) => {
  // A weak HMAC secret lets anyone forge admin tokens, so refuse to serve
  // (outside local development) rather than run with a forgeable secret.
  if (!c.env.JWT_SECRET || c.env.JWT_SECRET.length < MIN_JWT_SECRET_LENGTH) {
    if (!warnedWeakJwtSecret) {
      warnedWeakJwtSecret = true;
      console.error(`JWT_SECRET is missing or shorter than ${MIN_JWT_SECRET_LENGTH} characters`);
    }
    if (!isLocalHost(new URL(c.req.url).hostname)) {
      return withRouteHeaders(
        withSecurityHeaders(new Response('Server misconfigured', { status: 500 })),
        c.req.raw,
      );
    }
  }

  // Canonical-host enforcement is opt-in: without CANONICAL_ORIGIN the CMS
  // serves whatever hostname it is deployed on.
  const canonicalOrigin = (c.env.CANONICAL_ORIGIN ?? '').trim();
  if (canonicalOrigin) {
    const canonicalResponse = canonicalHostResponse(
      c.req.raw,
      canonicalOrigin,
    );
    if (canonicalResponse) {
      return withRouteHeaders(
        withSecurityHeaders(canonicalResponse), 
        c.req.raw
      );
    }
  }

  // Maintenance write pause: nothing but static files until it is lifted.
  if (writesPaused(c.env) && !pauseExempt(new URL(c.req.url).pathname)) {
    return withRouteHeaders(withSecurityHeaders(writePausedResponse()), c.req.raw);
  }

  // The /__cms plugin write-back API is a server-to-server channel authenticated
  // by PLUGIN_SECRET, not a browser. Such callers send no Origin/Referer, which
  // the fail-closed cross-origin guard would reject — so skip the guard here.
  // (The secret, not browser provenance, is the authenticator for /__cms.)
  const path = new URL(c.req.url).pathname;
  if (!path.startsWith('/__cms/') && !(path === '/auth/callback' && c.req.method === 'POST')) {
    const crossOriginMutation = rejectCrossOriginMutation(c.req.raw, canonicalOrigin ? [canonicalOrigin] : []);
    if (crossOriginMutation) {
      return withRouteHeaders(
        withSecurityHeaders(crossOriginMutation),
        c.req.raw
      );
    }
  }

  const cspNonce = generateCspNonce();
  await requestContext.run({ cspNonce, auditRequest:auditRequestFrom(c) }, () => next());
  c.res = withRouteHeaders(
    withSecurityHeaders(c.res, cspNonce, { adminDocument: path === '/admin' || path.startsWith('/admin/') }),
    c.req.raw
  );
  return undefined;
});

app.use('*', async (c, next) => {
  // Denied writes must not trigger outbound manifest discovery during readiness.
  if (regulatedRequestWriteBlocked(c.env, c.req.raw)) {
    return c.json({ error: 'regulated_writes_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  }
  // Logout releases no tenant data or new credentials. Keep authenticated
  // revocation available while inventory/primary-audit readiness is repaired.
  const logout = c.req.method === 'POST' && c.req.path === '/auth/logout';
  // Assets contain no tenant records and remain available during repair.
  if (!logout && !c.req.path.startsWith('/assets/') && !c.req.path.startsWith('/views/')) {
    try {
      // Revocation does not read page content. Its handler can inspect the
      // targeted plugin after authorization without discovering every plugin.
      await assertRegulatedReady(c.env, featureInstalled('audit'), {
        checkPluginFields: !isPluginApprovalRevocation(c.req.raw),
      });
    }
    catch (error) {
      console.error('Regulated profile not ready', error);
      return c.json({ error: 'regulated_profile_unavailable' }, 503, { 'Cache-Control': 'no-store' });
    }
  }
  await next();
  return undefined;
});

app.use('*', limitRequestBody);

// Reads announced by handlers are classified and written here, after the
// response is built. Mounted inside the requestContext scope above, and before
// the routes, so it covers the admin screens, the contributor API and the
// public media routes alike.
app.use('*', accessLog);

// Scanner bait (/.env, /wp-login.php, ...) bars the IP from /auth/* for a while.
app.use('*', baitPathBan);

// ── Auth (OAuth 2.1 + JWT) ────────────────────────────────────────────────────
app.route('/auth', authRoutes);

// ── Admin UI (protected) ──────────────────────────────────────────────────────
app.route('/admin', adminRoutes);

// ── Public routes contributed by installed features (media delivery) ─────────
for (const { router, basePath } of publicRouters) {
  app.route(basePath ?? '/', router);
}

// The signed-out sign-in page is the only render that loads views from here
// (layout.ts viewBasePath); every other view is served behind sign-in at
// /admin/views/*, so the admin screens' markup is not public.
const PUBLIC_VIEW_PATHS: ReadonlySet<string> = new Set([
  '/layout/default.liquid', '/templates/login.json', '/sections/login.liquid',
]);

app.get('/views/*', async (c) => {
  const path = c.req.path.slice('/views'.length);
  if (!PUBLIC_VIEW_PATHS.has(path)) return c.notFound();

  const response = await c.env.VIEWS.fetch(`https://views.local${path}`);
  if (!response.ok) return c.notFound();

  const headers = new Headers(response.headers);
  if (path.endsWith('.json')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  } else if (path.endsWith('.liquid')) {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
  }
  headers.set('Cache-Control', 'public, max-age=86400');
  return new Response(response.body, { status: response.status, headers });
});

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

// ── Static assets (compiled CSS) from the VIEWS binding ──────────────────────
app.get(CUSTOM_ICON_SPRITE_PATH, async (c) => {
  const sprite = await loadCustomIconSprite(c.env);
  if (!sprite) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return new Response(sprite.svg, { headers: {
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  } });
});

app.get('/assets/image-preview', () => imagePreviewDocument(currentCspNonce()));

app.get('/assets/*', async (c) => {
  const assetPath = new URL(c.req.url).pathname;
  const response = await c.env.VIEWS.fetch(`https://views.local${assetPath}`);
  if (!response.ok) return c.notFound();
  const headers = new Headers(response.headers);
  if (assetPath.endsWith('.js')) {
    headers.set('Content-Type', 'text/javascript; charset=utf-8');
  }
  headers.set('Cache-Control', 'public, max-age=86400');
  return new Response(response.body, { status: response.status, headers });
});

app.get('/.well-known/security.txt', (c) => securityTxt(c.env));

// ── Login shortcut ────────────────────────────────────────────────────────────

app.get('/login', (c) => c.redirect('/auth/login'));

// ── Favicon ───────────────────────────────────────────────────────────────────
app.get('/favicon.ico', () => new Response(null, { status: 204 }));

// ── Public root ───────────────────────────────────────────────────────────────
app.get('/', (c) => {
  // Redirect root to the login page if no other public site handler is installed
  return c.redirect('/auth/login');
});

// ── 404 handler ───────────────────────────────────────────────────────────────
app.notFound(async (c) => {
  return c.html(
    await errorPage(c.env.VIEWS, {
      status: 404,
      title: 'Not Found',
      heading: 'Page Not Found',
      siteTitle: c.env.SITE_TITLE ?? '0xCMS',
      viewRevision: viewRevision(c.env),
    }),
    404,
  );
});

// ── Error handler ─────────────────────────────────────────────────────────────
app.onError(async (err, c) => {
  if (err instanceof IpAccessUnavailableError) return c.json({ error: 'ip_access_policy_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof ServiceMutationUnavailableError)return c.json({error:'service_mutation_unavailable'},503,{'Cache-Control':'no-store'});
  if (err instanceof SettingsMutationUnavailableError) return c.json({ error: 'settings_change_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof PageTagEvidenceUnavailableError) return c.json({ error: 'page_tag_change_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof PageLifecycleUnavailableError) return c.json({ error: 'page_lifecycle_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof ContentBatchEvidenceUnavailableError) return c.json({ error: 'content_batch_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof AuthDenialEvidenceUnavailableError) return c.json({ error: 'authentication_denial_evidence_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof SessionEvidenceUnavailableError) return c.json({ error: 'session_lifecycle_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof RegulatedWritesUnavailableError) return c.json({ error: 'regulated_writes_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  if (err instanceof FieldCryptoError) {
    return err.code === 'sealed_literal'
      ? c.json({ error: 'sealed_literal' }, 422, { 'Cache-Control': 'no-store' })
      : c.json({ error: 'field_encryption_unavailable' }, 503, { 'Cache-Control': 'no-store' });
  }
  if (String(err).includes('sensitivity_reduction_requires_review')) {
    return c.json({ error: 'Changing this record to a lower classification requires a reviewed declassification process' }, 409, { 'Cache-Control': 'no-store' });
  }
  if (err instanceof ReadAuditUnavailableError) return auditUnavailable(c);
  if (err instanceof BodyTooLargeError) return c.json({ error: 'body_too_large' }, 413);
  console.error(err);
  return c.html(
    await errorPage(c.env.VIEWS, {
      status: 500,
      title: 'Server Error',
      heading: 'Internal Server Error',
      message: 'Please try again later.',
      siteTitle: c.env.SITE_TITLE ?? '0xCMS',
      viewRevision: viewRevision(c.env),
    }),
    500,
  );
});

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, withD1Sessions(env, featureInstalled('publish')), ctx);
  },

  // Queue consumer. The handler itself is part of the entrypoint and cannot be
  // contributed by a feature, so it dispatches to whoever handles the message —
  // today the jobs feature. With no handler registered a message is simply
  // acknowledged, which is what a build without a durable runner should do.
  async queue(batch: MessageBatch<unknown>, env: WorkerEnv): Promise<void> {
    // Paused for maintenance: keep every job for later rather than run or drop it.
    if (writesPaused(env)) {
      batch.retryAll({ delaySeconds: WRITE_PAUSE_RETRY_SECONDS });
      return;
    }
    const sessionEnv = withD1Sessions(env, featureInstalled('publish'));
    await assertRegulatedReady(sessionEnv, featureInstalled('audit'));
    // Reject before claiming jobs or acknowledging a batch, including when the
    // jobs feature is absent. Operators must pause/drain consumers for rollout.
    assertRegulatedWritesAllowed(sessionEnv);
    const handle = coreExtensions().handleQueueMessage;
    if (!handle) return;
    for (const message of batch.messages) {
      await handle(sessionEnv, message.body);
    }
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, _ctx: ExecutionContext): Promise<void> {
    if (writesPaused(env)) {
      console.log(JSON.stringify({ event: 'cms.write-pause', skipped: 'scheduled' }));
      return;
    }
    const sessionEnv = withD1Sessions(env, featureInstalled('publish'));
    await maintainSessionHygiene(sessionEnv);
    await drainAuditMutationOutbox(sessionEnv, undefined, 10);
    // W4b R5: a send whose lease expired without an outcome is uncertain.
    try {
      const interrupted = await markInterruptedOperations(sessionEnv);
      if (interrupted) console.log(`external operations: ${interrupted} interrupted send(s) marked uncertain`);
    } catch (error) {
      console.error('external operation sweep failed', error);
    }
    const pruned = await pruneWithoutArchive(sessionEnv, featureInstalled('audit'));
    if (pruned) console.log(`audit retention: pruned ${pruned} unarchived events`);
    await runFeatureMonitoringWork(sessionEnv);
    try {
      const raised = await raiseSensitiveFieldClasses(sessionEnv);
      if (raised.length) console.log(`sensitive-field classes: raised ${raised.join(', ')}`);
    } catch (error) {
      console.error('sensitive-field classification failed', error);
    }
    await assertRegulatedReady(sessionEnv, featureInstalled('audit'));
    // A failing step must not hold up the feature work below; it is retried next tick.
    try {
      const sweep = await runSealedFieldSweep(sessionEnv);
      if (sweep) console.log(`sealed-field sweep: ${sweep.step} read ${sweep.read}, changed ${sweep.changed}`);
    } catch (error) {
      console.error('sealed-field sweep failed', error);
    }
    try {
      const flat = await runFlatKeySweep(sessionEnv);
      if (flat) console.log(flat);
    } catch (error) {
      console.error('flat key sweep failed', error);
    }
    try {
      const operations = await pruneFinishedOperations(sessionEnv);
      if (operations) console.log(`operation retention: pruned ${operations} finished record(s)`);
    } catch (error) {
      console.error('operation retention failed', error);
    }
    for (const featureWork of await runFeatureScheduledWork(sessionEnv)) {
      console.log(featureWork);
    }
    // G6 (A.8.6): one structured backlog line per tick, and a warning to alert on.
    try {
      const backlog = await backlogMetrics(sessionEnv);
      console.log(JSON.stringify({ event: 'cms.backlog', ...backlog }));
      const over = overBudget(backlog);
      if (over.length) console.warn(JSON.stringify({ event: 'cms.backlog-over-budget', queues: over }));
    } catch (error) {
      console.error('backlog metrics unavailable', error);
    }
  },
};
export { PageSyncDO } from './generated/page-sync';
export { CmsReplay } from './core/security/plugin-signing';
export { FormOnceDO } from './core/durable-objects/form-once';
