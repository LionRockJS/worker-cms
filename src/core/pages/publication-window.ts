function fixedOffsetMinutes(value: string): number | null {
  const match = value.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) return null;
  const [, sign, hour, minute] = match;
  const hours = Number(hour);
  const minutes = Number(minute);
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;
  const offset = hours * 60 + minutes;
  return sign === '-' ? -offset : offset;
}

function dateFromParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
): Date | null {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  if (
    Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
    || date.getUTCHours() !== hour
    || date.getUTCMinutes() !== minute
    || date.getUTCSeconds() !== second
    || date.getUTCMilliseconds() !== millisecond
  ) return null;
  return date;
}

function timeZoneOffsetMinutes(date: Date, timezone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      hour12: false,
    }).formatToParts(date);
    const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
    const displayed = dateFromParts(
      Number(part('year')),
      Number(part('month')),
      Number(part('day')),
      Number(part('hour')),
      Number(part('minute')),
      Number(part('second')),
      0,
    );
    if (!displayed) return null;
    return Math.round((displayed.getTime() - date.getTime()) / 60_000);
  } catch {
    return null;
  }
}

/** Converts a stored datetime-local value into an instant for status checks. */
function pageDate(value: string | null | undefined, timezone: string | null | undefined): Date | null {
  if (!value?.trim()) return null;
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(?:(Z|[+-]\d{2}:?\d{2}))?$/,
  );
  if (!match) return null;

  const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', suffix] = match;
  const wallTime = dateFromParts(
    Number(year),
    Number(month),
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Number(fraction.padEnd(3, '0')),
  );
  if (!wallTime) return null;

  let offset = suffix === 'Z' ? 0 : suffix ? fixedOffsetMinutes(suffix) : null;
  if (suffix && offset === null) return null;
  if (offset === null) offset = fixedOffsetMinutes(timezone ?? '');
  if (offset !== null) return new Date(wallTime.getTime() - offset * 60_000);

  if (timezone == null) return wallTime;
  if (!timezone || /^[+-]/.test(timezone)) return null;

  // Probe both sides of a possible clock change. A gap has no matching
  // instant and a fold has two. Only an explicit offset disambiguates a fold.
  const wall = wallTime.getTime();
  const offsets = new Set([-1, 0, 1].map(day =>
    timeZoneOffsetMinutes(new Date(wall + day * 86_400_000), timezone)));
  let resolved: Date | null = null;
  for (const minutes of offsets) {
    if (minutes === null) return null;
    const candidate = new Date(wall - minutes * 60_000);
    if (timeZoneOffsetMinutes(candidate, timezone) !== minutes) continue;
    if (resolved) return null;
    resolved = candidate;
  }
  return resolved;
}

/** Core §4.2. Null means invalid. An absent bound stays open. */
export function publicationWindow(page: { start?: unknown; end?: unknown; timezone?: unknown }) {
  const { start, end, timezone } = page;
  if (timezone != null && typeof timezone !== 'string') return null;
  const from = typeof start === 'string' ? pageDate(start, timezone) : null;
  const until = typeof end === 'string' ? pageDate(end, timezone) : null;
  if ((start != null && !from) || (end != null && !until)) return null;
  return { start: from, end: until };
}
