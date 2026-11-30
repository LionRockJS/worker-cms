import type { SensitiveFieldsDeclaration } from './contracts/sensitive-fields';

export type BlueprintEntry = string | Record<string, BlueprintEntry[]>;

export interface CmsConfig {
  defaultLanguage: string;
  languages: string[];
  blueprint: Record<string, BlueprintEntry[]>;
  blocks: Record<string, BlueprintEntry[]>;
  blockLists: Record<string, string[]>;
  taxonomies: Record<string, string>;
  taxonomyLists: Record<string, string[]>;
  /** Lect fields sealed at rest, per page type (core/compliance/field-crypto/sensitive-fields.ts). */
  sensitiveFields?: SensitiveFieldsDeclaration;
}

export const cmsConfig: CmsConfig = {
  defaultLanguage: 'mis',
  languages: ['mis', 'en', 'zh-hant', 'zh-hans'],
  blueprint: {
    default: ['@date:date', 'name:text', 'body:richtext/md', 'link:link', { items: ['name'] }],
  },
  blocks: {
    default: ['@date', 'name', 'body:richtext/md', 'link__label', 'link__url', { items: ['name'] }],
    label: ['@key:text','subject'],
    logos: ['label', { pictures: ['url'] }],
    paragraphs: ['subject:text', 'body:textarea', 'picture:picture', 'caption:text', 'description:textarea'],
  },
  blockLists: {
    default: ['default', 'label', 'logos', 'paragraphs'],
  },
  taxonomies: {
    years: 'Years',
    categories: 'Categories',
    topics: 'Topics',
    collections: 'Collections',
  },
  taxonomyLists: {
    default: ['years', 'categories', 'topics', 'collections'],
  },
};
