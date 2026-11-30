import { requestPageFilter } from '../../core/auth/access/page-access';
import { mutateHostPageTag } from '../../core/compliance/evidence/pages/tag-associations';
import { rejectCrossSiteRequest } from '../../core/security/request/origin';
// Admin JSON API endpoints.

import { Hono } from 'hono';
import { recordRead, recordPageReads, recordTagReads } from '../../core/compliance/audit/access-log';
import { queryFingerprint } from '../../core/compliance/audit/read-classification';
import { regulatedPages } from '../../core/compliance/regulated/pages';
import { getLectLocalizedValue } from '../../core/pages/lect/fields';
import { safeParseLect } from '../../core/pages/lect/storage';
import type { Env, Variables, Tag, Taxonomy, Page } from '../../types';
import { num } from '../../core/http/forms';
import { requirePageListing, requirePageSync, requirePermission } from '../../core/auth/access/guards';
import type { AppContext } from '../../core/http/context';
import { resolveCmsConfig } from '../../core/content-types/content-config';

export const apiRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

apiRoutes.get('/api/parent-pages', requirePageListing, async (c) => {
  const query = c.req.query('q')?.trim() ?? '';
  const excludeId = num(c.req.query('exclude'), 0);
  const access = await requestPageFilter(c, 'read', 'pages.uuid');
  const params: unknown[] = [...access.args];
  const conditions = [access.sql];

  if (query) {
    const term = `%${query.replaceAll(' ', '%')}%`;
    conditions.push('(name LIKE ? OR slug LIKE ?)');
    params.push(term, term);
  }

  if (excludeId) {
    conditions.push('id != ?');
    params.push(excludeId);
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const pages = await c.env.DB.prepare(
    `SELECT id, uuid, name, slug, page_type
     FROM pages
     ${whereSql}
     ORDER BY updated_at DESC, name ASC
     LIMIT 20`,
  )
    .bind(...params)
    .all<{ id: number; uuid: string; name: string; slug: string; page_type: string }>();

  recordPageReads('page.lookup', pages.results, { queryFingerprint: await queryFingerprint(query) });
  return c.json(pages.results.map((page) => ({
    id: page.id,
    name: page.name,
    slug: page.slug,
    label: `/${page.slug}`,
  })));
});

// Tags for the parent-tag combobox on the tag editor. `q` filters by name or
// slug; `exclude` drops a tag (the one being edited) so it can't be its own
// parent. Without a query, returns the lightest-weighted tags. Mirrors
// /api/parent-pages so the tag form scales past a plain <select>.
apiRoutes.get('/api/parent-tags', requirePermission('content:read'), async (c) => {
  const query = c.req.query('q')?.trim() ?? '';
  const excludeId = num(c.req.query('exclude'), 0);
  const config = await resolveCmsConfig(c.env);
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (query) {
    const term = `%${query.replaceAll(' ', '%')}%`;
    conditions.push('(name LIKE ? OR slug LIKE ?)');
    params.push(term, term);
  }

  if (excludeId) {
    conditions.push('id != ?');
    params.push(excludeId);
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const tags = await c.env.DB.prepare(
    `SELECT id, name, slug, lect, taxonomy_slug
     FROM tags
     ${whereSql}
     ORDER BY weight ASC, name ASC
     LIMIT 20`,
  )
    .bind(...params)
    .all<Tag>();

  recordTagReads('tag.lookup', tags.results);
  return c.json(tags.results.map((tag) => ({
    id: tag.id,
    name: getLectLocalizedValue(safeParseLect(tag.lect), 'name', config.defaultLanguage) || tag.name,
    slug: tag.slug,
  })));
});

// Users for the user pickers (page editors, page access). Active accounts only.
// `q` filters by name or email; without it, returns the most recently active users. Requires
// content:write (not just read) since it enumerates user names/emails and only
// users who can save the form need it.
apiRoutes.get('/api/users', requirePermission('content:write'), async (c) => {
  const query = c.req.query('q')?.trim() ?? '';
  const params: unknown[] = [];
  let whereSql = 'WHERE disabled_at IS NULL';

  if (query) {
    const term = `%${query.replaceAll(' ', '%')}%`;
    whereSql += ' AND (name LIKE ? OR email LIKE ?)';
    params.push(term, term);
  }

  const users = await c.env.DB.prepare(
    `SELECT id, name, email
     FROM users
     ${whereSql}
     ORDER BY updated_at DESC, name ASC
     LIMIT 20`,
  )
    .bind(...params)
    .all<{ id: number; name: string | null; email: string | null }>();

  recordRead({ action: 'user.lookup', kind: 'table', key: 'users', targetType: 'user', ids: users.results.map(row => String(row.id)), count: users.results.length });
  return c.json(users.results.map((user) => ({
    id: user.id,
    name: user.name?.trim() || user.email || `#${user.id}`,
    email: user.email ?? '',
  })));
});

// Pages of a given type, for the page-reference field's search combobox
// (src/core/views/snippets/pagefield/page/basic.liquid). `q` filters by name/slug; `id`
// resolves a single page (used to label the current selection). With neither,
// returns the most-recently-updated pages of the type.
apiRoutes.get('/api/pages/:type', requirePageListing, async (c) => {
  const pageType = c.req.param('type');
  const query = c.req.query('q')?.trim() ?? '';
  const id = num(c.req.query('id'), 0);

  const access = await requestPageFilter(c, 'read', 'pages.uuid');
  const conditions = ['page_type = ?', access.sql];
  const params: unknown[] = [pageType, ...access.args];
  if (id) {
    conditions.push('id = ?');
    params.push(id);
  } else if (query) {
    const term = `%${query.replaceAll(' ', '%')}%`;
    conditions.push('(name LIKE ? OR slug LIKE ?)');
    params.push(term, term);
  }

  const pages = await c.env.DB.prepare(
    `SELECT id, uuid, name, slug, page_type
     FROM pages
     WHERE ${conditions.join(' AND ')}
     ORDER BY updated_at DESC, name ASC
     LIMIT 20`,
  )
    .bind(...params)
    .all<{ id: number; uuid: string; name: string; slug: string; page_type: string }>();

  recordPageReads('page.lookup', pages.results, { queryFingerprint: await queryFingerprint(query) });
  return c.json(pages.results.map((page) => ({
    id: page.id,
    // `page` retained for backward compatibility with earlier callers.
    page: page.id,
    name: page.name,
    slug: page.slug,
    label: `/${page.slug}`,
  })));
});

apiRoutes.get('/api/tags/:type', requirePermission('content:read'), async (c) => {
  const type = c.req.param('type');
  const dbTaxonomy = await c.env.DB.prepare('SELECT * FROM taxonomies WHERE name = ? OR slug = ?')
    .bind(type, type)
    .first<Taxonomy>();
  const config = await resolveCmsConfig(c.env);
  const configSlug = Object.entries(config.taxonomies)
    .find(([slug, name]) => slug === type || name === type)?.[0];
  const taxonomySlug = dbTaxonomy?.slug ?? configSlug;
  if (!taxonomySlug) return c.json([]);
  const tags = await c.env.DB.prepare('SELECT * FROM tags WHERE taxonomy_slug = ? ORDER BY weight ASC, name ASC')
    .bind(taxonomySlug)
    .all<Tag>();
  recordTagReads('tag.lookup', tags.results);
  return c.json(tags.results.map((tag) => ({
    value: tag.id,
    label: getLectLocalizedValue(safeParseLect(tag.lect), 'name', config.defaultLanguage) || tag.name,
  })));
});

function associationId(value:string|undefined):number|null {
  if(!value||!/^\d+$/.test(value))return null;
  const id=Number(value);
  return Number.isSafeInteger(id)&&id>0?id:null;
}

apiRoutes.post('/api/page/:pageId/tag/:tagId', async (c) => {
  const pageId=associationId(c.req.param('pageId')),tagId=associationId(c.req.param('tagId'));
  if(pageId===null||tagId===null)return c.json({error:'invalid_association_id'},400);
  const result=await mutateHostPageTag(c,{action:'add',pageId,tagId});
  if(!result)return c.json({error:'association_target_not_found'},404);
  return c.json({type:'ADD_PAGE_TAG',payload:result.created?{success:true,id:result.id}:{success:false,message:'tag exist',id:result.id}});
});

apiRoutes.delete('/api/page/remove/page_tag/:id', async (c) => deletePageTagApi(c));
apiRoutes.delete('/api/page_tag/:id', async (c) => deletePageTagApi(c));

async function deletePageTagApi(c: AppContext) {
  const id=associationId(c.req.param('id'));
  if(id===null)return c.json({error:'invalid_association_id'},400);
  if (!await mutateHostPageTag(c,{action:'remove',id})) return c.notFound();
  return c.json({type:'DELETE_PAGE_TAG',payload:{success:true,id}});
}

// ── Lect live sync: LWW fields + Y.Text richtext (WebSocket) ─────────────────

async function draftPageExists(c: AppContext, pageId: number): Promise<boolean> {
  const page = await c.env.DB.prepare('SELECT id FROM pages WHERE id = ?')
    .bind(pageId)
    .first<{ id: number }>();
  return !!page;
}

apiRoutes.get('/api/sync/:pageId', requirePageSync('content:write'), async (c) => {
  const origin = c.req.header('Origin');
  if (!origin || origin !== new URL(c.req.url).origin) return c.text('Forbidden origin', 403);
  const rejected = rejectCrossSiteRequest(c.req.raw);
  if (rejected) return rejected;
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected WebSocket upgrade', 426);
  }

  const pageId = parseInt(c.req.param('pageId'), 10);
  if (!Number.isFinite(pageId) || pageId <= 0) return c.text('Invalid page ID', 400);
  const page = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(pageId).first<Page>();
  if (!page) return c.text('Page not found', 404);
  const regulated = await regulatedPages(c.env, [page]);
  if (regulated.unavailable) return c.text('Classification unavailable', 503);
  // Session validation is already implemented in the DO, but durable per-delivery
  // PHI auditing is not. Keep regulated streams closed until that exists.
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

apiRoutes.post('/api/presence/:pageId', requirePageSync('content:write'), async (c) => {
  const pageId = parseInt(c.req.param('pageId'), 10);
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

apiRoutes.get('/api/presence/:pageId', requirePageSync('content:read'), async (c) => {
  const pageId = parseInt(c.req.param('pageId'), 10);
  if (!Number.isFinite(pageId) || pageId <= 0) return c.json({ error: 'invalid_page_id' }, 400);
  const page = await c.env.DB.prepare('SELECT id, page_type FROM pages WHERE id = ?').bind(pageId).first<{ id: number; page_type: string }>();
  if (!page) return c.json({ error: 'page_not_found' }, 404);
  recordPageReads('page.presence', [page]);

  return c.env.PAGE_SYNC.get(c.env.PAGE_SYNC.idFromName(`page-${pageId}`)).fetch(
    'https://page-sync/?action=presence',
  );
});

apiRoutes.delete('/api/presence/:pageId', requirePageSync('content:write'), async (c) => {
  const pageId = parseInt(c.req.param('pageId'), 10);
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
