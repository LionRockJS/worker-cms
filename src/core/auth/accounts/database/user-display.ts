import { recordTableReads } from '../../../compliance/audit/access-log';

/** Avatar URL for the signed-in user — replaces the avatar lookup duplicated across handlers. */
export async function fetchUserAvatar(db: D1DatabaseClient, userId: number): Promise<string | null> {
  const row = await db.prepare('SELECT avatar_url FROM users WHERE id = ?')
    .bind(userId)
    .first<{ avatar_url: string | null }>();
  return row?.avatar_url ?? null;
}

/** Display name for a user id (e.g. the page's `_modifier`); null when missing or unknown. */
export async function fetchUserName(db: D1DatabaseClient, userId: number | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const row = await db.prepare('SELECT name, email FROM users WHERE id = ?')
    .bind(userId)
    .first<{ name: string | null; email: string | null }>();
  if (!row) return null;
  recordTableReads('user.display', 'users', [userId]);
  return row.name?.trim() || row.email || null;
}

/**
 * Resolves a page's comma-separated `editors` id string to display chips for
 * the editors combobox. Ids without a matching user keep the raw id as their
 * label so they remain visible and removable.
 */
export async function fetchEditorUsers(
  db: D1DatabaseClient,
  editors: string | null | undefined,
): Promise<Array<{ id: number; name: string }>> {
  const ids = Array.from(new Set(
    (editors ?? '')
      .split(',')
      .map((id) => parseInt(id.trim(), 10))
      .filter((id) => Number.isFinite(id) && id > 0),
  ));
  if (!ids.length) return [];

  const rows = await db.prepare(
    `SELECT id, name, email FROM users WHERE id IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(...ids)
    .all<{ id: number; name: string | null; email: string | null }>();
  recordTableReads('user.display', 'users', rows.results.map(row => row.id));
  const names = new Map(rows.results.map((row) => [row.id, row.name?.trim() || row.email || '']));
  return ids.map((id) => ({ id, name: names.get(id) || `#${id}` }));
}
