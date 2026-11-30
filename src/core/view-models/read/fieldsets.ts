import type { PageFieldRenderModel } from '../structured-content/fields';
import type { ItemGroupRenderModel, StructuredEditorRenderModel } from '../structured-content/model';

export function readFieldsets(model: StructuredEditorRenderModel) {
  return {
    settings: model.hasSettings ? readFieldSet(model.settingsFields, model.itemGroups, false) : null,
    content: readFieldSet(model.contentFields, model.itemGroups, true),
    blocks: model.hasBlocks
      ? model.blocks.map((block) => ({
          name: block.name,
          settings: block.hasSettings ? readFieldSet(block.settingsFields, block.itemGroups, false) : null,
          content: readFieldSet(block.contentFields, block.itemGroups, true),
        }))
      : [],
  };
}

type ItemRowRenderModel = ItemGroupRenderModel['rows'][number];

/** What snippets/read-fieldset.liquid renders; rows nest their own field sets. */
interface ReadFieldSet {
  fields: Array<{ label: string; value: string; extras: Array<{ key: string; value: string }> }>;
  groups: Array<{
    name: string;
    rows: Array<{ label: string; settings: ReadFieldSet | null; content: ReadFieldSet }>;
  }>;
}

/** Link/date fields surface their extra parts (label, url, from/until,
 *  timezone) below the value, unless one just repeats the value. */
function readField(field: PageFieldRenderModel): ReadFieldSet['fields'][number] {
  const value = (field.value ?? '').toString();
  const values = field.data.values;
  const extras: Array<[string, string | undefined]> = [
    ['read.label', values.label],
    ['read.url', values.url],
    ['read.from', values.start],
    ['read.until', values.end],
    ['read.timezone', values.timezone],
  ];
  return {
    label: field.label,
    value,
    extras: extras
      .filter(([, extra]) => extra && extra !== value)
      .map(([key, extra]) => ({ key, value: String(extra) })),
  };
}

function readFieldSet(
  fields: PageFieldRenderModel[],
  itemGroups: ItemGroupRenderModel[],
  includeItems: boolean,
): ReadFieldSet {
  return {
    fields: (fields ?? []).map(readField),
    groups: includeItems
      ? (itemGroups ?? []).map((group) => ({ name: group.name, rows: group.rows.map(readItemRow) }))
      : [],
  };
}

function readItemRow(row: ItemRowRenderModel): ReadFieldSet['groups'][number]['rows'][number] {
  return {
    label: row.label,
    settings: row.hasSettings ? readFieldSet(row.settingsFields, row.itemGroups, false) : null,
    content: readFieldSet(row.contentFields, row.itemGroups, true),
  };
}
