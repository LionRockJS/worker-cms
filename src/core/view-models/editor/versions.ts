import type { PageVersion } from '../../../types';
import { escHtml } from '../../render/html';

export function editorVersions(opts: {
  versions?: PageVersion[];
  previewVersion?: PageVersion;
  liveVersionId?: number;
  href: string;
  timezone: string;
  draftLect?: string;
  previewLect: string;
}) {
  const { previewVersion, liveVersionId, href, timezone, draftLect, previewLect } = opts;
  const lectDiffHtml = previewVersion && draftLect != null
    ? renderLectDiff(draftLect, previewLect)
    : '';
  const versions = opts.versions?.map((version) => ({
    date: formatVersionDate(version.created_at, timezone),
    createdAt: version.created_at,
    description: version.action ?? '',
    href: `${href}?version=${version.id}`,
    active: previewVersion?.id === version.id,
    live: version.id === liveVersionId,
    removeAction: `delete-version:${version.id}`,
  })) ?? [];

  return {
    isVersionPreview: !!previewVersion,
    selectedVersion: previewVersion
      ? {
          date: formatVersionDate(previewVersion.created_at, timezone),
          createdAt: previewVersion.created_at,
          restoreAction: `revert:${previewVersion.id}`,
          currentHref: href,
        }
      : undefined,
    lectDiffHtml,
    hasLectDiff: !!lectDiffHtml,
    versions,
    hasVersions: versions.length > 0,
  };
}

function parseUtcTimestamp(value: string): Date | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/);
  if (!match) return null;
  const [, year, month, day, hour = '00', minute = '00', second = '00'] = match;
  const date = new Date(Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  ));
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseUtcOffsetMinutes(timezone: string): number | null {
  const match = timezone.trim().match(/^([+-])(\d{2})(?::?(\d{2}))?$/);
  if (!match) return null;
  const [, sign, hour, minute = '00'] = match;
  const hours = Number(hour);
  const minutes = Number(minute);
  if (hours > 23 || minutes > 59) return null;
  const offset = hours * 60 + minutes;
  return sign === '-' ? -offset : offset;
}

function formatParts(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
  ].join('-') + ' ' + [
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join(':');
}

function formatVersionDate(createdAt: string, timezone: string): string {
  const date = parseUtcTimestamp(createdAt);
  if (!date) return createdAt;

  const offsetMinutes = parseUtcOffsetMinutes(timezone);
  if (offsetMinutes !== null) {
    return `${formatParts(new Date(date.getTime() + offsetMinutes * 60_000))} ${timezone}`;
  }

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      hour12: false,
    }).formatToParts(date);
    const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
    const formatted = `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')}`;
    return timezone ? `${formatted} ${timezone}` : formatted;
  } catch {
    return createdAt;
  }
}

// ── Lect JSON version diff ──────────────────────────────────────────────────
// When previewing a saved version, the raw-metadata panel shows a colour-coded
// diff of that version's lect against the current draft instead of the editable
// textarea, so it's obvious what changed.

/** Recursively key-sorted, pretty-printed JSON so a line diff reflects value
 *  changes rather than key-ordering noise. Falls back to the raw input. */
function stablePrettyJson(json: string): string {
  const sortDeep = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortDeep);
    if (value && typeof value === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        sorted[key] = sortDeep((value as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return value;
  };
  try {
    return JSON.stringify(sortDeep(JSON.parse(json)), null, 2);
  } catch {
    return json;
  }
}

/**
 * Renders an escaped, colour-coded line diff (LCS) of the previewed version's
 * lect against the current draft's lect, as a run of block <span>s for a <pre>:
 * emerald = only in this version, rose = only in the current draft, grey = same.
 * Returns '' when there is no difference (or either side is missing).
 */
function renderLectDiff(draftJson: string, versionJson: string): string {
  const base = stablePrettyJson(draftJson).split('\n');     // current draft
  const target = stablePrettyJson(versionJson).split('\n'); // previewed version
  const n = base.length;
  const m = target.length;
  // Suffix LCS-length table, to walk a minimal diff.
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = base[i] === target[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const lines: string[] = [];
  let changed = false;
  const push = (cls: string, gutter: string, text: string) =>
    lines.push(`<span class="block ${cls}"><span class="select-none text-gray-400">${gutter}</span>${escHtml(text)}</span>`);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === target[j]) { push('text-gray-500', '  ', target[j]); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { push('bg-rose-50 text-rose-700', '- ', base[i]); i++; changed = true; }
    else { push('bg-emerald-50 text-emerald-800', '+ ', target[j]); j++; changed = true; }
  }
  while (i < n) { push('bg-rose-50 text-rose-700', '- ', base[i++]); changed = true; }
  while (j < m) { push('bg-emerald-50 text-emerald-800', '+ ', target[j++]); changed = true; }
  return changed ? lines.join('') : '';
}
