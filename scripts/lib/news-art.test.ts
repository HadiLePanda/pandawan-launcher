import { Readable } from 'node:stream';
import { artworkRoutes } from '../dashboard/server/artwork.mjs';
import { expect, it, vi } from 'vitest';
import { pinNewsImages, changedNewsImages, readNewsFeed } from './news-art.mjs';
it('pins project art once and keeps explicit and empty choices', async () => {
  const posts = [
    { gameId: 'a', id: 'one', imageUrl: '/placeholder-banner.svg' },
    { gameId: 'a', id: 'two', imageUrl: 'custom.png' },
    { gameId: 'b', id: 'three' },
  ];
  const catalog = vi.fn(async () => ({ games: [{ id: 'a', newsImageUrl: 'news-abc.png' }] }));
  await pinNewsImages(posts, catalog);
  await pinNewsImages(posts, catalog);
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(posts.map((p) => p.imageUrl)).toEqual([
    'news-abc.png',
    'custom.png',
    '/placeholder-news.svg',
  ]);
  expect(
    changedNewsImages({ items: posts }, { items: [{ ...posts[0], imageUrl: 'new.png' }, posts[1]] })
  ).toEqual(['one']);
});
it('refuses unreadable feeds instead of treating them as empty', async () => {
  try {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }));
    await expect(readNewsFeed('test')).rejects.toThrow('503');
    vi.stubGlobal('fetch', async () => new Response('{}'));
    await expect(readNewsFeed('test')).rejects.toThrow('items');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('blocks deletion when only an old post still uses the image', async () => {
  const key = 'launcher/news/old.png';
  const route = artworkRoutes({
    cdnOrigin: 'https://cdn.test',
    runWrite: (_res: unknown, _keys: string[], fn: () => unknown) => fn(),
    readLiveCatalog: () => ({}),
    readLocalCatalog: () => ({}),
  });
  const req = Readable.from([JSON.stringify({ key, confirm: true })]);
  const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn() };
  try {
    vi.stubGlobal('fetch', async () =>
      Response.json({ items: [{ id: 'old', imageUrl: '/' + key }] })
    );
    await route['POST /api/art/delete'](req, res);
    expect(res.end).toHaveBeenCalledWith(expect.stringContaining('news/old'));
  } finally {
    vi.unstubAllGlobals();
  }
});
