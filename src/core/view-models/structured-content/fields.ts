import type { FieldProps } from '../../pages/lect/blueprint';
import { getLectLocalizedValue, getLectScalar } from '../../pages/lect/fields';
import type { Lect, LectItem } from '../../pages/lect/model';

export interface PageFieldRenderModel {
  templatePath: string | null;
  inputName: string;
  label: string;
  value: string;
  type: string;
  placeholder: string;
  data: {
    field: {
      name: string;
      type: string;
      kind: 'attribute' | 'pointer' | 'value';
      prefix: string;
      inputName: string;
      id: string;
      label: string;
      value: string;
      placeholder: string;
      language: string;
      defaultLanguage: string;
      /** A declared sensitive field, opened for this viewer (client-render.js marks it). */
      sensitive: boolean;
    };
    values: Record<string, string>;
    names: Record<string, string>;
  };
}

export function renderPageField(opts: {
  prefix: string;
  field: FieldProps;
  kind: 'attribute' | 'pointer' | 'value';
  inputName: string;
  label: string;
  value: string;
  language: string;
  defaultLanguage: string;
  lect: Lect | LectItem;
  placeholder?: string;
  sensitive?: boolean;
}): PageFieldRenderModel {
  const templatePath = opts.field.renderer ? pageFieldTemplatePath(opts.field.renderer) : null;
  return {
    templatePath,
    inputName: opts.inputName,
    label: opts.label,
    value: opts.value,
    type: opts.field.type,
    placeholder: opts.placeholder ?? '',
    data: {
      field: {
        name: opts.field.name,
        type: opts.field.type,
        kind: opts.kind,
        prefix: opts.prefix,
        inputName: opts.inputName,
        id: fieldId(opts.inputName),
        label: opts.label,
        value: opts.value,
        placeholder: opts.placeholder ?? '',
        language: opts.language,
        defaultLanguage: opts.defaultLanguage,
        sensitive: opts.sensitive ?? false,
      },
      values: pageFieldValues(opts.lect, opts.field.name, opts.language, opts.defaultLanguage),
      names: pageFieldNames(opts.prefix, opts.field.name, opts.kind, opts.language),
    },
  };
}

function pageFieldTemplatePath(type: string): string | null {
  const trimmed = type.trim();
  if (!trimmed) return null;
  if (!trimmed.split('/').every((part) => /^[A-Za-z0-9_-]+$/.test(part))) return null;
  const typedPath = trimmed.includes('/') ? trimmed : `${trimmed}/basic`;
  return `/snippets/pagefield/${typedPath}.liquid`;
}

function pageFieldValues(lect: Lect | LectItem, name: string, language: string, defaultLanguage: string): Record<string, string> {
  return {
    value: getLectLocalizedValue(lect, name, language, defaultLanguage) || getLectScalar(lect, name),
    label: getLectLocalizedValue(lect, `${name}__label`, language, defaultLanguage),
    url: getLectLocalizedValue(lect, `${name}__url`, language, defaultLanguage),
    start: getLectLocalizedValue(lect, `${name}__start`, language, defaultLanguage),
    end: getLectLocalizedValue(lect, `${name}__end`, language, defaultLanguage),
    timezone: getLectLocalizedValue(lect, `${name}__timezone`, language, defaultLanguage),
  };
}

function pageFieldNames(prefix: string, name: string, kind: 'attribute' | 'pointer' | 'value', language: string): Record<string, string> {
  if (kind === 'attribute') return { value: `${prefix}@${name}` };
  if (kind === 'pointer') return { value: `${prefix}*${name}` };
  return {
    value: `${prefix}.${name}|${language}`,
    label: `${prefix}.${name}__label|${language}`,
    url: `${prefix}.${name}__url|${language}`,
    start: `${prefix}.${name}__start|${language}`,
    end: `${prefix}.${name}__end|${language}`,
    timezone: `${prefix}.${name}__timezone|${language}`,
  };
}

export function fieldId(name: string): string {
  return `field_${Array.from(name)
    .map((char) => (/^[A-Za-z0-9_-]$/.test(char) ? char : `_${char.charCodeAt(0).toString(16)}_`))
    .join('')}`;
}

export function fieldLabel(name: string): string {
  return name.replace(/__/g, '.').replace(/_/g, ' ').trim();
}
