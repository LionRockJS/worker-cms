import { notice, readNotice } from '../../core/http/notice';
import { TagParentCycleError,saveTag,deleteTag,saveTaxonomy,deleteTaxonomy,updateTagWeights } from '../../core/compliance/evidence/taxonomy/mutations';
import { contentMutationUnavailable } from '../../core/compliance/evidence/pages/draft-content';
import { recordTagReads, recordTaxonomyReads } from '../../core/compliance/audit/access-log';
// Tag and taxonomy management.

import { Hono } from 'hono';
import { taxonomyFormPage, taxonomiesPage } from '../../core/view-models/taxonomy/taxonomies';
import type { TaxonomyFormData } from '../../core/view-models/taxonomy/taxonomies';
import { tagFormPage, tagsPage } from '../../core/view-models/taxonomy/tags';
import type { TagTaxonomyOption } from '../../core/view-models/taxonomy/tags';
import { getLectLocalizedValue } from '../../core/pages/lect/fields';
import { mergeLects, safeParseLect, stringifyLect } from '../../core/pages/lect/storage';
import { postToLect } from '../../core/pages/lect/form';
import type { Env, Variables, Tag, Taxonomy } from '../../types';
import { languageFromRequest } from '../../core/i18n';
import { slugify } from '../../core/http/slugs';
import { nullableStr, num, str, type FormValue } from '../../core/http/forms';
import { ensureDefaultLectName } from '../../core/pages/editor';
import { contextActor } from '../../core/compliance/audit/envelope';
import { requirePermission } from '../../core/auth/access/guards';
import { publication } from '../../features/services';
import { renderPage } from '../../core/render/chrome';
import { userCan } from '../../core/auth/access/permissions';
import { resolveCmsConfig } from '../../core/content-types/content-config';
import { coreExtensions } from '../../core/extensions';
import { configOnlyTypes } from '../../core/content-types/type-admin';
import type { AppContext } from '../../core/http/context';

export const tagsRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

// ── Tag types ─────────────────────────────────────────────────────────────────

tagsRoutes.get('/taxonomies', async (c) => {
  const [dbTaxonomies, contributors, config] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM taxonomies ORDER BY name ASC').all<Taxonomy>(),
    coreExtensions().contentTypeContributors?.(c.env) ?? [],
    resolveCmsConfig(c.env),
  ]);
  const dbSlugs = new Set(dbTaxonomies.results.map((taxonomy) => taxonomy.slug));
  const configTaxonomies = configOnlyTypes(
    Object.keys(config.taxonomies),
    dbSlugs,
    contributors.map((source) => ({ name: source.name, types: source.contentTypes?.taxonomies })),
  ).map((taxonomy) => ({
    ...taxonomy,
    name: config.taxonomies[taxonomy.slug] ?? taxonomy.name,
  }));

  recordTaxonomyReads('taxonomy.list', [...dbTaxonomies.results, ...configTaxonomies]);
  return renderPage(c, taxonomiesPage, {
    dbTaxonomies: dbTaxonomies.results,
    configTaxonomies,
    canWrite: await userCan(c, 'taxonomy:write'),
  });
});

tagsRoutes.get('/taxonomies/new', async (c) => {
  if (!(await userCan(c, 'taxonomy:write'))) return c.redirect('/admin/taxonomies');
  return taxonomyForm(c);
});

tagsRoutes.get('/taxonomies/view/:slug', async (c) => {
  const slug = c.req.param('slug');
  const config = await resolveCmsConfig(c.env);
  const name = config.taxonomies[slug];
  if (!name) return c.notFound();
  return taxonomyForm(c, { name, slug }, true, true);
});

tagsRoutes.post('/taxonomies', requirePermission('taxonomy:write'), async (c) => {
  const form = await c.req.formData();
  const name = str(form.get('name'));
  const slug = str(form.get('slug')) || slugify(name);
  if (!name || !slug) return c.redirect('/admin/taxonomies/new?error=missing');
  try { await saveTaxonomy(c,{name,slug}); } catch(error) { return contentMutationUnavailable(c,error); }
  return c.redirect('/admin/taxonomies');
});

