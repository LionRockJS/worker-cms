// A pointer in a draft holds the uuid of a page, or its id in the drafts when a
// plugin or an old version wrote it. That id means nothing in another database,
// so the published copy gets the uuid (docs/cms-publish-protocol.md, 4).

import { pageNames, type PageNames } from '../../db/uuid-refs';

type StoredLect = string | null | undefined;

function eachPointer(value: unknown, visit: (pointers: Record<string, unknown>, key: string) => void): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value)) {
    if (key !== '_pointers') eachPointer(entry, visit);
    else for (const name of Object.keys(entry ?? {})) visit(entry, name);
  }
}

/** The stored JSON as it is, so that only pointers are changed in it. */
function parsePointers(lect: StoredLect): unknown {
  if (!lect?.includes('"_pointers"')) return null;
  try { return JSON.parse(lect); } catch { return null; }
}

/** The uuids behind the draft ids that the pointers of these lects hold. */
export async function pointerNames(db: D1DatabaseClient, lects: StoredLect[]): Promise<PageNames> {
  const ids = new Set<string>();
  for (const lect of lects) {
    eachPointer(parsePointers(lect), (pointers, key) => {
      if (/^\d+$/.test(String(pointers[key]))) ids.add(String(pointers[key]));
    });
  }
  return pageNames(db, [...ids]);
}

/** The lect with uuids in its pointers. An id that names no page stays, and a
 *  lect without ids comes back as it was. */
export function pointersToUuids(lect: string | null, names: PageNames): string | null {
  const parsed = names.size ? parsePointers(lect) : null;
  let changed = false;
  eachPointer(parsed, (pointers, key) => {
    const uuid = names.get(String(pointers[key]));
    if (!uuid) return;
    pointers[key] = uuid;
    changed = true;
  });
  return changed ? JSON.stringify(parsed) : lect;
}
