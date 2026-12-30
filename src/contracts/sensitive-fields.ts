// Sealed-field declarations, shared by config, plugin manifests and core.
// Validation and resolution live in core/compliance/field-crypto/sensitive-fields.ts.

import type { DataClass } from '../types';

/** Fields are sealed as personal data; `confidential` classifies containers only. */
export type SensitiveFieldClass = Exclude<DataClass, 'confidential'>;
export type SensitiveSearch = 'none' | 'exact' | 'ngram' | 'exact+ngram';
export type SensitiveKind = 'text' | 'name' | 'email' | 'phone' | 'id';
export type SensitivePublishMode = 'strip' | 'ciphertext';

export interface SensitiveFieldRule {
  class: SensitiveFieldClass;
  search: SensitiveSearch;
  kind: SensitiveKind;
}

export interface SensitiveTypeDeclaration {
  publish: SensitivePublishMode;
  fields: Record<string, SensitiveFieldRule>;
}

/** Validated declarations with defaults filled, keyed by page type. */
export type SensitiveFieldMap = Record<string, SensitiveTypeDeclaration>;

/** The declaration as written in config or a manifest, before defaults. */
export type SensitiveFieldsDeclaration = Record<string, {
  publish?: SensitivePublishMode;
  fields: Record<string, { class: SensitiveFieldClass; search?: SensitiveSearch; kind?: SensitiveKind }>;
}>;