tagsRoutes.get('/taxonomies/:id/edit', async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  const taxonomy = await c.env.DB.prepare('SELECT * FROM taxonomies WHERE id = ?')
    .bind(id)
    .first<Taxonomy>();
  if (!taxonomy) return c.notFound();
  return taxonomyForm(c, taxonomy, !(await userCan(c, 'taxonomy:write')));
});

tagsRoutes.post('/taxonomies/:id', requirePermission('taxonomy:write'), async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  const form = await c.req.formData();
  const name = str(form.get('name'));
  const slug = str(form.get('slug')) || slugify(name);
  if(!name||!slug)return c.redirect(`/admin/taxonomies/${id}/edit?error=missing`);
  const existing = await c.env.DB.prepare('SELECT * FROM taxonomies WHERE id = ?')
    .bind(id)
    .first<Taxonomy>();
  if (!existing) return c.notFound();
  let moved:number[];
  try { moved=await saveTaxonomy(c,{name,slug},existing); } catch(error) { return contentMutationUnavailable(c,error); }
  if(moved.length) await publication()?.publishTagsToTargets(c.env,moved,contextActor(c));
  return c.redirect('/admin/taxonomies');
});

tagsRoutes.post('/taxonomies/:id/delete', requirePermission('taxonomy:write'), async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  const taxonomy = await c.env.DB.prepare('SELECT * FROM taxonomies WHERE id = ?')
    .bind(id)
    .first<Taxonomy>();
  if (!taxonomy) return c.notFound();
  let orphaned:number[];
  try { orphaned=await deleteTaxonomy(c,taxonomy); } catch(error) { return contentMutationUnavailable(c,error); }
  if(orphaned.length) await publication()?.publishTagsToTargets(c.env,orphaned,contextActor(c));
  return c.redirect('/admin/taxonomies');
});

// ── Tags ─────────────────────────────────────────────────────────────────────

tagsRoutes.get('/tags', async (c) => {
  const filterTaxonomy = str(c.req.query('filter_taxonomy'));
  const search = str(c.req.query('search'));
  const [taxonomies, tags, canSync] = await Promise.all([
    tagTaxonomyOptions(c),
    listTags(c.env.DB, filterTaxonomy, search),
    publication() ? userCan(c, 'tag:write') : false,
  ]);
  recordTagReads('tag.list', tags);
  return renderPage(c, tagsPage, {
    taxonomies,
    tags,
    filterTaxonomy,
    search,
    canSync,
    syncedCount: /^\d+$/.test(c.req.query('synced') ?? '') ? c.req.query('synced')! : '',
    syncError: await readNotice(c, 'error'),
  });
});

tagsRoutes.get('/tags/new', async (c) => tagForm(c));

tagsRoutes.post('/tags/batch-weight', requirePermission('tag:write'), async (c) => {
  const body = await c.req.json<{ updates: { id: number; weight: number }[] }>();
  const { updates } = body;

  if (!Array.isArray(updates)) return c.json({ error: 'Invalid input' }, 400);

  const weights:Array<{id:number;weight:number}>=[];
  for(const update of updates){const id=Number(update?.id);const weight=Number(update?.weight);if(!Number.isSafeInteger(id)||id<=0||!Number.isFinite(weight))return c.json({error:'Invalid input'},400);weights.push({id,weight});}
  if(weights.length>5000||new Set(weights.map(u=>u.id)).size!==weights.length)return c.json({error:'Invalid input'},400);
  let changed:number[];
  try{changed=await updateTagWeights(c,weights);}catch(error){return contentMutationUnavailable(c,error);}
  if(changed.length)await publication()?.publishTagsToTargets(c.env,changed,contextActor(c));

  return c.json({ success: true });
});

/** Pushes a saved tag to readers. A slug that another published tag has is the user's to solve. */
async function tagSaved(c: AppContext, id: number) {
  const outcome = await publication()?.publishTagToTargets(c.env, id, contextActor(c));
  return c.redirect(outcome?.conflict ? `/admin/tags?${await notice(c, outcome.conflict, 'error')}` : '/admin/tags');
}

