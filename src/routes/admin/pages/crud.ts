import { publicationWindow } from '../../../core/pages/publication-window';
import { notice, readNotice } from '../../../core/http/notice';
import { canManagePageAccess, pagePolicy, requestPageAllowed, requestPageFilter } from '../../../core/auth/access/page-access';
import { updateDraftWeights } from '../../../core/compliance/evidence/pages/batch';
import { saveDraftContent, removeDraftHistory, contentMutationUnavailable } from '../../../core/compliance/evidence/pages/draft-content';
import { recordTagReads, recordTaxonomyReads } from '../../../core/compliance/audit/access-log';
// Page create / read / edit / update, plus the weight controls.
//
// NOTE on ordering: the static POST /pages/batch-weight and POST /pages/reorder
// must stay registered ahead of POST /pages/:id, or the path segment is read as
// a page id. All three live here so the order is local and visible.

import { Hono } from 'hono';
import { editorPage } from '../../../core/view-models/editor/page';
import { readPage } from '../../../core/view-models/read/page';
import { resolveCmsConfig } from '../../../core/content-types/content-config';
import { announcePageEvent } from '../../../core/pages/events';
import { viewSourceFor } from '../../../core/render/view-source';
import { coreExtensions } from '../../../core/extensions';
import { publication, reachedTarget, reservePageCreate, type FeatureReservation } from '../../../features/services';
import { blueprintToLect } from '../../../core/pages/lect/blueprint';
import { canonicalLect } from '../../../core/pages/lect/groups';
import { safeParseLect, stringifyLect } from '../../../core/pages/lect/storage';
import type { Env, Variables, Page, PageVersion } from '../../../types';
import { appendQuery, safeAdminReturnPath } from '../../../core/http/urls';
import { dashboardPageNumber, dashboardPageSize } from '../../../core/http/list-query';
import { nullableStr, num, str } from '../../../core/http/forms';
import { userIdFromContext } from '../../../core/http/context';
import { draftSlug } from '../../../core/http/slugs';
import { validatePageBasics } from '../../../core/pages/validation';
import { withDraftMetadata } from '../../../core/pages/draft-metadata';
import {
  applyStructuredAction,
  editorsFromForm,
  isStructuredEditorAction,
  lectForPage,
  lectFromForm,
} from '../../../core/pages/editor';
import { planPageReorder, type ReorderSequenceRow } from '../../../core/pages/reorder';
import {
  editorTaxonomy,
  ensureUniqueDraftSlug,
  parentPageOption,
  resolveParentPageId,
  wouldLoop,
} from '../../../core/pages/database/page-queries';
import { isUuid, pageIdParam, uuidRefs } from '../../../core/db/uuid-refs';
import { fetchEditorUsers, fetchUserName } from '../../../core/auth/accounts/database/user-display';
import { renderPage } from '../../../core/render/chrome';
import { MASK, isMasked, retainMaskedContacts, maskLectContactFields, maskPrivateValue, pageTypeHasPrivacyFields } from '../../../core/render/privacy';
import { LectFieldCrypto } from '../../../core/compliance/field-crypto/lect-fields';
import type { AppContext } from '../../../core/http/context';
import { languageFromRequest, uiTranslator } from '../../../core/i18n';
import { requirePermission } from '../../../core/auth/access/guards';
import { userCan } from '../../../core/auth/access/permissions';
import { contextActor } from '../../../core/compliance/audit/envelope';
import { recordPageReads } from '../../../core/compliance/audit/access-log';
import {
  defaultTimezone,
  editorPageData,
  maybePluginEditView,
  maybePluginReadView,
  pluginPageFromForm,
  preferNativeEditor,
  structuredEditorProps,
  withNativeFlag,
  pageEditorScripts,
} from './editor';


export const pageCrudRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

/**
 * The raw lect box shows the stored JSON, so it needs `pii:reveal` as well as
 * `content:raw`: a declared field can still hold plaintext the sweep has not
 * sealed yet. Without both, a posted `lect_json` is ignored.
 */
async function canEditRawLect(c: AppContext): Promise<boolean> {
  return await userCan(c, 'content:raw') && await userCan(c, 'pii:reveal');
}

/** The posted raw lect as compact JSON, or null when it is not a JSON object. */
function parseRawLect(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? JSON.stringify(value) : null;
  } catch {
    return null;
  }
}

/** Turns the uuids in a posted `page_id` and `tag_ids` into ids. */
async function formRefs(c: AppContext, form: FormData): Promise<void> {
  const parent = form.get('page_id'), tags = form.getAll('tag_ids');
  if (isUuid(parent)) form.set('page_id', String((await uuidRefs(c.env.DB, 'pages', [parent]))(parent)));
  if (!tags.some(isUuid)) return;
  const ref = await uuidRefs(c.env.DB, 'tags', tags);
  form.delete('tag_ids');
  for (const tag of tags) form.append('tag_ids', String(ref(tag)));
}

// ── New page form ─────────────────────────────────────────────────────────────

