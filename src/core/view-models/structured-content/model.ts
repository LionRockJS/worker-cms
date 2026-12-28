import type { CmsConfig } from '../../../cms-config';
import type { PageVersion } from '../../../types';
import type { BlueprintProps, FieldProps } from '../../pages/lect/blueprint';
import { getLectLocalizedValue, getLectPointer, getLectScalar } from '../../pages/lect/fields';
import { dottedPath } from '../../compliance/field-crypto/sensitive-fields';
import type { Lect, LectItem } from '../../pages/lect/model';
import { getLectBlocks, getLectItems } from '../../pages/lect/storage';
import { fieldId, fieldLabel, renderPageField, type PageFieldRenderModel } from './fields';

interface RenderedLectFields {
  settingsFields: PageFieldRenderModel[];
  contentFields: PageFieldRenderModel[];
  itemGroups: ItemGroupRenderModel[];
  hasSettings: boolean;
  hasContent: boolean;
}

export interface ItemGroupRenderModel {
  name: string;
  addAction: string;
  rows: Array<{
    label: string;
    weightInputName: string;
    weight: unknown;
    deleteAction: string;
    showDelete: boolean;
    settingsFields: PageFieldRenderModel[];
    contentFields: PageFieldRenderModel[];
    itemGroups: ItemGroupRenderModel[];
    hasSettings: boolean;
    hasContent: boolean;
  }>;
}

const implicitBlockAttributes: FieldProps[] = [
  { name: '_weight', type: 'number' },
  { name: '_name', type: 'text' },
];

const implicitItemAttributes: FieldProps[] = [
  { name: '_weight', type: 'number' },
];

export interface StructuredEditorRenderModel {
  languageOptions: Array<{ value: string; selected: boolean }>;
  hasSettings: boolean;
  hasContent: boolean;
  hasLanguageContent: boolean;
  settingsFields: PageFieldRenderModel[];
  contentFields: PageFieldRenderModel[];
  itemGroups: ItemGroupRenderModel[];
  blockOptions: Array<{ value: string }>;
  hasBlockOptions: boolean;
  hasBlocks: boolean;
  blocks: Array<{
    index: number;
    type: string;
    name: string;
    id: unknown;
    weight: number;
    weightInputName: string;
    weightInputId: string;
    deleteAction: string;
    hasSettings: boolean;
    hasContent: boolean;
    settingsFields: PageFieldRenderModel[];
    contentFields: PageFieldRenderModel[];
    itemGroups: ItemGroupRenderModel[];
  }>;
}

export interface StructuredEditorInput {
  config: CmsConfig;
  language: string;
  lect: Lect;
  blueprintProps: BlueprintProps;
  blockProps: Record<string, BlueprintProps>;
  blockNames: string[];
  versions: PageVersion[];
  /** Declared sensitive field paths (`email[*].email`) opened for this viewer. */
  sensitiveFields?: string[];
}

export function renderStructuredEditor(opts: StructuredEditorInput): StructuredEditorRenderModel {
  const { config, language, lect, blueprintProps, blockProps, blockNames } = opts;
  const sensitive = new Set((opts.sensitiveFields ?? []).map(dottedPath));
  const rootFields = renderLectFields('', lect, blueprintProps, language, config.defaultLanguage, { sensitive });
  const blocks = getLectBlocks(lect)
    .map((block, index) => ({ block, index }))
    .sort(
      (left, right) =>
        blockWeight(left.block, left.index) - blockWeight(right.block, right.index) || left.index - right.index,
    )
    .map(({ block, index }) => {
      const type = String(block._type || 'default');
      const blockWithDefaults = withImplicitBlockAttributes(block, type, index);
      const blockFields = renderLectFields(
        `#${index}`,
        blockWithDefaults,
        withImplicitBlockProps(blockProps[type] ?? blockProps.default),
        language,
        config.defaultLanguage,
        { omitWeight: true },
      );
      return {
        index,
        type,
        name: getLectScalar(blockWithDefaults, '_name') || type,
        id: blockWithDefaults._id ?? '',
        weight: blockWeight(blockWithDefaults, index),
        weightInputName: `#${index}@_weight`,
        weightInputId: fieldId(`#${index}@_weight`),
        deleteAction: `block-delete:${index}`,
        hasSettings: blockFields.hasSettings,
        hasContent: blockFields.hasContent,
        settingsFields: blockFields.settingsFields,
        contentFields: blockFields.contentFields,
        itemGroups: blockFields.itemGroups,
      };
    });

  return {
    languageOptions: config.languages.map((lang) => ({
      value: lang,
      selected: lang === language,
    })),
    hasSettings: rootFields.hasSettings,
    hasContent: rootFields.hasContent,
    hasLanguageContent: rootFields.hasContent || blocks.some((block) => block.hasContent),
    settingsFields: rootFields.settingsFields,
    contentFields: rootFields.contentFields,
    itemGroups: rootFields.itemGroups,
    blockOptions: blockNames.map((name) => ({ value: name })),
    hasBlockOptions: blockNames.length > 0,
    hasBlocks: blocks.length > 0,
    blocks,
  };
}

function withImplicitBlockProps(props: BlueprintProps): BlueprintProps {
  return {
    ...props,
    attributes: withImplicitAttributes(props.attributes, implicitBlockAttributes),
  };
}

function withImplicitItemProps(props: BlueprintProps): BlueprintProps {
  return {
    ...props,
    attributes: withImplicitAttributes(props.attributes, implicitItemAttributes),
  };
}