tagsRoutes.post('/tags', requirePermission('tag:write'), async (c) => {
  const form = await c.req.formData();
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, form, config);
  const name = str(form.get('name'));
  const slug = str(form.get('slug')) || slugify(name);
  const weight = num(form.get('weight'), 5);
  const lect = postToLect(form, language);
  ensureDefaultLectName(lect, name);
  const taxonomySlug = nullableStr(form.get('taxonomy_slug'));
  const parentTagId = optionalNumericId(form.get('parent_tag'));
  let id:number;
  try{id=await saveTag(c,{name,slug,weight,taxonomy_slug:taxonomySlug,parent_tag:parentTagId,lect:stringifyLect(lect)});} catch (error) {
    if (error instanceof TagParentCycleError) return c.text(error.message, 400);
    return contentMutationUnavailable(c, error);
  }
  return tagSaved(c,id);
});

tagsRoutes.get('/tags/:id/edit', async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  const tag = await c.env.DB.prepare('SELECT * FROM tags WHERE id = ?').bind(id).first<Tag>();
  if (!tag) return c.notFound();
  return tagForm(c, tag);
});

tagsRoutes.post('/tags/:id', requirePermission('tag:write'), async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id <= 0) return c.notFound();
  const form = await c.req.formData();
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, form, config);
  const name = str(form.get('name'));
  const slug = str(form.get('slug')) || slugify(name);
  const weight = num(form.get('weight'), 5);
  const existing = await c.env.DB.prepare('SELECT * FROM tags WHERE id = ?').bind(id).first<Tag>();
  if (!existing) return c.notFound();
  const lect = mergeLects(safeParseLect(existing.lect), postToLect(form, language));
  ensureDefaultLectName(lect, name);
  const taxonomySlug = nullableStr(form.get('taxonomy_slug'));
  const parentTagId = optionalNumericId(form.get('parent_tag'));
  try{await saveTag(c,{name,slug,weight,taxonomy_slug:taxonomySlug,parent_tag:parentTagId,lect:stringifyLect(lect)},existing);} catch (error) {
    if (error instanceof TagParentCycleError) return c.text(error.message, 400);
    return contentMutationUnavailable(c, error);
  }
  return tagSaved(c,id);
});

tagsRoutes.post('/tags/:id/delete', requirePermission('tag:write'), async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  let uuid: string | undefined;
  try{uuid=await deleteTag(c,id);}catch(error){return contentMutationUnavailable(c,error);}
  if(uuid)await publication()?.removeTagFromTargets(c.env,id,contextActor(c),undefined,uuid);
  return c.redirect('/admin/tags');
});

async function taxonomyForm(c: AppContext, taxonomy?: TaxonomyFormData, readOnly = false, fromConfig = false) {
  if (taxonomy) recordTaxonomyReads('taxonomy.read', [taxonomy]);
  return renderPage(c, taxonomyFormPage, {
    taxonomy,
    readOnly,
    fromConfig,
  });
}

interface TagSchema {
  hasTaxonomySlug: boolean;
  hasWeight: boolean;
}

async function tagSchema(db: D1DatabaseClient): Promise<TagSchema> {
  const columns = await db.prepare('PRAGMA table_info(tags)').all<{ name: string }>();
  const names = new Set(columns.results.map((column) => column.name));
  return {
    hasTaxonomySlug: names.has('taxonomy_slug'),
    hasWeight: names.has('weight'),
  };
}