pageCrudRoutes.get('/pages/new', requirePermission('content:write'), async (c) => {
  const pageType = c.req.query('page_type') || 'default';
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, undefined, config);
  const lect = blueprintToLect(pageType, config.blueprint, config.defaultLanguage);
  const backHref = safeAdminReturnPath(c.req.query('return_to'));

  const privateEditor = pageTypeHasPrivacyFields(config.blueprint[pageType])
    || maskLectContactFields(lect).hasContactFields || !!(await LectFieldCrypto.forEnv(c.env)).declaration(pageType);
  const pluginView = !privateEditor && await maybePluginEditView(c, {
    mode: 'new',
    action: '/admin/pages',
    backHref,
    language,
    pageType,
    page: {
      id: '',
      uuid: '',
      name: '',
      slug: '',
      pageType,
      weight: 5,
      start: null,
      end: null,
      timezone: defaultTimezone(c),
      editors: null,
      lect: stringifyLect(lect),
    },
  });
  if (pluginView) return pluginView;

  const taxonomy = await editorTaxonomy(c.env.DB);
  recordTagReads('tag.editor-options', taxonomy.tags);
  recordTaxonomyReads('taxonomy.editor-options', taxonomy.taxonomies);
  return renderPage(c, editorPage, {
    editorScripts: privateEditor ? [] : await pageEditorScripts(c, pageType),
    parentPages: [],
    tags: taxonomy.tags,
    taxonomies: taxonomy.taxonomies,
    selectedTagIds: [],
    action: withNativeFlag(c, '/admin/pages'),
    defaultPageType: pageType,
    defaultTimezone: defaultTimezone(c),
    backHref,
    t: await uiTranslator(c),
    rawLect: await canEditRawLect(c) ? stringifyLect(lect) : undefined,
    structured: structuredEditorProps(config, language, lect, pageType),
  }, viewSourceFor(c.env));
});

// ── Create page ───────────────────────────────────────────────────────────────

pageCrudRoutes.post('/pages', requirePermission('content:write'), async (c) => {
  const form = await c.req.formData();
  await formRefs(c, form);
  const canRaw = await canEditRawLect(c);
  if (!canRaw) form.delete('lect_json');
  const pageIdVal = nullableStr(form.get('page_id'));
  if (pageIdVal && !await requestPageAllowed(c, Number(pageIdVal), 'read')) return c.notFound();
  if (form.get('action') === 'publish' && !publication()) return c.notFound();
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, form, config);

  const name = str(form.get('name'));
  const slug = draftSlug(form.get('slug'), name, nullableStr(form.get('page_type')) ?? 'default');
  const errors = validatePageBasics(name, slug);
  const backHref = safeAdminReturnPath(form.get('return_to'));

  // Plugin-declared quotas bind the admin editor too — otherwise a "max
  // events" limit would only gate the /__cms API while the built-in create
  // form (which plugin newViews post to) walked straight past it.
  {
    const pageType = nullableStr(form.get('page_type')) ?? 'default';
    const parentRaw = nullableStr(form.get('page_id'));
    const lect = lectFromForm(
      config,
      pageType,
      blueprintToLect(pageType, config.blueprint, config.defaultLanguage),
      form,
      language,
    );
    const violation = await coreExtensions().checkCreateLimits?.(c.env, [
      { pageType, parentId: parentRaw ? parseInt(parentRaw, 10) : null, lect },
    ]);
    if (violation) errors.push(violation);
  }

  // Page-create costs charge the signed-in editor. Deducted only when the
  // request is otherwise valid (a validation re-render must never cost
  // credits); a failed insert below refunds.
  let createReservation: FeatureReservation | null = null;
  if (!errors.length) {
    const pageType = nullableStr(form.get('page_type')) ?? 'default';
    createReservation = await reservePageCreate(c, pageType);
    if (!createReservation.ok) errors.push(createReservation.message);
  }

  if (errors.length) {
    const pageType = nullableStr(form.get('page_type')) ?? 'default';
    const lect = lectFromForm(
      config,
      pageType,
      blueprintToLect(pageType, config.blueprint, config.defaultLanguage),
      form,
      language,
    );

    const privateEditor = pageTypeHasPrivacyFields(config.blueprint[pageType])
      || maskLectContactFields(lect).hasContactFields || !!(await LectFieldCrypto.forEnv(c.env)).declaration(pageType);
    const pluginView = !privateEditor && await maybePluginEditView(c, {
      mode: 'new',
      action: '/admin/pages',
      backHref,
      language,
      pageType,
      page: pluginPageFromForm(form, { id: '', uuid: '', name, slug, pageType }, lect, defaultTimezone(c)),
      errors,
    });
    if (pluginView) return pluginView;

    const [parentPages, taxonomy] = await Promise.all([
      parentPageOption(c.env.DB, pageIdVal),
      editorTaxonomy(c.env.DB),
    ]);
    recordTagReads('tag.editor-options', taxonomy.tags);
    recordTaxonomyReads('taxonomy.editor-options', taxonomy.taxonomies);
    return renderPage(c, editorPage, {
      editorScripts: privateEditor ? [] : await pageEditorScripts(c, pageType),
      parentPages,
      tags: taxonomy.tags,
      taxonomies: taxonomy.taxonomies,
      selectedTagIds: [],
      errors,
      action: withNativeFlag(c, '/admin/pages'),
      defaultPageType: pageType,
      defaultTimezone: defaultTimezone(c),
      backHref,
      t: await uiTranslator(c),
      rawLect: canRaw ? str(form.get('lect_json')) : undefined,
      structured: structuredEditorProps(config, language, lect, pageType),
    }, viewSourceFor(c.env), 422);
  }

  const pageTypeVal = nullableStr(form.get('page_type')) ?? 'default';
  const startVal = nullableStr(form.get('start'));
  const endVal = nullableStr(form.get('end'));
  const timezoneVal = nullableStr(form.get('timezone')) ?? defaultTimezone(c);
  if ((startVal || endVal || timezoneVal !== defaultTimezone(c)) && !await userCan(c, 'content:publish')) {
    return c.text('Forbidden', 403);
  }
  const weightVal = num(form.get('weight'));
  const creator = userIdFromContext(c);
  const editorsVal = editorsFromForm(form);
  const lectVal = stringifyLect(
    withDraftMetadata(
      lectFromForm(
        config,
        pageTypeVal,
        blueprintToLect(pageTypeVal, config.blueprint, config.defaultLanguage),
        form,
        language,
      ),
      userIdFromContext(c),
    ),
  );

  try {
  if (!publicationWindow({ start: startVal, end: endVal, timezone: timezoneVal })) {
    return c.json({ error: 'invalid_publication_window' }, 422);
  }
  const uniqueSlug = await ensureUniqueDraftSlug(c.env.DB, slug);
  const saved = await saveDraftContent(c, {name,slug:uniqueSlug,weight:weightVal,start:startVal,end:endVal,timezone:timezoneVal,
    page_type:pageTypeVal,lect:lectVal,page_id:await resolveParentPageId(c.env.DB,pageIdVal),creator:creator || null,editors:editorsVal},form.getAll('tag_ids'));
  const pageId = saved.id;

  announcePageEvent(c, 'create', { id: pageId, uuid:saved.uuid, page_type: pageTypeVal, name, slug: uniqueSlug }, {durableEvidence:true});

  return c.redirect(appendQuery(backHref, await notice(c, 'Page created successfully')));
  } catch (error) {
    if (createReservation?.ok) await createReservation.refund();
    return contentMutationUnavailable(c,error);
  }
});

