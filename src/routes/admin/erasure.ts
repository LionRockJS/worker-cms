// ============================================================
// Data erasure: find a person's pages by a value in an encrypted field, then
// destroy those pages' keys (src/core/pages/sealed-erasure.ts).
//
// The searched value travels only in POST bodies, never in a URL, so it does
// not reach browser history or request logs. Erasing needs `pii:erase`, and
// `pii:reveal` too, because the match list shows which pages hold the value.
// ============================================================

import { Hono } from 'hono';
import { requirePermission } from '../../core/auth/access/guards';
import { requireAdminFormToken } from '../../core/http/admin-form-token';
import { userCan } from '../../core/auth/access/permissions';
import { recordPageReads } from '../../core/compliance/audit/access-log';
import { eraseSealedPages, findErasureMatches } from '../../core/pages/sealed-erasure';
import { renderPage } from '../../core/render/chrome';
import { erasurePage, type ErasurePageProps } from '../../core/view-models/erasure/page';
import type { AppContext } from '../../core/http/context';
import type { Env, Variables } from '../../types';

export const erasureRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

const CONFIRMATION = 'ERASE';
const count = (value: string | undefined) => Math.max(0, parseInt(value ?? '', 10) || 0);

function render(c: AppContext, props: Partial<ErasurePageProps>) {
  return renderPage(c, erasurePage, { value: '', searched: false, matches: [], ...props });
}

/** Runs the search the page shows, recording the matches as page reads. */
async function search(c: AppContext, value: string) {
  const matches = value ? await findErasureMatches(c.env, value) : [];
  if (matches.length) recordPageReads('page.erasure-search', matches.map((match) => ({ id: match.id, uuid: match.uuid, page_type: match.pageType })));
  return matches;
}

erasureRoutes.get('/erasure', requirePermission('pii:erase'), async (c) => {
  const query = c.req.query();
  const outcome = 'erased' in query ? { erased: count(query.erased), held: count(query.held), published: count(query.published) } : undefined;
  return render(c, { outcome });
});

erasureRoutes.post('/erasure', requirePermission('pii:erase'), requireAdminFormToken, async (c) => {
  if (!await userCan(c, 'pii:reveal')) return render(c, { error: 'erasure.reveal_required' });
  const value = String((await c.req.formData()).get('value') ?? '').trim().slice(0, 500);
  return render(c, { value, searched: !!value, matches: await search(c, value) });
});

erasureRoutes.post('/erasure/erase', requirePermission('pii:erase'), requireAdminFormToken, async (c) => {
  if (!await userCan(c, 'pii:reveal')) return render(c, { error: 'erasure.reveal_required' });
  const form = await c.req.formData();
  const value = String(form.get('value') ?? '').trim().slice(0, 500);
  const uuids = form.getAll('uuid').map(String).filter(Boolean);
  const refusal = String(form.get('confirm') ?? '').trim() !== CONFIRMATION ? 'erasure.confirm_required'
    : !uuids.length ? 'erasure.none_selected' : '';
  if (refusal) return render(c, { value, searched: !!value, matches: await search(c, value), error: refusal });
  const outcome = await eraseSealedPages(c, value, uuids);
  return c.redirect(`/admin/erasure?erased=${outcome.erased}&held=${outcome.refusedHeld}&published=${outcome.publishedCopies}`);
});