function withImplicitAttributes(attributes: FieldProps[], implicitAttributes: FieldProps[]): FieldProps[] {
  const merged = [...implicitAttributes];
  for (const field of attributes) {
    if (!merged.some((implicitField) => implicitField.name === field.name)) merged.push(field);
  }
  return merged;
}

function withImplicitBlockAttributes(block: Lect, type: string, index: number): Lect {
  return {
    ...block,
    _type: type,
    _name: block._name ?? '',
    _weight: block._weight ?? index,
  };
}

function blockWeight(block: Lect, fallback: number): number {
  const weight = Number(block._weight ?? fallback);
  return Number.isFinite(weight) ? weight : fallback;
}

function withImplicitItemAttributes(item: LectItem, index: number): LectItem {
  return {
    ...item,
    _weight: item._weight ?? index,
  };
}

function itemWeight(item: LectItem, fallback: number): number {
  const weight = Number(item._weight ?? fallback);
  return Number.isFinite(weight) ? weight : fallback;
}

function renderLectFields(
  prefix: string,
  lect: Lect | LectItem,
  props: BlueprintProps,
  language: string,
  defaultLanguage: string,
  options: { omitWeight?: boolean; sensitive?: ReadonlySet<string> } = {},
): RenderedLectFields {
  const isSensitive = (name: string) => !!options.sensitive?.has(declaredPath(prefix, name));
  const attributeFields = props.attributes
    .filter((field) => !options.omitWeight || field.name !== '_weight')
    .map((field) => renderPageField({
    prefix,
    field,
    kind: 'attribute',
    inputName: `${prefix}@${field.name}`,
    label: fieldLabel(field.name),
    value: getLectScalar(lect, field.name),
    language,
    defaultLanguage,
    lect,
    sensitive: isSensitive(field.name),
  }));
  const pointerFields = props.pointers.map((field) => renderPageField({
    prefix,
    field,
    kind: 'pointer',
    inputName: `${prefix}*${field.name}`,
    label: `${fieldLabel(field.name)} reference`,
    value: getLectPointer(lect, field.name),
    language,
    defaultLanguage,
    lect,
  }));
  const valueFields = props.fields.map((field) => renderPageField({
    prefix,
    field,
    kind: 'value',
    inputName: `${prefix}.${field.name}|${language}`,
    label: fieldLabel(field.name),
    value: getLectLocalizedValue(lect, field.name, language),
    placeholder: language === defaultLanguage ? '' : getLectLocalizedValue(lect, field.name, defaultLanguage),
    language,
    defaultLanguage,
    lect,
    sensitive: isSensitive(field.name),
  }));
  const itemGroups = props.items.map((item) => renderItemGroup(prefix, item, getLectItems(lect, item.name), language, defaultLanguage, options.sensitive));
  const settingsFields = [...attributeFields, ...pointerFields];

  return {
    settingsFields,
    contentFields: valueFields,
    itemGroups,
    hasSettings: settingsFields.length > 0,
    hasContent: valueFields.length > 0 || itemGroups.length > 0,
  };
}

function renderItemGroup(
  prefix: string,
  props: NonNullable<BlueprintProps['items'][number]>,
  items: LectItem[],
  language: string,
  defaultLanguage: string,
  sensitive?: ReadonlySet<string>,
): ItemGroupRenderModel {
  const rows = items.length
    ? items
        .map((item, index) => ({ item, index }))
        .sort((left, right) => itemWeight(left.item, left.index) - itemWeight(right.item, right.index) || left.index - right.index)
    : [];
  const blockMatch = prefix.match(/^#(\d+)/);
  const addAction = blockMatch ? `block-item-add:${blockMatch[1]}|${props.name}` : `item-add:${props.name}`;
  const groupProps = withImplicitItemProps({
    attributes: props.attributes,
    pointers: props.pointers,
    fields: props.fields,
    items: props.items ?? [],
  });
  return {
    name: props.name,
    addAction,
    rows: rows.map(({ item, index }, displayIndex) => {
      const itemPrefix = `${prefix}.${props.name}[${index}]`;
      const deleteAction = blockMatch
        ? `block-item-delete:${blockMatch[1]}|${props.name}|${index}`
        : `item-delete:${props.name}|${index}`;
      const itemWithDefaults = withImplicitItemAttributes(item, index);
      const itemFields = renderLectFields(
        itemPrefix,
        itemWithDefaults,
        groupProps,
        language,
        defaultLanguage,
        { omitWeight: true, sensitive },
      );
      const weightInputName = `${itemPrefix}@_weight`;
      return {
        label: `Item ${displayIndex + 1}`,
        weightInputName,
        weight: itemWithDefaults._weight,
        deleteAction,
        showDelete: rows.length > 1,
        settingsFields: itemFields.settingsFields,
        contentFields: itemFields.contentFields,
        itemGroups: itemFields.itemGroups,
        hasSettings: itemFields.hasSettings,
        hasContent: itemFields.hasContent,
      };
    }),
  };
}

/**
 * The declaration path of a root or item field: `.email[2]` + `email` is
 * `email[*].email`, and `link__url` is `link.url`. Block fields (`#0…`) never
 * match, since a declared path cannot start with `_blocks`.
 */
function declaredPath(prefix: string, name: string): string {
  const parent = prefix.replace(/^\./, '').replace(/\[\d+\]/g, '[*]');
  return dottedPath(parent ? `${parent}.${name}` : name);
}
