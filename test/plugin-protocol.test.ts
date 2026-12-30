import { signRequest } from '../src/core/security/plugin-signing';
import { signedFetch } from './signed-fetch';
import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearManifestCache, pluginById, __injectPluginFetcher, __clearInjectedFetchers } from '../src/features/plugins/registry';
import { cmsApiRoutes } from '../src/features/plugins/api';

// Protocol version negotiation (../cms-protocol/en/plugin-protocol.md, section 16): the host
// states what it speaks, and never runs a plugin that needs something newer.

const worker = (exports as unknown as { default: Fetcher }).default;
const ID = 'versioned';
const SECRET = 'versioned-plugin-secret';
const headers = { 'x-plugin-id': ID, 'x-plugin-secret': SECRET };

async function register(protocolVersion?: unknown, extra: Record<string, unknown> = {}): Promise<void> {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare('INSERT INTO plugins (label, url, enabled, secret) VALUES (?, ?, 1, ?)').bind(ID, url, SECRET).run();
  __injectPluginFetcher(url, {
    fetch: async () => Response.json({ id: ID, name: ID, version: '1.0.0', trustLevel: 'server-only', protocolVersion, ...extra }),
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
    const response = await signedFetch(worker, new Request('http://localhost/__cms/protocol', { headers }));
    expect(response.status).toBe(200);
    const body = await response.json() as { version: number; modules: string[]; security: { capabilities: string[] } };
    expect(body.security.capabilities).not.toContain('reliable-withdrawal');
    expect(body.security.capabilities).not.toContain('personal-page-names');
    expect(body).toMatchObject({
      version: 1,
      draft: 1,
      security: {
        version: 1,
        capabilities: expect.arrayContaining(['tenant-isolation', 'sandboxed-ui', 'operation-receipts', 'audit-log']),
      },
    });
    expect(body.modules).toEqual(expect.arrayContaining(['core', 'hooks', 'publishing', 'credits', 'enrollment', 'audit-holds']));
  });

  it('lists files and enrollment only when this deployment can serve them', async () => {
    await register();
    const modules = async (overrides: object) => {
      const response = await cmsApiRoutes.request(await signRequest(new Request('https://cms.test/protocol', { headers }), SECRET, 'plugin-to-host'), {}, { ...env, ...overrides });
      return (await response.json() as { modules: string[] }).modules;
    };
    expect(await modules({ MEDIA_BUCKET: {} })).toContain('files');
    const bare = await modules({ MEDIA_BUCKET: undefined, CANONICAL_ORIGIN: '' });
    expect(bare).not.toContain('files');
    expect(bare).not.toContain('enrollment');
  });

  it('requires the plugin secret', async () => {
    await register();
    const response = await signedFetch(worker, new Request('http://localhost/__cms/protocol', { headers: { ...headers, 'x-plugin-secret': 'wrong' } }));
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

describe('manifest trust and security requirements', () => {
  it.each([{ trustLevel: undefined }, { requiresSecurity: ['audit-log', 'audit-log'] },
    { requiresSecurity: ['Bad'] }, { requiresSecurity: 'audit-log' }])('rejects invalid %j', async extra => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await register(1, extra);
    expect(await pluginById(env, ID)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('invalid manifest'));
  });

  for (const requiresSecurity of [[], ['personal-page-names']]) {
    it('H37 keeps personal names inactive with requirements ' + JSON.stringify(requiresSecurity), async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await register(1, {
        requiresSecurity,
        contentTypes: {
          blueprint: { event: ['email'] },
          sensitiveFields: { event: { pageName: { class: 'pii' }, fields: { email: { class: 'pii' } } } },
        },
      });
      expect(await pluginById(env, ID)).toBeNull();
      expect(await pluginById(env, ID)).toBeNull();
    });
  }

  it('keeps unknown requirements inactive even on cache hits', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await register(1, { requiresSecurity: ['future-control'] });
    expect(await pluginById(env, ID)).toBeNull();
    expect(await pluginById(env, ID)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('security_requirements_unmet: future-control'));
  });

  it('keeps a plugin requiring durable withdrawal inactive', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await register(1, { requiresSecurity: ['reliable-withdrawal'] });
    expect(await pluginById(env, ID)).toBeNull();
  });

  it('accepts supported requirements', async () => {
    await register(1, { requiresSecurity: ['sandboxed-ui', 'audit-log'] });
    expect((await pluginById(env, ID))?.manifest.id).toBe(ID);
  });
});
