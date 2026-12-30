import { publicationWindow } from '../../core/pages/publication-window';
import type { Env, Page, PageVersion } from '../../types';
import type { PagePublicationStatus } from '../../contracts/publish';
import type { AuditActor } from '../../core/compliance/audit/types';
import type { EditorPublicationState } from '../publication';
import type { PageNames } from '../../core/db/uuid-refs';
import { safeParseLect, stringifyLect } from '../../core/pages/lect/storage';
import { getLiveLect, listLiveByTypes, liveMapForDraftPages } from './index';
import { pointerNames, pointersToUuids } from '../../core/pages/lect/pointers';
import { draftLectProjector } from './projection';

/** Pointers are compared by uuid: a draft can hold ids, and so can a copy that
 *  was published before the CMS replaced them. */
function lectsMatch(left: string | null | undefined, right: string | null | undefined, names: PageNames): boolean {
  if ((left ?? '') === (right ?? '')) return true;
  const form = (lect: string | null | undefined) => stringifyLect(safeParseLect(pointersToUuids(lect ?? null, names)));
  return form(left) === form(right);
}

type PageScheduleFields = {
  start?: string | null;
  end?: string | null;
  timezone?: string | null;
};

type LiveStatusPage = {
  weight: number;
  lect: string | null | undefined;
} & PageScheduleFields;

export function publicationStatusForPage(
  page: PageScheduleFields,
  isPublished: boolean,
  now = new Date(),
): PagePublicationStatus {
  if (!isPublished) return 'draft';
  const window = publicationWindow(page);
  if (!window) return 'invalid';
  const { start, end } = window;
  if (end && end.getTime() <= now.getTime()) return 'ended';
  if (start && start.getTime() > now.getTime()) return 'scheduled';
  return 'live';
}

export function withLiveStatus<T extends { uuid: string; weight: number; lect: string | null | undefined } & PageScheduleFields>(
  pages: T[],
  liveMap: ReadonlyMap<string, LiveStatusPage>,
  // Publish-time lect projection. The live copy is
  // projected, so the draft must be projected the same way before diffing or
  // projected types would show permanent lect drift.
  projectDraftLect: (page: T) => string | null | undefined = (page) => page.lect,
  now = new Date(),
  /** The pages that the pointers of both sides name (pointerNames). */
  names: PageNames = new Map(),
) {
  return pages.map((page) => {
    const livePage = liveMap.get(page.uuid);
    const liveHasSchedule = !!livePage && (
      livePage.start !== undefined
      || livePage.end !== undefined
      || livePage.timezone !== undefined
    );
    const schedulePage = liveHasSchedule ? livePage : page;
    return {
      ...page,
      isPublished: !!livePage,
      publicationStatus: publicationStatusForPage(schedulePage, !!livePage, now),
      liveWeight: livePage?.weight,
      hasLiveWeightDrift: !!livePage && livePage.weight !== page.weight,
      hasLiveLectDrift: !!livePage && !lectsMatch(livePage.lect, projectDraftLect(page), names),
    };
  });
}

/** The pages named by the pointers of the pages that are live, on both sides. */
export function livePointerNames(env: Env, pages: Pick<Page, 'uuid' | 'lect'>[], liveMap: ReadonlyMap<string, LiveStatusPage>): Promise<PageNames> {
  return pointerNames(env.DB, pages.flatMap((page) => {
    const live = liveMap.get(page.uuid);
    return live ? [page.lect, live.lect] : [];
  }));
}

/** Compare only the drafts on the current results page. */
export async function annotateDraftPages(env: Env, pages: Page[], now = new Date()) {
  const [liveMap, projectDraft] = await Promise.all([
    liveMapForDraftPages(env, pages),
    draftLectProjector(env),
  ]);
  return withLiveStatus(pages, liveMap, projectDraft, now, await livePointerNames(env, pages, liveMap));
}

export async function editorPublicationState(
  env: Env,
  page: Page,
  versions: PromiseLike<{ results: PageVersion[] }>,
): Promise<EditorPublicationState> {
  const [liveLect, projectDraft, history] = await Promise.all([
    getLiveLect(env, page.uuid),
    draftLectProjector(env),
    versions,
  ]);
  const isPublished = liveLect !== null;
  const names = isPublished
    ? await pointerNames(env.DB, [liveLect, page.lect, ...history.results.map((version) => version.lect)]) : new Map();
  // Both current and historical drafts need the same projection as the live copy.
  return {
    isPublished,
    publicationStatus: publicationStatusForPage(page, isPublished),
    liveVersionId: isPublished ? history.results.find(
      candidate => lectsMatch(projectDraft({ page_type: page.page_type, lect: candidate.lect }), liveLect, names),
    )?.id : undefined,
    isLiveSynced: isPublished && lectsMatch(projectDraft(page), liveLect, names),
  };
}

/** Filter the draft selection against the current live status. */
export async function filterDraftIdsByStatus(
  env: Env,
  pages: Page[],
  pageTypes: string[],
  status: PagePublicationStatus,
  actor?: AuditActor,
): Promise<number[]> {
  const livePages = await listLiveByTypes(env, pageTypes, actor);
  const liveMap = new Map(livePages.map(page => [page.uuid, page]));
  return pages.filter(page => {
    const live = liveMap.get(page.uuid);
    return publicationStatusForPage(live ?? page, !!live) === status;
  }).map(page => page.id);
}