async function listTags(db: D1DatabaseClient, filterTaxonomy: string, search: string): Promise<Tag[]> {
  const schema = await tagSchema(db);
  const weightExpr = schema.hasWeight ? 'tags.weight' : '5';
  const taxonomyExpr = schema.hasTaxonomySlug ? 'tags.taxonomy_slug' : 'taxonomies.slug';
  const taxonomyJoin = schema.hasTaxonomySlug ? '' : ' LEFT JOIN taxonomies ON taxonomies.id = tags.taxonomy_id';
  const select = `SELECT tags.id, tags.uuid, tags.created_at, tags.updated_at, tags.name, tags.slug,
    ${weightExpr} AS weight, ${taxonomyExpr} AS taxonomy_slug, tags.parent_tag, tags.lect
    FROM tags${taxonomyJoin}`;

  const conditions: string[] = [];
  const bindings: string[] = [];
  if (filterTaxonomy) {
    conditions.push(`${taxonomyExpr} = ?`);
    bindings.push(filterTaxonomy);
  }
  if (search) {
    conditions.push(`(
      instr(lower(tags.name), lower(?)) > 0 OR instr(lower(tags.slug), lower(?)) > 0
      OR EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(tags.lect) THEN tags.lect ELSE '{}' END, '$.name') AS translation
        WHERE translation.type = 'text' AND instr(lower(translation.value), lower(?)) > 0
      )
    )`);
    bindings.push(search, search, search);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  return (await db.prepare(`${select}${where} ORDER BY weight ASC, name ASC`).bind(...bindings).all<Tag>()).results;
}

function optionalNumericId(value: FormValue): number | null {
  const raw = nullableStr(value);
  if (!raw || !/^\d+$/.test(raw)) return null;
  const id = num(raw, 0);
  return id > 0 ? id : null;
}

async function tagTaxonomyOptions(c: AppContext): Promise<TagTaxonomyOption[]> {
  const [dbTaxonomies, contributors, config] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM taxonomies ORDER BY name ASC').all<Taxonomy>(),
    coreExtensions().contentTypeContributors?.(c.env) ?? [],
    resolveCmsConfig(c.env),
  ]);
  const dbSlugs = new Set(dbTaxonomies.results.map((taxonomy) => taxonomy.slug));
  const configTaxonomies = configOnlyTypes(
    Object.keys(config.taxonomies),
    dbSlugs,
    contributors.map((source) => ({ name: source.name, types: source.contentTypes?.taxonomies })),
  ).map((taxonomy) => ({
    id: taxonomy.slug,
    name: config.taxonomies[taxonomy.slug] ?? taxonomy.name,
    sourceLabel: taxonomy.source === 'plugin'
      ? `plugin${taxonomy.pluginName ? `: ${taxonomy.pluginName}` : ''}`
      : 'config',
  }));

  recordTaxonomyReads('taxonomy.options', [...dbTaxonomies.results, ...configTaxonomies.map(row => ({ slug: row.id }))]);
  return [
    ...dbTaxonomies.results.map((taxonomy) => ({
      id: taxonomy.slug,
      name: taxonomy.name,
    })),
    ...configTaxonomies,
  ].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

async function tagForm(c: AppContext, tag?: Tag) {
  const [taxonomies, config] = await Promise.all([
    tagTaxonomyOptions(c),
    resolveCmsConfig(c.env),
  ]);
  const language = languageFromRequest(c, undefined, config);
  if (tag) recordTagReads('tag.read', [tag]);
  const lect = safeParseLect(tag?.lect);
  const rawTranslatedName = getLectLocalizedValue(lect, 'name', language);
  const translatedName = language === config.defaultLanguage ? rawTranslatedName || tag?.name || '' : rawTranslatedName;
  const defaultTranslatedName = getLectLocalizedValue(lect, 'name', config.defaultLanguage) || tag?.name || '';
  const translatedPlaceholder = language === config.defaultLanguage ? '' : defaultTranslatedName;
  const selectedParent = { id: '', label: '' };
  if (tag?.parent_tag) {
    const parent = await c.env.DB.prepare('SELECT id, name, lect, taxonomy_slug FROM tags WHERE id = ?')
      .bind(tag.parent_tag)
      .first<Tag>();
    if (parent) {
      recordTagReads('tag.parent-option', [parent]);
      selectedParent.id = String(parent.id);
      selectedParent.label = getLectLocalizedValue(safeParseLect(parent.lect), 'name', config.defaultLanguage) || parent.name;
    }
  }
  return renderPage(c, tagFormPage, {
    tag,
    language,
    languages: config.languages,
    translatedName,
    translatedPlaceholder,
    taxonomies,
    selectedParent,
  });
}
