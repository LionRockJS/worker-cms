import { requestPageFilter } from '../../core/auth/access/page-access';
import { mutateHostPageTag } from '../../core/compliance/evidence/pages/tag-associations';
// Admin JSON API endpoints.

import { Hono } from 'hono';
import { recordRead, recordPageReads, recordTagReads } from '../../core/compliance/audit/access-log';
import { queryFingerprint } from '../../core/compliance/audit/read-classification';
import { getLectLocalizedValue } from '../../core/pages/lect/fields';
import { safeParseLect } from '../../core/pages/lect/storage';
import { plainTextMatch } from '../../core/search/text-match';
import type { Env, Variables, Tag, Taxonomy } from '../../types';
import { num } from '../../core/http/forms';
import { requirePageListing, requirePermission } from '../../core/auth/access/guards';
import { uuidRefs } from '../../core/db/uuid-refs';
import { resolveCmsConfig } from '../../core/content-types/content-config';

export const apiRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

apiRoutes.get('/api/parent-pages', requirePageListing, async (c) => {
  const query = c.req.query('q')?.trim() ?? '';
  const excludeId = num(c.req.query('exclude'), 0);
  const access = await requestPageFilter(c, 'read', 'pages.uuid');
  const params: unknown[] = [...access.args];
  const conditions = [access.sql];

  if (query) {
    const text = plainTextMatch(query);
    conditions.push(`(${text.sql('name')} OR ${text.sql('slug')})`);
    params.push(...text.params, ...text.params);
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
    const text = plainTextMatch(query);
    conditions.push(`(${text.sql('name')} OR ${text.sql('slug')})`);
    params.push(...text.params, ...text.params);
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
    const text = plainTextMatch(query);
    whereSql += ` AND (${text.sql('name')} OR ${text.sql('email')})`;
    params.push(...text.params, ...text.params);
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
  const ref = c.req.query('id');
  const id = num((await uuidRefs(c.env.DB, 'pages', [ref]))(ref), 0);

  const access = await requestPageFilter(c, 'read', 'pages.uuid');
  const conditions = ['page_type = ?', access.sql];
  const params: unknown[] = [pageType, ...access.args];
  if (id) {
    conditions.push('id = ?');
    params.push(id);
  } else if (query) {
    const text = plainTextMatch(query);
    conditions.push(`(${text.sql('name')} OR ${text.sql('slug')})`);
    params.push(...text.params, ...text.params);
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

apiRoutes.delete('/api/page_tag/:id', async (c) => {
  const id=associationId(c.req.param('id'));
  if(id===null)return c.json({error:'invalid_association_id'},400);
  if (!await mutateHostPageTag(c,{action:'remove',id})) return c.notFound();
  return c.json({type:'DELETE_PAGE_TAG',payload:{success:true,id}});
});
