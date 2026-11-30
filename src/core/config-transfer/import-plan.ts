import type { ConfigTransferPlanItem } from './contracts';

/** Thrown by a section when one imported item is invalid; the message is shown. */
export class ConfigTransferItemError extends Error {}

/** Plan rows for items whose create/update is decided by comparing to an existing value. */
export function planChange(label: string, existing: unknown, next: unknown, apply: () => Promise<void>): ConfigTransferPlanItem {
  if (existing === undefined) return { label, action: 'create', apply };
  return JSON.stringify(existing) === JSON.stringify(next) ? { label, action: 'unchanged' } : { label, action: 'update', apply };
}

export function skipItem(label: string, note: string): ConfigTransferPlanItem {
  return { label, action: 'skip', note };
}
