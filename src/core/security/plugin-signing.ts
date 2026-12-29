// Plugin protocol §4.7. Keep this module identical in the host and SDK.
type Direction = 'host-to-plugin' | 'plugin-to-host';
const utf8 = new TextEncoder();
const signed = /^(?:content-type$|if-match$|x-mask-style$|x-cms-|x-acting-|x-plugin-)/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function key(secret: string, direction: Direction) {
  if (!secret) throw new Error('Missing signing secret');
  const material = await crypto.subtle.importKey('raw', utf8.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0),
    info: utf8.encode('0xcms/request-signing/v1/' + direction),
  }, material, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
}

async function canonical(request: Request) {
  const headers = new Map<string, string>();
  for (const [raw, value] of request.headers) {
    const name = raw.toLowerCase();
    if (!signed.test(name) || name === 'x-cms-signature') continue;
    // Fetch may fold duplicates into a comma list. Only the structured
    // user object can contain commas, and two joined objects are invalid JSON.
    if (headers.has(name) || /[^\x20-\x7e]/.test(value) ||
        (value.includes(',') && (name === 'if-match' ? value.includes(', ') : name !== 'x-cms-user' || !JSON.parse(value)))) {
      throw new Error('Invalid signed header');
    }
    headers.set(name, value.trim());
  }
  const digest = await crypto.subtle.digest('SHA-256', await request.clone().arrayBuffer());
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const target = request.url.replace(/^https?:\/\/[^/]+/, '').split('#')[0];
  return utf8.encode(['0xcms/request/v1', request.method.toUpperCase(), target, hex,
    ...Array.from(headers.keys()).sort().map(name => name + ':' + headers.get(name))].join('\n'));
}

export async function signRequest(request: Request, secret: string, direction: Direction): Promise<Request> {
  request.headers.delete('x-plugin-secret');
  request.headers.set('x-cms-timestamp', String(Math.floor(Date.now() / 1000)));
  request.headers.set('x-cms-request-id', crypto.randomUUID());
  const mac = await crypto.subtle.sign('HMAC', await key(secret, direction), await canonical(request));
  request.headers.set('x-cms-signature', 'v1=' + btoa(String.fromCharCode(...new Uint8Array(mac)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  return request;
}

export interface ReplayEnv { CMS_REPLAY?: DurableObjectNamespace }

export async function verifyRequest(request: Request, secret: string, direction: Direction,
  sender: string, env: ReplayEnv): Promise<boolean> {
  const signature = request.headers.get('x-cms-signature') ?? '';
  const timestamp = request.headers.get('x-cms-timestamp') ?? '';
  const id = request.headers.get('x-cms-request-id') ?? '';
  if (!secret || request.headers.has('x-plugin-secret') || !/^v1=[\w-]{42}[AEIMQUYcgkosw048]$/.test(signature)
      || !uuid.test(id) || !/^\d+$/.test(timestamp)) return false;
  try {
    const mac = Uint8Array.from(atob(signature.slice(3).replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0));
    if (!await crypto.subtle.verify('HMAC', await key(secret, direction), mac, await canonical(request))) return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
    if (request.method === 'GET' || request.method === 'HEAD') return true;
    if (!env.CMS_REPLAY) return false;
    const store = env.CMS_REPLAY.get(env.CMS_REPLAY.idFromName(direction + ':' + sender));
    return (await store.fetch('https://replay/' + id.toLowerCase(), { method: 'POST' })).status === 201;
  } catch {
    return false;
  }
}

// One SQLite Durable Object per sender. No await between cleanup and
// insertion. A UNIQUE constraint arbitrates concurrent deliveries.
export class CmsReplay {
  constructor(private readonly state: DurableObjectState) {
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    state.storage.sql.exec('CREATE INDEX IF NOT EXISTS expiry ON seen(expires)');
  }

  async fetch(request: Request) {
    const id = new URL(request.url).pathname.slice(1);
    if (request.method !== 'POST' || !uuid.test(id)) return new Response(null, { status: 400 });
    const now = Date.now();
    const { sql } = this.state.storage;
    sql.exec('DELETE FROM seen WHERE expires <= ?', now);
    const inserted = sql.exec('INSERT OR IGNORE INTO seen VALUES (?, ?)', id, now + 601000).rowsWritten;
    if (await this.state.storage.getAlarm() === null) await this.state.storage.setAlarm(now + 602000);
    return new Response(null, { status: inserted ? 201 : 409 });
  }

  async alarm() {
    const { sql } = this.state.storage;
    sql.exec('DELETE FROM seen WHERE expires <= ?', Date.now());
    const next = sql.exec('SELECT expires FROM seen ORDER BY expires LIMIT 1').toArray()[0];
    if (next) await this.state.storage.setAlarm(Number(next.expires));
  }
}
