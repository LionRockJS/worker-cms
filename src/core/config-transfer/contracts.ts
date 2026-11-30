// Settings export/import between CMS deployments.
//
// Each area that owns configuration (system settings, taxonomies, content
// types, languages, roles, plugin registrations) contributes one section. A
// section exports plain values and, on import, compares a bundle against this
// CMS and hands back one apply() per change. apply() always goes through the
// area's own save path, so validation, permissions and audit evidence are the
// same as a save from that area's admin screen. Import merges: it creates and
// updates by natural key (slug, code, name, URL) and never deletes.

import type { AppContext } from '../http/context';
import type { Permission } from '../../types';

export type ConfigTransferAction = 'create' | 'update' | 'unchanged' | 'skip';

export interface ConfigTransferPlanItem {
  label: string;
  action: ConfigTransferAction;
  /** Plain-text reason for a skip, or what still needs doing after import. */
  note?: string;
  /** Set for create/update: performs the change through the owning save path. */
  apply?: () => Promise<void>;
}

export interface ConfigTransferSection {
  id: string;
  /** i18n key for the section heading. */
  labelKey: string;
  /** Apply order, lowest first: plugins precede the types and roles that may name them. */
  order: number;
  permission: Permission;
  /** Values exported for this section. Never secrets. */
  exportRecords(c: AppContext, after: string): AsyncIterable<ExportRecord>;
  /** Compares bundle items with this CMS without writing. */
  plan(c: AppContext, items: readonly unknown[]): Promise<ConfigTransferPlanItem[]>;
  /** i18n key for a follow-up shown with the section, e.g. reconnecting plugins. */
  noteKey?: string;
}

export interface ExportRecord {
  key: string;
  label: string;
  item: unknown;
}
