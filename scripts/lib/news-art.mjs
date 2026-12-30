export async function readNewsFeed(url) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (response.status === 404) return { items: [] };
  if (!response.ok) throw new Error(`Cannot check published news (HTTP ${response.status}).`);
  const feed = await response.json();
  if (!Array.isArray(feed?.items)) throw new Error('The published news.json has no items array.');
  return feed;
}

// A project default is a publishing shortcut. The post owns its URL thereafter.
export async function pinNewsImages(items, readCatalog) {
  const pending = items.filter(
    (item) =>
      item.gameId &&
      (!item.imageUrl?.trim() ||
        ['/placeholder-banner.svg', '/placeholder-icon.svg'].includes(item.imageUrl.trim()))
  );
  if (!pending.length) return;
  const catalog = await readCatalog();
  if (!Array.isArray(catalog?.games))
    throw new Error('Cannot resolve news artwork without the catalog.');
  for (const item of pending) {
    const game = catalog.games.find((g) => g.id === item.gameId);
    item.imageUrl = game?.newsImageUrl?.trim() || '/placeholder-news.svg';
  }
}

export function changedNewsImages(published, local) {
  return published.items
    .filter((item) => {
      const next = local.items?.find((post) => post.id === item.id && post.gameId === item.gameId);
      return item.imageUrl && next && next.imageUrl !== item.imageUrl;
    })
    .map((item) => item.id);
}
