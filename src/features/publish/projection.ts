// ============================================================
// Publish-time lect projection (data minimization).
//
// Plugins declare per-page-type rules in their manifest
// (contentTypes.publishLect); buildSnapshot applies them so fields no
// published-side consumer needs — PII, operational history, secrets — never
// reach the published DB or any other publish target. The SAME projection
// must be applied to the draft side wherever draft and live lects are
// compared (dashboard drift badges, the editor's live-version marker),
// otherwise projected types would show as permanently "modified since
// publish".
// ============================================================

import type { Env } from '../../types';
import { coreExtensions } from '../../core/extensions';
import { dropField } from '../../core/pages/lect/groups';
import { safeParseLect, stringifyLect } from '../../core/pages/lect/storage';
import { LectFieldCrypto } from '../../core/compliance/field-crypto/lect-fields';
import { parsePublishKek } from '../../core/compliance/field-crypto/keyring';

/** What survives publication for a page type: an allow-list, a deny-list, or
 *  neither (the whole lect is published). */
import type { PublishLectRule } from '../../contracts/publish';

export type PublishLectRules = Record<string, PublishLectRule | null>;

/**
 * Effective projection rules by page type. A rule is honored only when the
 * declaring plugin also owns the type's blueprint, so a plugin cannot thin
 * out pages it doesn't own. First declaration wins on (unexpected) overlap.
 * Null marks a type whose rule is not known: its pages must not be published.
 */
export async function publishLectRules(env: Env): Promise<PublishLectRules> {
  return await coreExtensions().lectRules?.(env) ?? {};
}

/**
 * Draft-side projector for live-vs-draft comparisons (dashboard drift badges,
 * editor live-version marker). Returns what the page's lect WOULD look like
 * once published, so it compares equal to the live copy.
 */
export async function draftLectProjector(
  env: Env,
): Promise<(page: { page_type?: string | null; lect?: string | null }) => string | null> {
  // Only compared, never published, so an unknown rule reads as none.
  const known = Object.entries(await publishLectRules(env)).filter(([, rule]) => rule);
  return publishProjector(env, sealedFields(env), Object.fromEntries(known));
}

/** Sealed-field declarations resolved at most once, shared by one publish
 *  operation's projection and key copy (each resolve reads the plugin registry). */
export type SealedFields = () => Promise<LectFieldCrypto>;

export function sealedFields(env: Env): SealedFields {
  let resolved: Promise<LectFieldCrypto> | undefined;
  return () => resolved ??= LectFieldCrypto.forEnv(env);
}

/**
 * Everything publication does to a lect: the owning plugin's keep/drop rule,
 * then the host's sealed-field rule — declared fields are stripped unless the
 * type publishes ciphertext, and PHI is always stripped. The host rule runs
 * last, so no plugin rule can bring a stripped field back.
 * Throws for a page whose rule is not known, rather than publish it whole.
 */
export async function publishProjector(
  env: Env,
  fields: SealedFields = sealedFields(env),
  known?: PublishLectRules,
): Promise<(page: { page_type?: string | null; lect?: string | null }) => string | null> {
  const [rules, crypto] = await Promise.all([known ?? publishLectRules(env), fields()]);
  return (page) => {
    const rule = rules[page.page_type ?? ''];
    if (rule === null) throw new Error('Publishing rules are not known for this page type');
    return crypto.projectForPublish(page.page_type ?? null, projectLect(page.lect ?? null, rule));
  };
}

/**
 * Wrapped page keys the published database needs: those of pages whose type
 * publishes ciphertext, re-wrapped under PII_PUBLISH_KEK. Every listed page
 * gets an entry (empty for the rest), so a writer can replace what was there.
 * Null when no page type declares sealed fields: the published database is
 * then left exactly as before, and need not have the keys table.
 * Throws when ciphertext is due and the publish root is missing.
 */
export async function publishedPageKeys(
  env: Env,
  pages: Array<{ uuid: string; page_type: string | null }>,
  sealed: SealedFields = sealedFields(env),
): Promise<Map<string, Array<{ version: number; wrapped_dek: string }>> | null> {
  const fields = await sealed();
  if (!fields.hasDeclarations) return null;
  const keys = new Map(pages.map((page) => [page.uuid, [] as Array<{ version: number; wrapped_dek: string }>]));
  const ciphertext = pages.filter((page) => fields.publishesCiphertext(page.page_type)).map((page) => page.uuid);
  if (!ciphertext.length) return keys;
  for (const row of await fields.keys.exportForPublish(ciphertext, parsePublishKek(env.PII_PUBLISH_KEK))) {
    keys.get(row.page_uuid)?.push({ version: row.version, wrapped_dek: row.wrapped_dek });
  }
  return keys;
}

/**
 * Applies one rule to a stored lect string. Without a rule (or with an empty
 * lect) the input is returned byte-identical, so non-projected types keep
 * exact string equality with their live copy. A rule for `link` covers the
 * whole group: `link__url` and `link.url`. Structural `_`-prefixed keys
 * (`_type`, `_pointers`, draft metadata) always survive `keep` mode.
 */
export function projectLect(lect: string | null, rule: PublishLectRule | undefined): string | null {
  if (!rule || !lect) return lect;
  const keep = rule.keep;
  const drop = rule.drop;
  if (!keep && !drop?.length) return lect;

  const parsed = safeParseLect(lect);
  if (keep) {
    const allowed = new Set(keep);
    for (const key of Object.keys(parsed)) {
      if (!['_type', '_pointers', '_draft'].includes(key) && !allowed.has(key) && !allowed.has(key.split('__')[0])) delete parsed[key];
    }
  } else if (drop?.length) {
    for (const key of drop) dropField(parsed, key);
  }
  return stringifyLect(parsed);
}
