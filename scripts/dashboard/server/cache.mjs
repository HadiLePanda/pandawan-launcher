export function createCache() {
  function ttlFromEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }
  const CACHE_TTL_ONLINE_MS = ttlFromEnv('DASHBOARD_CACHE_TTL_MS', 60 * 60 * 1000);
  const CACHE_TTL_LOCAL_MS = ttlFromEnv('DASHBOARD_CACHE_TTL_LOCAL_MS', 30_000);
  const CACHE_TTL_BY_PATH = new Map([
    ['/api/inventory', CACHE_TTL_ONLINE_MS],
    ['/api/meta', CACHE_TTL_ONLINE_MS],
    ['/api/art', CACHE_TTL_ONLINE_MS],
    ['/api/news', CACHE_TTL_ONLINE_MS],
    ['/api/catalog', CACHE_TTL_ONLINE_MS],
    ['/api/website', CACHE_TTL_ONLINE_MS],
    ['/api/services', CACHE_TTL_LOCAL_MS],
  ]);
  const readCache = new Map();
  function cacheKey(url) {
    const params = new URLSearchParams(url.search);
    params.delete('refresh');
    const query = params.toString();
    return query ? `${url.pathname}?${query}` : url.pathname;
  }
  function cacheTtlFor(url) {
    const ttl = CACHE_TTL_BY_PATH.get(url.pathname);
    return ttl === undefined ? null : ttl;
  }
  async function cachedRead(url, produce) {
    const ttl = cacheTtlFor(url);
    if (ttl === null || ttl === 0) {
      return { value: await produce(), ageMs: 0, stale: false, state: 'miss' };
    }
    const key = cacheKey(url);
    const now = Date.now();
    const bypass = url.searchParams.has('refresh');
    const hit = readCache.get(key);
    if (hit && hit.refreshing && hit.value === undefined) {
      const value = await hit.promise;
      return { value, ageMs: Date.now() - hit.at, stale: false, state: 'miss' };
    }
    if (!bypass && hit && hit.value !== undefined && now - hit.at < ttl) {
      return { value: hit.value, ageMs: now - hit.at, stale: false, state: 'hit' };
    }
    if (hit && hit.value !== undefined && !bypass && !hit.refreshing) {
      startRefresh(key, produce);
      return { value: hit.value, ageMs: now - hit.at, stale: true, state: 'stale' };
    }
    const value = await readInto(key, produce, null);
    return { value, ageMs: 0, stale: false, state: 'miss' };
  }
  async function readInto(key, produce, previous) {
    const entry = { at: Date.now(), value: undefined, promise: null, refreshing: true };
    readCache.set(key, entry);
    const promise = Promise.resolve().then(produce);
    entry.promise = promise;
    try {
      const value = await promise;
      entry.at = Date.now();
      entry.value = value;
      entry.refreshing = false;
      return value;
    } catch (err) {
      // A failed read must not resurrect data invalidated during the request.
      if (readCache.get(key) !== entry) throw err;
      if (previous) {
        readCache.set(key, previous);
      } else {
        readCache.delete(key);
      }
      throw err;
    }
  }
  function startRefresh(key, produce) {
    const previous = readCache.get(key);
    readInto(key, produce, previous).catch(() => {});
  }
  function invalidateCache(prefix) {
    if (!prefix) {
      readCache.clear();
      return;
    }
    for (const key of readCache.keys()) {
      if (key === prefix || key.startsWith(`${prefix}?`)) readCache.delete(key);
    }
  }
  async function sendRead(res, url, produce) {
    try {
      const read = await cachedRead(url, produce);
      const body = JSON.stringify(read.value);
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-cache': read.state,
        'x-cache-age-ms': String(Math.max(0, Math.round(read.ageMs))),
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(err) }));
    }
  }

  return { sendRead, invalidateCache, CACHE_TTL_LOCAL_MS, CACHE_TTL_ONLINE_MS };
}
