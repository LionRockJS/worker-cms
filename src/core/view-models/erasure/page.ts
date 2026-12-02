import { adminLayout } from '../../render/admin-layout';
import type { BaseTemplateProps } from '../../render/layout-types';
import { renderView } from '../../render/client-view';
import type { ErasureMatch } from '../../pages/sealed-erasure';

export interface ErasurePageProps {
  /** The value searched for; echoed back only in a POST response, never in a URL. */
  value: string;
  searched: boolean;
  matches: ErasureMatch[];
  /** A locale key for a refusal shown above the form. */
  error?: string;
  /** Outcome counts of the erasure just made, from the redirect. */
  outcome?: { erased: number; held: number; published: number };
}

export async function erasurePage(views: Fetcher, opts: BaseTemplateProps & ErasurePageProps): Promise<string> {
  const body = await renderView(views, '/templates/erasure.json', {
    searchAction: '/admin/erasure',
    eraseAction: '/admin/erasure/erase',
    value: opts.value,
    searched: opts.searched,
    hasMatches: opts.matches.length > 0,
    hasErasable: opts.matches.some((match) => !match.held),
    matches: opts.matches.map((match) => ({
      uuid: match.uuid,
      name: match.name,
      pageType: match.pageType,
      fields: match.fields.join(', '),
      trashed: match.trashed,
      held: match.held,
      href: match.trashed ? '' : `/admin/pages/${match.id}/read`,
    })),
    error: opts.error ?? '',
    hasError: !!opts.error,
    hasOutcome: !!opts.outcome,
    outcome: opts.outcome ?? { erased: 0, held: 0, published: 0 },
  });
  return adminLayout(views, opts, { title: 'Data erasure', body });
}
