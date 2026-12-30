import type { BlueprintEntry } from '../../../cms-config';
import { isSafeObjectKey, setLocalizedValue, setPointerValue, setScalarPath } from './fields';
import { defaultLect, defaultLectItem, type Lect, type LectItem } from './model';

export interface FieldProps {
  name: string;
  type: string;
  renderer?: string;
}

export interface ItemProps {
  name: string;
  attributes: FieldProps[];
  pointers: FieldProps[];
  fields: FieldProps[];
  items?: ItemProps[];
}

export interface BlueprintProps {
  attributes: FieldProps[];
  pointers: FieldProps[];
  fields: FieldProps[];
  items: ItemProps[];
}

export function getBlueprintProps(configBlueprint: BlueprintEntry[]): BlueprintProps {
  const attributes: FieldProps[] = [];
  const pointers: FieldProps[] = [];
  const fields: FieldProps[] = [];
  const items: ItemProps[] = [];

  for (const entry of configBlueprint) {
    if (typeof entry === 'string') {
      if (entry.startsWith('@')) attributes.push(getProps(entry, '@'));
      else if (entry.startsWith('*')) pointers.push(getPointerProps(entry));
      else fields.push(getProps(entry));
      continue;
    }

    for (const [name, definitions] of Object.entries(entry)) {
      if (!isSafeObjectKey(name)) continue;
      items.push(getItemProps(name, definitions));
    }
  }

  return { attributes, pointers, fields, items };
}

export function blueprintToLect(
  pageType: string,
  blueprints: Record<string, BlueprintEntry[]>,
  defaultLanguage: string,
): Lect {
  const lect = defaultLect();
  lect._type = pageType;

  const blueprint = blueprints[pageType] ?? blueprints.default;
  if (!blueprint) return lect;

  for (const entry of blueprint) {
    if (typeof entry === 'string') {
      if (entry.startsWith('@')) {
        setScalarPath(lect, fieldName(entry, '@'), '');
      } else if (entry.startsWith('*')) {
        setPointerValue(lect, fieldName(entry, '*'), '');
      } else {
        setLocalizedValue(lect, fieldName(entry), defaultLanguage, '');
      }
      continue;
    }

    for (const name of Object.keys(entry)) {
      if (!isSafeObjectKey(name)) continue;
      lect[name] = [];
    }
  }

  return lect;
}

export function blockToLect(
  blockType: string,
  blocks: Record<string, BlueprintEntry[]>,
  defaultLanguage: string,
): Lect {
  const lect = blueprintToLect(blockType, blocks, defaultLanguage);
  lect._type = blockType;
  lect._name = '';
  lect._id = crypto.randomUUID();
  lect._weight = 0;
  return lect;
}

function getProps(rawKey: string, prefix = ''): FieldProps {
  const keyParts = rawKey.split(':');
  return {
    name: fieldName(keyParts[0], prefix),
    type: keyParts[1] || 'text',
    renderer: keyParts[1],
  };
}

function getPointerProps(rawKey: string): FieldProps {
  const keyParts = rawKey.split(':');
  const defaultType = /[.@]/.test(keyParts[0]) ? 'text' : 'page/basic';
  return {
    name: fieldName(keyParts[0], '*'),
    type: keyParts[1] || defaultType,
    renderer: keyParts[1] || defaultType,
  };
}

function getItemProps(name: string, definitions: BlueprintEntry[]): ItemProps {
  const attributes: FieldProps[] = [];
  const pointers: FieldProps[] = [];
  const fields: FieldProps[] = [];
  const items: ItemProps[] = [];

  for (const definition of definitions) {
    if (typeof definition === 'string') {
      if (definition.startsWith('@')) attributes.push(getProps(definition, '@'));
      else if (definition.startsWith('*')) pointers.push(getPointerProps(definition));
      else fields.push(getProps(definition));
      continue;
    }
    for (const [nestedName, nestedDefinitions] of Object.entries(definition)) {
      if (!isSafeObjectKey(nestedName)) continue;
      items.push(getItemProps(nestedName, nestedDefinitions));
    }
  }

  return {
    name,
    attributes,
    pointers,
    fields,
    items: items.length ? items : undefined,
  };
}

export function newBlueprintItem(blueprint: BlueprintEntry[], name: string, defaultLanguage: string): LectItem {
  const group = blueprint.find(entry => typeof entry !== 'string' && Object.hasOwn(entry, name));
  const definitions = group && typeof group !== 'string' ? group[name] : [];
  const item = defaultLectItem();
  item._weight = 0;

  for (const definition of definitions) {
    if (typeof definition === 'string') {
      if (definition.startsWith('@')) setScalarPath(item, fieldName(definition, '@'), '');
      else if (definition.startsWith('*')) setPointerValue(item, fieldName(definition, '*'), '');
      else setLocalizedValue(item, fieldName(definition), defaultLanguage, '');
      continue;
    }

    for (const nestedName of Object.keys(definition)) {
      if (!isSafeObjectKey(nestedName)) continue;
      item[nestedName] = [];
    }
  }

  return item;
}

function fieldName(raw: string, prefix = ''): string {
  return raw.replace(prefix, '').split(':')[0];
}
