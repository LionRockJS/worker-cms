import type { Env } from '../../types';
import type { PublishedTag, PublishSnapshot } from '../../contracts/publish';

type Shape = string | [Shape] | ['nullable', Shape] | { [field: string]: Shape };
type Scope = 'page' | 'taxonomy';
type Approval = { destination: string; scope: Scope; key: string; shape: Shape };
type ApprovalRow = { version: number; rules: string; approved_by: number };

const scalarShapes = new Set(['string', 'number', 'boolean', 'null']);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9:_-]{0,159}$/i.test(value);

function isShape(value: unknown, depth = 0): value is Shape {
  if (depth > 12) return false;
  if (typeof value === 'string') return scalarShapes.has(value);
  if (Array.isArray(value)) return (value.length === 1 && isShape(value[0], depth + 1))
    || (value.length === 2 && value[0] === 'nullable' && isShape(value[1], depth + 1));
  return record(value) && Object.entries(value).every(([key, field]) =>
    key.length > 0 && key.length <= 128 && isShape(field, depth + 1));
}

export function parsePublicationApprovals(value: unknown): Approval[] | null {
  if (!Array.isArray(value) || value.length > 128) return null;
  const keys = new Set<string>();
  for (const row of value) {
    if (!record(row) || Object.keys(row).length !== 4 || !identifier(row.destination) || !identifier(row.key) ||
        (row.scope !== 'page' && row.scope !== 'taxonomy') || !record(row.shape) || !isShape(row.shape)) return null;
    const key = JSON.stringify([row.destination, row.scope, row.key]);
    if (keys.has(key)) return null;
    keys.add(key);
  }
  return value as Approval[];
}

function matches(value: unknown, shape: Shape): boolean {
  if (typeof shape === 'string') {
    if (value === null) return shape === 'null';
    if (typeof value === 'number' && !Number.isFinite(value)) return false;
    return shape === typeof value;
  }
  if (Array.isArray(shape)) {
    if (shape.length === 2) return value === null || matches(value, shape[1]);
    return Array.isArray(value) && value.every(item => matches(item, shape[0]));
  }
  return record(value) && Object.entries(value).every(([key, item]) =>
    Object.hasOwn(shape, key) && matches(item, shape[key]));
}

export function latestPublicationApproval(env: Env) {
  return env.DB.prepare('SELECT version, rules, approved_by FROM publication_approvals ORDER BY version DESC LIMIT 1')
    .first<ApprovalRow>();
}

/** Validates the actual outbound snapshot, including decoded lect, all
 * metadata and links. The ordinary unconfigured profile retains its contract. */
export async function requirePublicationApproval(
  env: Env, destination: string | undefined, operation: Scope, tags: PublishedTag[], snapshots?: PublishSnapshot[],
): Promise<number | undefined> {
  if (env.PUBLISH_APPROVALS_REQUIRED === undefined || env.PUBLISH_APPROVALS_REQUIRED === 'false') return undefined;
  if (env.PUBLISH_APPROVALS_REQUIRED !== 'true') throw new Error('Invalid publication approval configuration');
  if (!destination) throw new Error('Publication destination identity unavailable');
  const current = await latestPublicationApproval(env);
  const rules = current && parsePublicationApprovals(JSON.parse(current.rules));
  if (!rules || !current) throw new Error('Publication approval unavailable');
  const approved = (scope: Scope, key: string, payload: unknown) => {
    const rule = rules.find(rule => rule.destination === destination && rule.scope === scope && rule.key === key);
    if (!rule || !matches(payload, rule.shape)) throw new Error('Publication schema or destination not approved');
  };
  const withDecodedLect = <T extends { lect: string | null }>(row: T) =>
    ({ ...row, lect: row.lect === null ? null : JSON.parse(row.lect) as unknown });

  if (operation === 'page') {
    if (!snapshots?.length) throw new Error('Publication snapshot unavailable');
    for (const { page, tags: links, tagCatalogue, publishedAt } of snapshots) {
      const ids = new Set(tagCatalogue.map(tag => tag.id));
      if (links.some(link => !ids.has(link.tag_id))) throw new Error('Publication tag provenance unavailable');
      approved('page', page.page_type ?? 'default', { page: withDecodedLect(page), tags: links, publishedAt });
    }
  }
  for (const tag of tags) approved('taxonomy', tag.taxonomy_slug ?? 'default', withDecodedLect(tag));
  return current.version;
}
