export function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Core §4. Preserve valid requested slugs, including deliberate repeated hyphens. */
export function draftSlug(requested: unknown, name: string, type: string, current?: string): string {
  const raw = typeof requested === 'string' ? requested : '';
  if (/^[a-z0-9-]{1,200}$/.test(raw)) return raw;
  return (slugify(raw) || current || slugify(name) || slugify(type) || 'page').slice(0, 200);
}

export function numberedSlug(base: string, number: number): string {
  const suffix = '-' + number;
  return base.slice(0, 200 - suffix.length) + suffix;
}
