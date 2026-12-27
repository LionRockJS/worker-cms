import type { CmsFeature } from '../../core/feature';
import { registerCoreExtensions } from '../../core/extensions';

export const collaborationFeature: CmsFeature = { id: 'collaboration' };

registerCoreExtensions({
  collaboration: {
    assets: ['/assets/yjs.js', '/assets/editor-sync.js'],
    async notify(env, pageId, action) {
      try {
        const id = env.PAGE_SYNC.idFromName(`page-${pageId}`);
        await env.PAGE_SYNC.get(id).fetch(`https://page-sync/?action=${action}`, { method: 'POST' });
      } catch {
        // A live overlay failure must not block an already committed change.
      }
    },
  },
});
