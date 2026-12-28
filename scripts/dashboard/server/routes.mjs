import { gamesRoutes } from './games.mjs';
import { servicesRoutes } from './services.mjs';
import { catalogRoutes } from './catalog.mjs';
import { artworkRoutes } from './artwork.mjs';
import { newsRoutes } from './news.mjs';
import { launcherRoutes } from './launcher.mjs';
import { websiteRoutes } from './website.mjs';
export function createRoutes(context) {
  const shared = { ...context, publication: { lastLauncherPublishAt: null } };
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
