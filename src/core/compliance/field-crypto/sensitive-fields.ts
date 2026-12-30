// ============================================================
// Which lect fields are sealed.
//
// Declared per page type, by the deployment (cmsConfig.sensitiveFields) or by
// a plugin for the types whose blueprint it owns (contentTypes.sensitiveFields).
// The deployment's declaration of a type wins over a plugin's. The database
// config layer cannot declare or remove one: what is encrypted is a reviewed
// code or manifest change, not an admin edit.
//
//   guest: {
//     publish: 'strip',
//     fields: {
//       name:  { class: 'pii', search: 'ngram', kind: 'name' },
//       email: { class: 'pii', search: 'exact+ngram', kind: 'email' },
//       'items[*].id_no': { class: 'spi', search: 'exact', kind: 'id' },
//       diagnosis: { class: 'phi' },
//     },
//   }
//
// Field keys are lect paths; `[*]` marks an item array. Fields starting with
// `_` are system fields (ids, pointers, blocks) and cannot be declared. SPI
// and PHI allow only exact search and are never published, whatever the type's
// mode.
// ============================================================

import { cmsConfig, type CmsConfig } from '../../../cms-config';
import type {
  SensitiveFieldClass, SensitiveFieldMap, SensitiveFieldRule, SensitiveKind, SensitivePublishMode, SensitiveSearch, SensitiveTypeDeclaration,
} from '../../../contracts/sensitive-fields';
import type { Env } from '../../../types';
import { coreExtensions } from '../../extensions';
import { isDataClass, publishable, strongestClass } from '../classification/model';
import { FieldCryptoError } from './keyring';

export type { SensitiveFieldClass, SensitiveFieldMap, SensitiveFieldRule, SensitiveTypeDeclaration };

const PAGE_TYPE = /^[a-z][a-z0-9_-]{0,63}$/;
const FIELD_PATH = /^[a-z][a-z0-9_]{0,63}(\[\*\])?(\.[a-z][a-z0-9_]{0,63}(\[\*\])?){0,3}$/;
const SEARCHES = new Set<SensitiveSearch>(['none', 'exact', 'ngram', 'exact+ngram']);
const KINDS = new Set<SensitiveKind>(['text', 'name', 'email', 'phone', 'id']);
const MAX_FIELDS = 64;

/** One spelling for comparing paths: `link__url` and `link.url` are the same field. */
export function dottedPath(path: string): string {
  return path.replaceAll('__', '.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(detail: string): never {
  throw new FieldCryptoError('sensitive_fields_invalid', `sensitiveFields: ${detail}`);
}

function isFieldClass(value: unknown): value is SensitiveFieldClass {
  return isDataClass(value) && value !== 'confidential';
}

function parseRule(path: string, value: unknown): SensitiveFieldRule {
  if (!FIELD_PATH.test(path) || path.endsWith('[*]')) invalid(`field "${path}" is not a lect field path`);
  if (!isRecord(value)) invalid(`field "${path}" must be an object`);
  const { class: dataClass, search = 'none', kind = 'text' } = value;
  if (!isFieldClass(dataClass)) invalid(`field "${path}" class must be pii, spi or phi`);
  if (!SEARCHES.has(search as SensitiveSearch)) invalid(`field "${path}" search is invalid`);
  if (!KINDS.has(kind as SensitiveKind)) invalid(`field "${path}" kind is invalid`);
  if (!publishable(dataClass) && search !== 'none' && search !== 'exact') invalid(`${dataClass.toUpperCase()} field "${path}" allows only exact search`);
  return { class: dataClass, search: search as SensitiveSearch, kind: kind as SensitiveKind };
}

/** Validates a declaration and fills defaults. Throws sensitive_fields_invalid. */
export function parseSensitiveFields(value: unknown): SensitiveFieldMap {
  if (value === undefined) return {};
  if (!isRecord(value)) invalid('must be an object keyed by page type');
  const parsed: SensitiveFieldMap = {};
  for (const [pageType, declaration] of Object.entries(value)) {
    if (!PAGE_TYPE.test(pageType)) invalid(`page type "${pageType}" is invalid`);
    if (!isRecord(declaration) || !isRecord(declaration.fields)) invalid(`page type "${pageType}" needs a fields object`);
    // H37. This host does not advertise personal-page-names. Never silently
    // discard a name label just because the declaration also has lect fields.
    if (Object.hasOwn(declaration, 'pageName')) invalid(`page type "${pageType}" requires personal-page-names`);
    const publish = declaration.publish ?? 'strip';
    if (publish !== 'strip' && publish !== 'ciphertext') invalid(`page type "${pageType}" publish must be strip or ciphertext`);
    const entries = Object.entries(declaration.fields);
    if (!entries.length || entries.length > MAX_FIELDS) invalid(`page type "${pageType}" must declare 1-${MAX_FIELDS} fields`);
    parsed[pageType] = {
      publish,
      fields: Object.fromEntries(entries.map(([path, rule]) => [path, parseRule(path, rule)])),
    };
  }
  return parsed;
}

/**
 * Effective declarations: the deployment's, then plugins' for types the
 * deployment does not declare. An invalid deployment declaration throws, so
 * nothing is written in the clear because of a typo.
 */
export async function resolveSensitiveFields(env: Env, config: CmsConfig = cmsConfig): Promise<SensitiveFieldMap> {
  const resolved = parseSensitiveFields(config.sensitiveFields);
  const contributed = await coreExtensions().sensitiveFields?.(env) ?? {};
  for (const [pageType, declaration] of Object.entries(contributed)) {
    if (!Object.hasOwn(resolved, pageType)) resolved[pageType] = declaration;
  }
  return resolved;
}

/** Legacy declarations cannot override the publication policy. */
export function fieldPublishMode(_declaration: SensitiveTypeDeclaration, _field: string): SensitivePublishMode {
  // Publish §12 forbids distributing ciphertext or page keys, including legacy declarations.
  return 'strip';
}

/** The strictest class among a type's sealed fields. */
export function strongestFieldClass(declaration: SensitiveTypeDeclaration): SensitiveFieldClass {
  return strongestClass(Object.values(declaration.fields).map((rule) => rule.class)) as SensitiveFieldClass;
}
