import type { CmsConfig } from '../../../cms-config';
import type { Tag, Taxonomy } from '../../../types';

export function editorTags(
  tags: Tag[],
  taxonomies: Taxonomy[],
  selectedTagIds: number[],
  config: Pick<CmsConfig, 'taxonomies' | 'taxonomyLists'> | undefined,
  pageType: string,
) {
  const allTaxonomies = mergeTaxonomies(taxonomies, config?.taxonomies);
  // Use the page type's configured taxonomies, or all taxonomies if it has no list.
  const taxonomySlugs = config?.taxonomyLists[pageType] ?? allTaxonomies.map((taxonomy) => taxonomy.slug);
  return editorTagGroups(tags, allTaxonomies, selectedTagIds, taxonomySlugs);
}

/** Merges config/plugin taxonomy definitions with DB rows; DB wins on slug. */
function mergeTaxonomies(
  dbTaxonomies: Taxonomy[],
  configTaxonomies: Record<string, string> | undefined,
): Array<Pick<Taxonomy, 'name' | 'slug'>> {
  const bySlug = new Map<string, Pick<Taxonomy, 'name' | 'slug'>>(
    Object.entries(configTaxonomies ?? {}).map(([slug, name]) => [slug, { slug, name }]),
  );
  for (const taxonomy of dbTaxonomies) bySlug.set(taxonomy.slug, taxonomy);
  return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
}

function editorTagGroups(
  tags: Tag[],
  taxonomies: Array<Pick<Taxonomy, 'name' | 'slug'>>,
  selectedTagIds: number[],
  taxonomySlugs: string[],
) {
  const selected = new Set(selectedTagIds);
  const taxonomiesBySlug = new Map(taxonomies.map((taxonomy) => [taxonomy.slug, taxonomy]));
  const renderedTagIds = new Set<number>();
  const tagGroups = taxonomySlugs
    .map((slug) => {
      const taxonomy = taxonomiesBySlug.get(slug);
      if (!taxonomy) return null;
      const groupTags = tags
        .filter((tag) => tag.taxonomy_slug === taxonomy.slug)
        .map((tag) => {
          renderedTagIds.add(tag.id);
          return {
            id: tag.id,
            name: tag.name,
            checked: selected.has(tag.id),
          };
        });
      return {
        name: taxonomy.name,
        slug: taxonomy.slug,
        tags: groupTags,
        hasTags: groupTags.length > 0,
      };
    })
    .filter((group): group is NonNullable<typeof group> => !!group);
  const preservedTagIds = selectedTagIds.filter((id) => !renderedTagIds.has(id));

  return {
    tagGroups,
    hasTagGroups: tagGroups.length > 0,
    preservedTagIds,
    hasPreservedTagIds: preservedTagIds.length > 0,
  };
}
