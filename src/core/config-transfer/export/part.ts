import type { AppContext } from '../../http/context';
import { configBundleBytes, CONFIG_TRANSFER_FORMAT, CONFIG_TRANSFER_VERSION, MAX_CONFIG_BUNDLE_BYTES } from '../bundle';
import type { ConfigTransferSection } from '../contracts';

const MAX_PART_RECORDS = 64;

export interface ExportPosition {
  section: string;
  after: string;
}

export class OversizedConfigRecord extends Error {
  constructor(readonly section: ConfigTransferSection, readonly label: string) { super('Settings record exceeds the file limit'); }
}

export async function exportConfigPart(c: AppContext, selected: ConfigTransferSection[], start: ExportPosition | undefined, exportedAt: string) {
  const sections: Record<string, unknown[]> = {};
  const bundle = { classification: 'none', format: CONFIG_TRANSFER_FORMAT, version: CONFIG_TRANSFER_VERSION, exportedAt,
    source: c.env.CANONICAL_ORIGIN || new URL(c.req.url).origin, sections };
  // Reserves enough bytes for the longest class name, set once the reads are classified.
  let bytes = configBundleBytes(JSON.stringify({ ...bundle, classification: 'confidential' }));
  let count = 0;
  let next: ExportPosition | undefined;
  for (const section of selected.slice(start ? selected.findIndex(s => s.id === start.section) : 0)) {
    let after = start?.section === section.id ? start.after : '';
    const overhead = configBundleBytes(JSON.stringify(section.id)) + 3 + (Object.keys(sections).length ? 1 : 0);
    if (bytes + overhead > MAX_CONFIG_BUNDLE_BYTES) { next = { section: section.id, after }; break; }
    bytes += overhead;
    const items: unknown[] = sections[section.id] = [];
    for await (const record of section.exportRecords(c, after)) {
      const added = configBundleBytes(JSON.stringify(record.item)) + (items.length ? 1 : 0);
      if (count >= MAX_PART_RECORDS || bytes + added > MAX_CONFIG_BUNDLE_BYTES) {
        if (!count && Object.keys(sections).length === 1) throw new OversizedConfigRecord(section, record.label);
        next = { section: section.id, after };
        break;
      }
      items.push(record.item);
      bytes += added;
      count++;
      after = record.key;
    }
    if (next) break;
  }
  return { bundle, next };
}
