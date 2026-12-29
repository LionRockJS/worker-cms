// Legacy plugin tests model an operator-approved registration. Security tests
// import the production injection seam directly and grant capabilities explicitly.
import { env } from 'cloudflare:workers';
import { __injectPluginFetcher as inject } from '../src/features/plugins/registry';
import { approvePageTypeAccess } from '../src/features/plugins/page-types';
export * from '../src/features/plugins/registry';

/** Grants host capabilities as an administrator would; the grant needs the plugin's identity pin. */
export async function approveCapabilities(pluginId: string, url: string, capabilities: string[]): Promise<void> {
  await env.DB.prepare('INSERT OR IGNORE INTO plugin_identity_approvals (plugin_row_id, manifest_id) SELECT id, ? FROM plugins WHERE url = ?')
    .bind(pluginId, url).run();
  for (const capability of capabilities) {
    await env.DB.prepare("INSERT OR IGNORE INTO plugin_capability_approvals (plugin_id, capability, approved_by) VALUES (?, ?, 'fixture-operator')")
      .bind(pluginId, capability).run();
  }
}

export function __injectPluginFetcher(url: string, fetcher: Fetcher | null): void {
  if (!fetcher) return inject(url, null);
  inject(url, { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetcher.fetch(input, init);
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(href).pathname === '/__plugin/manifest' && response.ok) {
      const manifest = await response.clone().json<any>().catch(() => null);
      if (manifest?.id) {
        for (const type of Object.keys(manifest.contentTypes?.blueprint ?? {})) {
          await approvePageTypeAccess(env.DB, manifest.id, type, 'write', 'fixture-operator');
        }
        // Custom editor tests also explicitly approve their declared scopes.
        for (const type of [...(manifest.editViews ?? []), ...(manifest.newViews ?? [])]) {
          await approvePageTypeAccess(env.DB, manifest.id, type, 'write', 'fixture-operator');
        }
        for (const type of manifest.readViews ?? []) {
          await approvePageTypeAccess(env.DB, manifest.id, type, 'read', 'fixture-operator');
        }
        if (manifest.publishTarget) await approveCapabilities(manifest.id, url, ['publish:receive:*', 'publish:contacts']);
        if (manifest.capabilities?.includes('publish:trigger')) await approveCapabilities(manifest.id, url, ['publish:trigger']);
        await env.DB.prepare("UPDATE plugins SET config = json_set(COALESCE(config, '{}'), '$.cmsTrustedUi', json('true')) WHERE url = ?")
          .bind(url).run();
        if (!('trustLevel' in manifest)) return Response.json({ trustLevel: 'trusted-ui', ...manifest });
      }
    }
    return response;
  } } as Fetcher);
}