pageCrudRoutes.post('/pages/batch-weight', requirePermission('content:write'), async (c) => {
  const body = await c.req.json<{ updates: { id: number | string; weight: number }[] }>();
  const { updates } = body;

  if (!Array.isArray(updates)) return c.json({ error: 'Invalid input' }, 400);
  const ref = await uuidRefs(c.env.DB, 'pages', updates.map((update) => update?.id));

  const weights: Array<{id:number;weight:number}> = [];
  for (const update of updates) {
    const id = Number(ref(update?.id));
    const weight = Number(update?.weight);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(weight)) return c.json({error:'Invalid input'},400);
    weights.push({id,weight});
  }
  if (weights.length>5000 || new Set(weights.map(w=>w.id)).size!==weights.length) return c.json({error:'Invalid input'},400);
  try { await updateDraftWeights(c.env,c.get('user'),weights,{request:c}); }
  catch (error) { return contentMutationUnavailable(c,error); }

  return c.json({ success: true });
});

// ── Drag-and-drop reorder ─────────────────────────────────────────────────────
//
// See planPageReorder (pages/reorder.ts) for why the whole sequence is
// renumbered instead of the visible window. Only single-page-type lists are
// reorderable: on the all-types list a renumber would interleave unrelated
// types, and on the live/scheduled/ended filters the rows come from the
// published DB while the weight write lands in the draft DB.

/** Sequences longer than this are refused rather than renumbered in one go —
 *  the per-row weight field stays available for those. */
const REORDER_MAX_SEQUENCE = 5000;

pageCrudRoutes.post('/pages/reorder', requirePermission('content:write'), async (c) => {
  const body = await c.req.json<{
    pageType?: unknown;
    page?: unknown;
    pagesize?: unknown;
    before?: unknown;
    after?: unknown;
  }>().catch(() => null);

  const pageType = str(typeof body?.pageType === 'string' ? body.pageType : '');
  const before = pageIdList(body?.before);
  const after = pageIdList(body?.after);
  if (!pageType || !before || !after || !before.length) {
    return c.json({ error: 'Invalid input' }, 400);
  }

  const pageSize = dashboardPageSize(String(body?.pagesize ?? ''));
  const pageNumber = dashboardPageNumber(String(body?.page ?? ''));
  if (before.length > pageSize) return c.json({ error: 'Invalid input' }, 400);

  const sequence = await c.env.DB.prepare(
    `SELECT id, uuid, name, weight, page_type FROM pages WHERE page_type = ?
     ORDER BY weight ASC, name ASC, id ASC
     LIMIT ?`,
  )
    .bind(pageType, REORDER_MAX_SEQUENCE + 1)
    .all<ReorderSequenceRow & {uuid:string;name:string;page_type:string|null}>();

  if (sequence.results.length > REORDER_MAX_SEQUENCE) {
    return c.json({ error: 'Too many pages to reorder; set weights directly' }, 409);
  }

  const plan = planPageReorder(sequence.results, (pageNumber - 1) * pageSize, before, after);
  if (plan.stale) return c.json({ error: 'List changed; reload to reorder' }, 409);

  try {
    await updateDraftWeights(c.env,c.get('user'),plan.updates,{request:c},{pageType,rows:sequence.results});
  } catch (error) { return contentMutationUnavailable(c,error); }

  // The window's final weights let the client refresh the weight fields (and
  // the live-weight drift markers) without reloading the whole list.
  return c.json({ success: true, renumbered: plan.updates.length, weights: plan.window });
});

