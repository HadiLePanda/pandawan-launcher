import { withPublishLock } from '../../lib/publish-lock.mjs';
import { gamesRoutes } from './games.mjs';
import { servicesRoutes } from './services.mjs';
import { catalogRoutes } from './catalog.mjs';
import { artworkRoutes } from './artwork.mjs';
import { newsRoutes } from './news.mjs';
import { launcherRoutes } from './launcher.mjs';
import { websiteRoutes } from './website.mjs';
export function createRoutes(context) {
  // Reads during a write can cache pre-publish data. Even a failed run can
  // change some objects, so invalidate again before reporting completion.
  function beginWrite(paths) {
    const clear = () => paths.forEach((path) => context.invalidateCache(path));
    clear();
    return clear;
  }

  const shared = {
    ...context,
    publication: { lastLauncherPublishAt: null },
    runScript(name, args, res, { invalidate = [], onExit } = {}) {
      const clear = beginWrite(invalidate);
      return context.runScript(name, args, res, {
        onExit(code) {
          clear();
          onExit?.(code);
        },
      });
    },
    runWrite(res, paths, action) {
      return withPublishLock(context, res, async () => {
        const clear = beginWrite(paths);
        try {
          return await action();
        } finally {
          clear();
        }
      });
    },
  };
  const { routes, readLiveCatalog, readLocalCatalog } = catalogRoutes(shared);
  return {
    ...gamesRoutes(shared),
    ...servicesRoutes(shared),
    ...routes,
    ...artworkRoutes({ ...shared, readLiveCatalog, readLocalCatalog }),
    ...newsRoutes(shared),
    ...launcherRoutes(shared),
    ...websiteRoutes(shared),
  };
}
