import type { Taxonomy } from '../../../types';
import { exportRows } from '../../../core/config-transfer/export/readers';
import { isRecord } from '../../../core/config-transfer/bundle';
import { planChange, skipItem } from '../../../core/config-transfer/import-plan';
import type { ConfigTransferSection } from '../../../core/config-transfer/contracts';
import { contextActor } from '../../../core/compliance/audit/envelope';
import { saveTaxonomy } from '../../../core/compliance/evidence/taxonomy/mutations';
import { recordTaxonomyReads } from '../../../core/compliance/audit/access-log';
import { slugify } from '../../../core/http/slugs';
import { publication } from '../../../features/services';

export const taxonomiesSection: ConfigTransferSection = {
  id: 'taxonomies',
  labelKey: 'settings.transfer.sections.taxonomies',
  order: 20,
  permission: 'taxonomy:write',
  exportRecords(c, after) {
    return exportRows<{ slug: string; name: string }>(c,
      'SELECT slug, name FROM taxonomies WHERE slug > ? ORDER BY slug LIMIT ?', after, row => {
        recordTaxonomyReads('config.export-read', [row]);
        return { key: row.slug, label: row.slug, item: row };
      });
  },
  async plan(c, items) {
    const { results } = await c.env.DB.prepare('SELECT * FROM taxonomies').all<Taxonomy>();
    recordTaxonomyReads('config.import-read', results);
    return items.map((item) => {
      const slug = isRecord(item) && typeof item.slug === 'string' ? item.slug : '';
      const name = isRecord(item) && typeof item.name === 'string' ? item.name.trim() : '';
      if (!slug || slugify(slug) !== slug) return skipItem(slug || '?', 'Invalid slug.');
      if (!name) return skipItem(slug, 'Name is required.');
      const before = results.find((row) => row.slug === slug);
      return planChange(slug, before?.name, name, async () => {
        const moved = await saveTaxonomy(c, { name, slug }, before);
        if (moved.length) await publication()?.publishTagsToTargets(c.env, moved, contextActor(c));
      });
    });
  },
};