/** Positive page ids, no duplicates, or null when the payload is not that. */
function pageIdList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.map((entry) => Number(entry));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) return null;
  return new Set(ids).size === ids.length ? ids : null;
}

// ── Read page (read-only view) ────────────────────────────────────────────────
// Same structured content as the editor, rendered as static text instead of
// inputs, either in the built-in read view or in a delegated read view.

function visibleVersion(data: { version?: PageVersion | null; currentVersion?: PageVersion | null }, lect: string | null) {
  const version = data.version ?? data.currentVersion;
  return version ? { ...version, lect } : undefined;
}

/**
 * Declared lect fields as this viewer may see them: opened with `pii:reveal`,
 * masked without. `lect` is the previewed version when there is one, else the
 * draft; `draftLect` is always the draft, for the version diff.
 */
async function openViewedLects(
  c: AppContext,
  page: Page,
  data: { version?: PageVersion | null; versions: PageVersion[] },
  canReveal: boolean,
): Promise<{ lect: string | null; draftLect: string | null; versions: PageVersion[]; sensitive: boolean; openedFields: string[] }> {
  const fields = await LectFieldCrypto.forEnv(c.env);
  const declaration = fields.declaration(page.page_type);
  const open = async (stored: string | null) => {
    const result = await fields.open({ pageType: page.page_type, pageUuid: page.uuid, lect: stored }, canReveal);
    const contacts = maskLectContactFields(safeParseLect(result.lect), true);
    return {
      lect: !canReveal && contacts.hasContactFields ? stringifyLect(contacts.lect) : result.lect,
      sensitive: result.sensitive || contacts.hasContactFields,
    };
  };
  const draft = await open(page.lect);
  const preview = data.version ? await open(data.version.lect) : draft;
  const history = await Promise.all(data.versions.map(version => open(version.lect)));
  const versions = data.versions.map((version, i) => ({ ...version, lect: history[i].lect }));
  return {
    lect: preview.lect,
    draftLect: draft.lect,
    versions,
    sensitive: draft.sensitive || preview.sensitive || history.some(v => v.sensitive),
    // The declared paths this viewer sees in clear, for the editor's marker.
    openedFields: canReveal && declaration ? Object.keys(declaration.fields) : [],
  };
}

pageCrudRoutes.get('/pages/:id/read', async (c) => {
  const pageId = await pageIdParam(c);
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, undefined, config);
  const requestedVersionId = parseInt(c.req.query('version') ?? '', 10);
  const backHref = safeAdminReturnPath(c.req.query('return_to'));

  const visibility = await requestPageFilter(c, 'read', 'p.uuid');
  const page = await c.env.DB.prepare(`SELECT p.* FROM pages p WHERE p.id = ? AND ${visibility.sql}`)
    .bind(pageId, ...visibility.args).first<Page>();
  if (!page) return c.notFound();
  recordPageReads('page.read', [page]);

  const data = await editorPageData(c, page, page.page_id, requestedVersionId);
  const pageType = page.page_type ?? 'default';
  const canReveal = await userCan(c, 'pii:reveal');
  const viewed = await openViewedLects(c, page, data, canReveal);
  const originalLect = lectForPage(config, pageType, viewed.lect);
  const masked = maskLectContactFields(originalLect, true);
  const hideContact = !canReveal && (masked.hasContactFields || pageTypeHasPrivacyFields(config.blueprint[pageType]));
  const lect = hideContact ? masked.lect : originalLect;
  const name = hideContact ? maskPrivateValue(page.name, 'name') : page.name;
  const slug = hideContact ? '***' : page.slug;
  if ((masked.hasContactFields || viewed.sensitive) && canReveal) recordPageReads('page.pii-reveal', [page]);

  // A plugin that owns this page type's read view renders it (unless ?native=1).
  const access = await pagePolicy(c.env, page.uuid);
  const pluginView = !viewed.sensitive && !pageTypeHasPrivacyFields(config.blueprint[pageType]) && !hideContact && !access?.enabled && await maybePluginReadView(c, {
    editHref: `/admin/pages/${pageId}/edit`,
    backHref,
    language,
    pageType,
    page: {
      id: page.id,
      uuid: page.uuid,
      name: page.name,
      slug: page.slug,
      pageType,
      weight: page.weight,
      start: page.start,
      end: page.end,
      timezone: page.timezone,
      editors: page.editors,
      lect: stringifyLect(lect),
    },
    versions: viewed.versions,
  });
  if (pluginView) return pluginView;

  const [modifierName, editorUsers] = await Promise.all([
    fetchUserName(c.env.DB, num(lect._modifier, 0)),
    access?.enabled ? [] : fetchEditorUsers(c.env.DB, page.editors),
  ]);

  return renderPage(c, readPage, {
    page: { ...page, name, slug, editors: access?.enabled ? null : page.editors, lect: stringifyLect(lect) },
    pageAccessHref: canManagePageAccess(c.get('user'), access?.owner_id ?? page.creator) ? `/admin/pages/${pageId}/access` : '',
    canEdit: await requestPageAllowed(c, pageId, 'write'),
    modifierName: modifierName ?? undefined,
    editorUsers,
    version: visibleVersion(data, viewed.lect),
    isVersionPreview: !!data.version,
    liveVersionId: data.liveVersionId,
    parentPages: data.parentPages,
    tags: data.taxonomy.tags,
    taxonomies: data.taxonomy.taxonomies,
    selectedTagIds: data.selectedTagIds,
    backHref,
    structured: structuredEditorProps(config, language, lect, pageType, viewed.versions),
    t: await uiTranslator(c),
  });
});

