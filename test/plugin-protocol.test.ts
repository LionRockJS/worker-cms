import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearManifestCache, pluginById, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';
import { cmsApiRoutes } from '../src/features/plugins/api';

// Protocol version negotiation (docs/plugin-protocol.md, section 16): the host
// states what it speaks, and never runs a plugin that needs something newer.

const worker = (exports as unknown as { default: Fetcher }).default;
const ID = 'versioned';
const SECRET = 'versioned-plugin-secret';
const headers = { 'x-plugin-id': ID, 'x-plugin-secret': SECRET };

async function register(protocolVersion?: unknown): Promise<void> {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare('INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, ?)').bind(ID, url, SECRET).run();
  __injectPluginFetcher(url, {
    fetch: async () => Response.json({ id: ID, name: ID, version: '1.0.0', protocolVersion }),
  } as unknown as Fetcher);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  clearManifestCache();
  __clearInjectedFetchers();
  await env.DB.prepare('DELETE FROM plugins').run();
});

describe('GET /__cms/protocol', () => {
  it('states the version and the installed modules', async () => {
    await register();
    const response = await worker.fetch(new Request('http://localhost/__cms/protocol', { headers }));
    expect(response.status).toBe(200);
    const body = await response.json() as { version: number; modules: string[] };
    expect(body.version).toBe(1);
    expect(body.modules).toEqual(expect.arrayContaining(['core', 'hooks', 'publishing', 'credits', 'enrollment', 'audit-holds']));
  });

  it('lists files and enrollment only when this deployment can serve them', async () => {
    await register();
    const modules = async (overrides: object) => {
      const response = await cmsApiRoutes.request('/protocol', { headers }, { ...env, ...overrides });
      return (await response.json() as { modules: string[] }).modules;
    };
    expect(await modules({ MEDIA_BUCKET: {} })).toContain('files');
    const bare = await modules({ MEDIA_BUCKET: undefined, CANONICAL_ORIGIN: '' });
    expect(bare).not.toContain('files');
    expect(bare).not.toContain('enrollment');
  });

  it('requires the plugin secret', async () => {
    await register();
    const response = await worker.fetch(new Request('http://localhost/__cms/protocol', { headers: { ...headers, 'x-plugin-secret': 'wrong' } }));
    expect(response.status).toBe(403);
  });
});

describe('manifest protocolVersion', () => {
  it.each([undefined, 1])('accepts %s', async (version) => {
    await register(version);
    expect((await pluginById(env, ID))?.manifest.id).toBe(ID);
  });

  it('refuses a plugin that needs a newer protocol, and says so', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await register(2);
    expect(await pluginById(env, ID)).toBeFalsy();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('needs plugin protocol 2; this CMS supports 1'));
  });

  it.each([0, 1.5, '1', null])('rejects the malformed value %s', async (version) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await register(version);
    expect(await pluginById(env, ID)).toBeFalsy();
  });
});
