import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { mkdir, writeTextFile } from '@tauri-apps/plugin-fs';
import { loadNews } from './news-service';
import { fetchRemoteText } from './catalog-service';

vi.mock('./catalog-service', () => ({ fetchRemoteText: vi.fn() }));

const files = vi.hoisted(() => new Map<string, string>());

vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: vi.fn(),
  BaseDirectory: { AppLog: 'AppLog' },
  readTextFile: vi.fn(async (name: string) => {
    const body = files.get(name);
    if (body === undefined) throw new Error('No such file');
    return body;
  }),
  writeTextFile: vi.fn(async (name: string, body: string) => {
    files.set(name, body);
  }),
}));

import { clearCache, fetchCachedText, isImmutable, lastReadSource, pruneCache } from './http-cache';

const MUTABLE = 'https://cdn.test/games/example-game/alpha/manifest.json';
const VERSIONED = 'https://cdn.test/games/example-game/alpha/0.4.0-alpha.1/manifest.json';
const CATALOG = 'https://cdn.test/launcher/catalog.json';

it('creates the log directory before the first cache write on a clean install', async () => {
  await fetchCachedText(CATALOG, async () => 'fresh');
  expect(mkdir).toHaveBeenCalledWith('.', { baseDir: 'AppLog', recursive: true });
  expect(mkdir).toHaveBeenCalledBefore(vi.mocked(writeTextFile));
  expect(files.size).toBe(1);
});

describe('http cache', () => {
  beforeEach(async () => {
    files.clear();
    await clearCache();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not read a partially written cache while another document is saved', async () => {
    await fetchCachedText(CATALOG, async () => 'library');
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      vi.mocked(writeTextFile).mockImplementationOnce(async (name, body) => {
        files.set(String(name), '');
        await new Promise<void>((done) => {
          finish = done;
          resolve();
        });
        files.set(String(name), body);
      });
    });
    const saving = fetchCachedText(MUTABLE, async () => 'manifest');
    await started;
    const network = vi.fn(async () => 'empty');
    const reading = fetchCachedText(CATALOG, network);
    await Promise.resolve();
    finish();
    await saving;
    expect(await reading).toBe('library');
    expect(network).not.toHaveBeenCalled();
  });

  it('keeps the last valid feed through failures and accepts a deliberate empty feed', async () => {
    const items = [{ id: 'post', title: 'Update' }];
    vi.mocked(fetchRemoteText)
      .mockResolvedValueOnce(JSON.stringify({ items }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce('{"items":[]}');
    expect(await loadNews()).toEqual({ items, unavailable: false });
    vi.advanceTimersByTime(3600001);
    expect(await loadNews()).toEqual({ items, unavailable: true });
    expect(await loadNews()).toEqual({ items, unavailable: true });
    expect(await loadNews()).toEqual({ items: [], unavailable: false });
    expect(fetchRemoteText).toHaveBeenCalledTimes(4);
  });

  it('knows a version-stamped path cannot change', () => {
    // Everything under <channel>/<version>/ is published immutable.
    expect(isImmutable(VERSIONED)).toBe(true);
    expect(isImmutable(MUTABLE)).toBe(false);
    expect(isImmutable(CATALOG)).toBe(false);
  });

  it('treats a signed pair as immutable when its document is', () => {
    // The pair is cached under a key derived from the document's URL, and it holds that
    // document, so it inherits the document's immutability. Reading the suffix as a path
    // segment would make every versioned pair expire hourly.
    expect(isImmutable(`${VERSIONED}#signed`)).toBe(true);
    expect(isImmutable(`${MUTABLE}#signed`)).toBe(false);
  });

  it('serves a second read from the cache instead of the network', () => {
    const fetchText = vi.fn(async () => 'body');
    // The point of the cache: a restart should not refetch what it already has.
    return (async () => {
      expect(await fetchCachedText(CATALOG, fetchText)).toBe('body');
      expect(lastReadSource(CATALOG)).toBe('network');
      expect(await fetchCachedText(CATALOG, fetchText)).toBe('body');
      expect(lastReadSource(CATALOG)).toBe('cache');
      expect(fetchText).toHaveBeenCalledTimes(1);
    })();
  });

  it('re-reads a mutable document once the hour is up', async () => {
    const fetchText = vi.fn(async () => 'body');
    await fetchCachedText(CATALOG, fetchText);
    vi.advanceTimersByTime(61 * 60 * 1000);
    await fetchCachedText(CATALOG, fetchText);
    expect(fetchText).toHaveBeenCalledTimes(2);
  });

  it('never re-reads a versioned manifest', async () => {
    // Immutable by publication, so the cache is the truth forever.
    const fetchText = vi.fn(async () => 'body');
    await fetchCachedText(VERSIONED, fetchText);
    vi.advanceTimersByTime(72 * 60 * 60 * 1000);
    await fetchCachedText(VERSIONED, fetchText);
    expect(fetchText).toHaveBeenCalledTimes(1);
  });

  it('serves the stored copy and reports stale when the read fails', async () => {
    await fetchCachedText(CATALOG, async () => 'last good');
    vi.advanceTimersByTime(61 * 60 * 1000);
    const body = await fetchCachedText(CATALOG, async () => {
      throw new Error('offline');
    });
    // Offline shows the last known catalogue rather than an empty library, but it
    // must not claim to be live.
    expect(body).toBe('last good');
    expect(lastReadSource(CATALOG)).toBe('stale');
  });

  it('rethrows when there is nothing stored to fall back on', async () => {
    await expect(
      fetchCachedText(CATALOG, async () => {
        throw new Error('offline');
      })
    ).rejects.toThrow('offline');
  });
});

describe('bounding the cache', () => {
  const entry = (fetchedAt: number) => ({ fetchedAt, body: `body-${fetchedAt}` });

  it('keeps the newest entries when the store is over the cap', () => {
    // Versioned manifests never expire, so without a cap the file grows with
    // every version a client has ever read.
    const store = Object.fromEntries(
      [1, 2, 3, 4, 5].map((n) => [
        `https://cdn.test/games/g/stable/${n}.0.0/manifest.json`,
        entry(n),
      ])
    );

    const pruned = pruneCache(store, 3);

    expect(Object.keys(pruned).sort()).toEqual([
      'https://cdn.test/games/g/stable/3.0.0/manifest.json',
      'https://cdn.test/games/g/stable/4.0.0/manifest.json',
      'https://cdn.test/games/g/stable/5.0.0/manifest.json',
    ]);
  });

  it('returns the store untouched when it is inside the cap', () => {
    const store = { 'https://cdn.test/launcher/catalog.json': entry(1) };

    expect(pruneCache(store, 10)).toBe(store);
  });
});
