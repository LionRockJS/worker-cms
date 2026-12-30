import { notice } from '../../../core/http/notice';
import { requestPageAllowed } from '../../../core/auth/access/page-access';
import { Hono } from 'hono';
import { announcePageEvent } from '../../../core/pages/events';
import type { Env, Variables } from '../../../types';
import { requirePermission } from '../../../core/auth/access/guards';
import { contextActor } from '../../../core/compliance/audit/envelope';
import { pageIdParam } from '../../../core/db/uuid-refs';
import { publication, requireTrashLifecycle } from '../../../features/services';

export const pageLifecycleRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

// ── Delete page → move to TRASH (soft-delete) ────────────────────────────────

pageLifecycleRoutes.post('/pages/:id/delete', requirePermission('content:delete'), async (c) => {
  const pageId = await pageIdParam(c);

  if (!await requestPageAllowed(c, pageId, 'write', true)) return c.notFound();

  // Commit the local transfer and exact receipt before external withdrawal.
  const result = await requireTrashLifecycle().mutatePageLifecycle(c.env,c.get('user'),'trash',{ids:[pageId]},{request:c});
  const page=result.pages[0];
  if (!page) return c.notFound();

  // Unpublish from every publish target now that the draft copy is gone.
  const withdrawal = await publication()?.dispatchReservedWithdrawals(c.env, [page], contextActor(c));

  announcePageEvent(c, 'delete', {
    id: page.id,
    uuid: page.uuid,
    name: page.name,
    slug: page.slug,
    page_type: page.page_type,
  },{durableEvidence:true});

  return c.redirect(`/admin?${await notice(c, withdrawal?.failures.length ? 'Page moved to trash. Withdrawal pending.' : 'Page moved to trash')}`);
});