// ── Edit page form ────────────────────────────────────────────────────────────

pageCrudRoutes.get('/pages/:id/edit', async (c) => {
  // Read-only users may follow edit links from shared URLs or plugin views, but
  // must never receive an editable form (or its collaboration client). Keep the
  // complete query string so language, version previews, native views, and the
  // caller's return path survive the redirect.
  const pageId = await pageIdParam(c);
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, undefined, config);
  const requestedVersionId = parseInt(c.req.query('version') ?? '', 10);
  const flash = await readNotice(c);
  const backHref = safeAdminReturnPath(c.req.query('return_to'));

  const visibility = await requestPageFilter(c, 'read', 'p.uuid');
  const page = await c.env.DB.prepare(`SELECT p.* FROM pages p WHERE p.id = ? AND ${visibility.sql}`)
    .bind(pageId, ...visibility.args).first<Page>();
  if (!page) return c.notFound();
  if (!await requestPageAllowed(c, pageId, 'write')) {
    const query = new URL(c.req.url).search;
    return c.redirect(`/admin/pages/${encodeURIComponent(c.req.param('id'))}/read${query}`);
  }

  recordPageReads('page.read', [page]);

  const data = await editorPageData(c, page, page.page_id, requestedVersionId);
  const pageType = page.page_type ?? 'default';
  const canReveal = await userCan(c, 'pii:reveal');
  const viewed = await openViewedLects(c, page, data, canReveal);
  const contactPage = pageTypeHasPrivacyFields(config.blueprint[pageType]) || maskLectContactFields(safeParseLect(page.lect)).hasContactFields;
  const hideContact = contactPage && !canReveal;
  if ((viewed.sensitive || contactPage) && canReveal) recordPageReads('page.pii-reveal', [page]);
  const lect = lectForPage(config, pageType, viewed.lect);

  const access = await pagePolicy(c.env, page.uuid);
  const manageAccess = canManagePageAccess(c.get('user'), access?.owner_id ?? page.creator);
  const privateEditor = viewed.sensitive || contactPage || !!(await LectFieldCrypto.forEnv(c.env)).declaration(pageType);
  const pluginView = !privateEditor && !access?.enabled && await maybePluginEditView(c, {
    mode: 'edit',
    action: `/admin/pages/${pageId}`,
    backHref,
    language,
    pageType,
    page: {
      id: page.id,
      uuid: page.uuid,
      name: page.name,
      slug: page.slug,
      pageType,
      weight: page.weight,
      start: page.start,
      end: page.end,
      timezone: page.timezone,
      editors: page.editors,
      lect: stringifyLect(lect),
    },
    versions: viewed.versions,
    flash: flash || undefined,
  });
  if (pluginView) return pluginView;

  const [creatorName, modifierName, editorUsers] = await Promise.all([
    fetchUserName(c.env.DB, page.creator),
    fetchUserName(c.env.DB, num(lect._modifier, 0)),
    access?.enabled ? [] : fetchEditorUsers(c.env.DB, page.editors),
  ]);

  return renderPage(c, editorPage, {
    editorScripts: privateEditor ? [] : await pageEditorScripts(c, pageType),
    page: { ...page, name: hideContact ? maskPrivateValue(page.name, 'name') : page.name, slug: hideContact ? MASK : page.slug, lect: stringifyLect(lect) },
    creatorName: creatorName ?? undefined,
    pageAccessHref: manageAccess ? `/admin/pages/${pageId}/access` : '',
    canPublishPage: await userCan(c, 'content:publish'),
    canDeletePage: await userCan(c, 'content:delete'),
    showLegacyEditors: !access?.enabled && await userCan(c, 'content:write'),
    modifierName: modifierName ?? undefined,
    editorUsers,
    version: visibleVersion(data, viewed.lect),
    isVersionPreview: !!data.version,
    liveVersionId: data.liveVersionId,
    publicationStatus: data.publicationStatus,
    isPublished: data.isPublished,
    isLiveSynced: data.isLiveSynced,
    hold: data.hold,
    holdHref: data.hold && await userCan(c, 'records:hold') ? '/admin/holds' : '',
    parentPages: data.parentPages,
    tags: data.taxonomy.tags,
    taxonomies: data.taxonomy.taxonomies,
    selectedTagIds: data.selectedTagIds,
    flash: flash || undefined,
    action: withNativeFlag(c, `/admin/pages/${pageId}`),
    backHref,
    defaultTimezone: defaultTimezone(c),
    t: await uiTranslator(c),
    // Current draft lect, so a version preview can diff against it.
    draftLect: stringifyLect(lectForPage(config, pageType, viewed.draftLect)),
    // Stored as is: sealed values stay ciphertext.
    rawLect: await canEditRawLect(c) ? page.lect ?? '' : undefined,
    structured: structuredEditorProps(config, language, lect, pageType, viewed.versions, viewed.openedFields),
  }, viewSourceFor(c.env));
});

