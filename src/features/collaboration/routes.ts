import { Hono } from 'hono';
import type { Env, Variables, Page } from '../../types';
import type { AppContext } from '../../core/http/context';
import { pageIdParam } from '../../core/db/uuid-refs';
import { requirePageSync } from '../../core/auth/access/guards';
import { recordPageReads } from '../../core/compliance/audit/access-log';
import { failsClosed } from '../../core/compliance/classification/model';
import { regulatedPages } from '../../core/compliance/regulated/pages';
import { rejectCrossSiteRequest } from '../../core/security/request/origin';

export const collaborationRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

// ── Lect live sync: LWW fields + Y.Text richtext (WebSocket) ─────────────────

async function draftPageExists(c: AppContext, pageId: number): Promise<boolean> {
  const page = await c.env.DB.prepare('SELECT id FROM pages WHERE id = ?')
    .bind(pageId)
    .first<{ id: number }>();
  return !!page;
}

collaborationRoutes.get('/api/sync/:pageId', requirePageSync('content:write'), async (c) => {
  const origin = c.req.header('Origin');
  if (!origin || origin !== new URL(c.req.url).origin) return c.text('Forbidden origin', 403);
  const rejected = rejectCrossSiteRequest(c.req.raw);
  if (rejected) return rejected;
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected WebSocket upgrade', 426);
  }

  const pageId = await pageIdParam(c, 'pageId');
  if (!Number.isFinite(pageId) || pageId <= 0) return c.text('Invalid page ID', 400);
  const page = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(pageId).first<Page>();
  if (!page) return c.text('Page not found', 404);
  const regulated = await regulatedPages(c.env, [page], failsClosed);
  if (regulated.unavailable) return c.text('Classification unavailable', 503);
  // Session validation is already implemented in the DO, but durable per-delivery
  // SPI and PHI auditing is not. Keep regulated streams closed until that exists.
  if (c.env.REGULATED_MODE === 'true' || regulated.ids.size > 0) {
    return c.text('Regulated live sync unavailable', 503);
  }

  const user = c.get('user');
  const grantExp = c.get('syncGrantExp');
  return c.env.PAGE_SYNC.get(c.env.PAGE_SYNC.idFromName(`page-${pageId}`)).fetch(
    new Request(c.req.raw.url, {
      headers: {
        Upgrade: 'websocket',
        'X-User-Id': String(user.sub),
        'X-User-Name': user.name,
        'X-Session-Id': user.sid!,
        'X-Session-Expires': String(user.exp),
        'X-Page-Id': String(pageId),
        ...(grantExp ? { 'X-Sync-Grant-Expires': String(grantExp) } : {}),
      },
    }),
  );
});

// ── Presence ─────────────────────────────────────────────────────────────────

collaborationRoutes.post('/api/presence/:pageId', requirePageSync('content:write'), async (c) => {
  const pageId = await pageIdParam(c, 'pageId');
  if (!Number.isFinite(pageId) || pageId <= 0) return c.json({ error: 'invalid_page_id' }, 400);
  if (!(await draftPageExists(c, pageId))) return c.json({ error: 'page_not_found' }, 404);

  const user = c.get('user');
  const body = await c.req.json().catch(() => ({})) as { lastActive?: unknown; userAvatar?: unknown };
  const now = new Date().toISOString();

  // Presence is best-effort: invalid fields degrade to safe values rather
  // than failing the heartbeat.
  const lastActive = typeof body.lastActive === 'string'
    && body.lastActive.length <= 40
    && Number.isFinite(Date.parse(body.lastActive))
    ? body.lastActive
    : now;
  const userAvatar = typeof body.userAvatar === 'string'
    && body.userAvatar.length <= 512
    && /^(https:\/\/|\/media\/)/.test(body.userAvatar)
    ? body.userAvatar
    : null;

  return c.env.PAGE_SYNC.get(c.env.PAGE_SYNC.idFromName(`page-${pageId}`)).fetch(
    'https://page-sync/?action=presence',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': String(user.sub),
        'X-User-Name': user.name,
      },
      body: JSON.stringify({ lastSeen: now, lastActive, userAvatar }),
    },
  );
});

collaborationRoutes.get('/api/presence/:pageId', requirePageSync('content:read'), async (c) => {
  const pageId = await pageIdParam(c, 'pageId');
  if (!Number.isFinite(pageId) || pageId <= 0) return c.json({ error: 'invalid_page_id' }, 400);
  const page = await c.env.DB.prepare('SELECT id, page_type FROM pages WHERE id = ?').bind(pageId).first<{ id: number; page_type: string }>();
  if (!page) return c.json({ error: 'page_not_found' }, 404);
  recordPageReads('page.presence', [page]);

  return c.env.PAGE_SYNC.get(c.env.PAGE_SYNC.idFromName(`page-${pageId}`)).fetch(
    'https://page-sync/?action=presence',
  );
});

collaborationRoutes.delete('/api/presence/:pageId', requirePageSync('content:write'), async (c) => {
  const pageId = await pageIdParam(c, 'pageId');
  if (!Number.isFinite(pageId) || pageId <= 0) return c.json({ error: 'invalid_page_id' }, 400);
  if (!(await draftPageExists(c, pageId))) return c.json({ error: 'page_not_found' }, 404);

  const user = c.get('user');
  return c.env.PAGE_SYNC.get(c.env.PAGE_SYNC.idFromName(`page-${pageId}`)).fetch(
    'https://page-sync/?action=presence',
    {
      method: 'DELETE',
      headers: { 'X-User-Id': String(user.sub) },
    },
  );
});
