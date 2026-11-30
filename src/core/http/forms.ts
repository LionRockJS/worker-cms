// Form-data / query-string coercion helpers shared across the admin routes.
// Pure functions only — no DB or Hono context dependencies beyond structural typing.

// FormDataEntryValue is File | string in the Fetch API
export type FormValue = File | string | null | undefined;

export function str(v: FormValue): string {
  return typeof v === 'string' ? v.trim() : '';
}

export function strParam(v: string | null | undefined): string {
  return typeof v === 'string' ? v.trim() : '';
}

export function nullableStr(v: FormValue): string | null {
  const s = str(v);
  return s === '' ? null : s;
}

export function num(v: unknown, fallback = 5): number {
  const n = typeof v === 'number' ? v : parseInt(typeof v === 'string' ? v.trim() : String(v ?? ''), 10);
  return isNaN(n) ? fallback : n;
}
