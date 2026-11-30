export const CONFIG_TRANSFER_FORMAT = '0xcms-config';
export const CONFIG_TRANSFER_VERSION = 1;
/** UTF-8 byte limit for exported and imported bundles; the icon sprite alone may be 64 KB. */
export const MAX_CONFIG_BUNDLE_BYTES = 2_000_000;

export function configBundleBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export interface ConfigTransferBundle {
  format: typeof CONFIG_TRANSFER_FORMAT;
  version: number;
  exportedAt: string;
  source: string;
  sections: Record<string, unknown[]>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseConfigBundle(text: string): ConfigTransferBundle | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!isRecord(parsed) || parsed.format !== CONFIG_TRANSFER_FORMAT || parsed.version !== CONFIG_TRANSFER_VERSION
    || !isRecord(parsed.sections)) return null;
  const sections: Record<string, unknown[]> = {};
  for (const [id, items] of Object.entries(parsed.sections)) {
    if (!Array.isArray(items)) return null;
    sections[id] = items;
  }
  return {
    format: CONFIG_TRANSFER_FORMAT,
    version: CONFIG_TRANSFER_VERSION,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : '',
    source: typeof parsed.source === 'string' ? parsed.source : '',
    sections,
  };
}