pageCrudRoutes.post('/pages/:id/weight', requirePermission('content:write'), async (c) => {
  const pageId = await pageIdParam(c);
  const form = await c.req.formData();
  const weight = num(form.get('weight'));
  const returnPath = safeAdminReturnPath(form.get('return_to'));

  if (!Number.isSafeInteger(pageId) || pageId<=0 || !Number.isFinite(weight)) return c.json({error:'Invalid input'},400);
  try { await updateDraftWeights(c.env,c.get('user'),[{id:pageId,weight}],{request:c}); }
  catch (error) { return contentMutationUnavailable(c,error); }
  return c.redirect(appendQuery(returnPath, await notice(c, 'Draft weight updated')));
});

// ── Update page ───────────────────────────────────────────────────────────────

pageCrudRoutes.post('/pages/:id', async (c) => {
  const pageId = await pageIdParam(c);
  if (!await requestPageAllowed(c, pageId, 'write')) return c.notFound();
  const form = await c.req.formData();
  await formRefs(c, form);
  const canRaw = await canEditRawLect(c);
  if (!canRaw) form.delete('lect_json');
  const config = await resolveCmsConfig(c.env);
  const language = languageFromRequest(c, form, config);
  const action = str(form.get('action'));
  const publishing = publication();
  if (action === 'publish' && !publishing) return c.notFound();
  const canPublish = await userCan(c, 'content:publish');
  if (action === 'publish' && !canPublish) return c.text('Forbidden', 403);
  const backHref = safeAdminReturnPath(form.get('return_to'));

  const page = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?')
    .bind(pageId)
    .first<Page>();
  if (!page) return c.notFound();
  const canReveal = await userCan(c, 'pii:reveal');
  const contactPage = pageTypeHasPrivacyFields(config.blueprint[page.page_type ?? 'default']) || maskLectContactFields(safeParseLect(page.lect)).hasContactFields;
  const hidden = contactPage && !canReveal;
  const requestedType = nullableStr(form.get('page_type'));
  if (!canReveal && requestedType && requestedType !== (page.page_type ?? 'default')
    && (contactPage || (await LectFieldCrypto.forEnv(c.env)).declaration(page.page_type))) {
    return c.text('Forbidden', 403);
  }
  const name = hidden && isMasked(form.get('name')) ? page.name : str(form.get('name'));
  const slug = hidden && isMasked(form.get('slug')) ? page.slug : draftSlug(form.get('slug'), name, page.page_type ?? 'default', page.slug);
  const errors = validatePageBasics(name, slug);
  const access = await pagePolicy(c.env, page.uuid);

  if (action.startsWith('delete-version:')) {
    const versionId = parseInt(action.split(':')[1], 10);
    if (!Number.isFinite(versionId)) return c.notFound();
    let deleted: boolean;
    try { deleted = await removeDraftHistory(c,page,versionId); } catch (error) { return contentMutationUnavailable(c,error); }
    if (!deleted) return c.notFound();
    return c.redirect(`/admin/pages/${pageId}/edit?${await notice(c, 'Version removed')}`);
  }

  if (action === 'delete-versions') {
    // History only — the page's own lect is what gets edited and published.
    try { await removeDraftHistory(c,page); } catch (error) { return contentMutationUnavailable(c,error); }
    return c.redirect(`/admin/pages/${pageId}/edit?${await notice(c, 'Versions cleaned')}`);
  }


  if (action.startsWith('revert:')) {
    if (!/^revert:[1-9]\d*$/.test(action)) return c.notFound();
    const versionId = Number(action.slice('revert:'.length));
    if (!Number.isSafeInteger(versionId)) return c.notFound();
    const version = await c.env.DB.prepare('SELECT * FROM page_versions WHERE page_id = ? AND id = ?')
      .bind(pageId, versionId)
      .first<PageVersion>();
    if (!version) return c.notFound();
    if (!version.lect || !parseRawLect(version.lect)) return c.text('Invalid version content', 409);
    const revertedLect = stringifyLect(
      withDraftMetadata(canonicalLect(config, page.page_type ?? 'default', safeParseLect(version.lect)), userIdFromContext(c)),
    );
    // Restoring is an ordinary edit: the old snapshot becomes the working copy
    // and is appended to history. The pre-revert content stays in history as
    // the snapshot written by the save before this one, so the revert itself
    // is reversible and visible in the version list.
    try {
      await saveDraftContent(c,{...page,lect:revertedLect},undefined,page,version);
    } catch (error) { return contentMutationUnavailable(c,error); }
    announcePageEvent(c, 'update', { id: pageId, uuid: page.uuid, page_type: page.page_type, name: page.name, slug: page.slug }, { durableEvidence: true });
    return c.redirect(`/admin/pages/${pageId}/edit?${await notice(c, 'Version restored')}`);
  }

  // The raw lect box replaces the stored lect with exactly what was typed. It
  // is still an audited save: a new version, plaintext in declared fields is
  // sealed, and an enc: value that does not open for this page is refused.
  if (action === 'save-raw-lect') {
    if (!canRaw) return c.text('Forbidden', 403);
    const rawLect = parseRawLect(str(form.get('lect_json')));
    if (rawLect === null) {
      errors.push('Lect JSON must be a JSON object');
    } else {
      try {
        await saveDraftContent(c, { ...page, lect: rawLect }, undefined, page, undefined, 'raw-edit');
      } catch (error) { return contentMutationUnavailable(c, error); }
      await coreExtensions().collaboration?.notify(c.env, pageId, 'saved');
      announcePageEvent(c, 'update', { id: pageId, uuid: page.uuid, page_type: page.page_type, name: page.name, slug: page.slug }, { durableEvidence: true });
      const returnToParam = backHref !== '/admin' ? `&return_to=${encodeURIComponent(backHref)}` : '';
      const nativeParam = preferNativeEditor(c) ? '&native=1' : '';
      return c.redirect(`/admin/pages/${pageId}/edit?language=${encodeURIComponent(language)}&${await notice(c, 'Raw lect saved')}${returnToParam}${nativeParam}`);
    }
  }

  if (errors.length) {
    recordPageReads('page.validation-read', [page]);
    const data = await editorPageData(c, page, nullableStr(form.get('page_id')) ?? page.page_id);
    const pageType = nullableStr(form.get('page_type')) ?? page.page_type ?? 'default';
    const viewed = await openViewedLects(c, page, data, canReveal);
    const lect = lectFromForm(config, pageType, lectForPage(config, pageType, viewed.lect), form, language);

    const privateEditor = viewed.sensitive || contactPage || !!(await LectFieldCrypto.forEnv(c.env)).declaration(pageType);
    const pluginView = !privateEditor && !access?.enabled && await maybePluginEditView(c, {
      mode: 'edit',
      action: `/admin/pages/${pageId}`,
      backHref,
      language,
      pageType,
      page: pluginPageFromForm(form, { id: pageId, uuid: page.uuid, name, slug, pageType }, lect, page.timezone),
      versions: viewed.versions,
      errors,
    });
    if (pluginView) return pluginView;

    // Keep the editors the user picked in the form (not the stored row) so a
    // validation error doesn't silently revert their selection.
    const formEditors = access?.enabled ? page.editors : editorsFromForm(form);
    return renderPage(c, editorPage, {
      editorScripts: privateEditor ? [] : await pageEditorScripts(c, pageType),
      page: { ...page, name: hidden ? maskPrivateValue(name, 'name') : name, slug: hidden ? MASK : slug, lect: stringifyLect(lect), editors: formEditors },
      showLegacyEditors: !access?.enabled,
      canPublishPage: canPublish,
      canDeletePage: await userCan(c, 'content:delete'),
      editorUsers: await fetchEditorUsers(c.env.DB, formEditors),
      version: visibleVersion(data, viewed.lect),
      liveVersionId: data.liveVersionId,
      publicationStatus: data.publicationStatus,
      isPublished: data.isPublished,
      isLiveSynced: data.isLiveSynced,
      hold: data.hold,
      holdHref: data.hold && await userCan(c, 'records:hold') ? '/admin/holds' : '',
      parentPages: data.parentPages,
      tags: data.taxonomy.tags,
      taxonomies: data.taxonomy.taxonomies,
      selectedTagIds: data.selectedTagIds,
      errors,
      action: withNativeFlag(c, `/admin/pages/${pageId}`),
      backHref,
      defaultTimezone: defaultTimezone(c),
      t: await uiTranslator(c),
      rawLect: canRaw ? (form.has('lect_json') ? str(form.get('lect_json')) : page.lect ?? '') : undefined,
      structured: structuredEditorProps(config, language, lect, pageType, viewed.versions),
    }, viewSourceFor(c.env), 422);
  }

  const pageTypeVal = nullableStr(form.get('page_type')) ?? page.page_type ?? 'default';
  if (publishing && pageTypeVal !== (page.page_type ?? 'default')) {
    const submissionTypes = await publishing.submissionTypes(c.env);
    if (submissionTypes.has(pageTypeVal) || submissionTypes.has(page.page_type ?? '')) {
      return c.text('The type of a page cannot be changed from or to a submission type', 409);
    }
  }
  // A page grant authorizes content edits only. Reject the whole mutation
  // when a form tries to change the publication window.
  if (!canPublish && (['start', 'end', 'timezone'] as const).some(field =>
    form.has(field) && nullableStr(form.get(field)) !== (page[field] ?? null))) {
    return c.text('Forbidden', 403);
  }
  const startVal = !canPublish || (!publishing && !form.has('start')) ? page.start : nullableStr(form.get('start'));
  const endVal = !canPublish || (!publishing && !form.has('end')) ? page.end : nullableStr(form.get('end'));
  const timezoneVal = !canPublish || (!publishing && !form.has('timezone')) ? page.timezone : nullableStr(form.get('timezone'));
  const requestedParent = nullableStr(form.get('page_id'));
  if (requestedParent && !await requestPageAllowed(c, Number(requestedParent), 'read')) return c.notFound();
  if (requestedParent && await wouldLoop(c.env.DB, pageId, Number(requestedParent))) {
    return c.text('A page cannot be its own ancestor', 400);
  }
  const pageIdVal = requestedParent ?? (page.page_id && !await requestPageAllowed(c, page.page_id, 'read') ? page.page_id : null);
  const weightVal = num(form.get('weight'));
  const editorsVal = access?.enabled ? page.editors : editorsFromForm(form);
  const existing = lectForPage(config, pageTypeVal, page.lect);
  const posted = lectFromForm(config, pageTypeVal, existing, form, language);
  const lect = applyStructuredAction(
    config,
    canReveal ? posted : retainMaskedContacts(posted, existing),
    pageTypeVal,
    action,
    form,
  );
  const lectVal = stringifyLect(withDraftMetadata(lect, userIdFromContext(c)));

  if (!publicationWindow({ start: startVal, end: endVal, timezone: timezoneVal })) {
    return c.json({ error: 'invalid_publication_window' }, 422);
  }
  const uniqueSlug = await ensureUniqueDraftSlug(c.env.DB, slug, pageId);
  try {
    await saveDraftContent(c,{name,slug:uniqueSlug,weight:weightVal,start:startVal,end:endVal,timezone:timezoneVal,
      page_type:pageTypeVal,lect:lectVal,page_id:await resolveParentPageId(c.env.DB,pageIdVal),creator:page.creator,editors:editorsVal},form.getAll('tag_ids'),page,undefined,action || 'update');
  } catch (error) { return contentMutationUnavailable(c,error); }
  await coreExtensions().collaboration?.notify(c.env, pageId, 'saved');

  // Preserve where the editor returns to (e.g. a plugin dashboard) across saves,
  // so the back arrow / Cancel button still point there after a save reload.
  const returnToParam = backHref !== '/admin' ? `&return_to=${encodeURIComponent(backHref)}` : '';
  // Keep the built-in-editor override across the post-save reload.
  const nativeParam = preferNativeEditor(c) ? '&native=1' : '';

  const autoRepublish = publishing && action !== 'publish'
    && canPublish
    && await (coreExtensions().autoPublishesPageType?.(c.env, pageTypeVal) ?? false)
    && await publishing.isD1Live(c.env, page.uuid);

  // An auto-republish that was refused, or that no target took, must not report a publish that did not
  // happen — a regulated page saved here is updated in draft and nowhere else.
  let republishRefused = false;
  if (publishing && (action === 'publish' || autoRepublish)) {
    if (!await requestPageAllowed(c, pageId, 'write')) return c.notFound();
    const outcome = await publishing.publishPageToTargets(c.env, pageId, contextActor(c));
    if (!outcome) return c.notFound();
    republishRefused = !reachedTarget(outcome);
    if (!republishRefused) announcePageEvent(c, 'publish', { id: pageId, uuid: page.uuid, page_type: pageTypeVal, name, slug: uniqueSlug });
    if (action === 'publish') {
      return c.redirect(`/admin/pages/${pageId}/edit?language=${encodeURIComponent(language)}&${await notice(c, publishing.publishFlash(outcome))}${returnToParam}${nativeParam}`);
    }
  }

  if (!autoRepublish || republishRefused) announcePageEvent(c, 'update', { id: pageId, uuid: page.uuid, page_type: pageTypeVal, name, slug: uniqueSlug }, {durableEvidence:true});

  if (isStructuredEditorAction(action)) {
    return c.redirect(`/admin/pages/${pageId}/edit?language=${encodeURIComponent(language)}${returnToParam}${nativeParam}`);
  }

  const savedFlash = autoRepublish && !republishRefused
    ? 'Page updated and published successfully'
    : republishRefused
      ? 'Page updated, but not published'
      : 'Page updated successfully';
  return c.redirect(`/admin/pages/${pageId}/edit?language=${encodeURIComponent(language)}&${await notice(c, savedFlash)}${returnToParam}${nativeParam}`);
});
