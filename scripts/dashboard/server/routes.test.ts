import { readFileSync } from 'node:fs';
import { bumpVersion } from '../../lib/version.mjs';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.mjs';
import { createCache } from './cache.mjs';

vi.mock('../../lib/publish-lock.mjs', () => ({
  withPublishLock: (_target: unknown, _res: unknown, action: () => Promise<void>) => action(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function fixture() {
  const status = vi.fn(async () => ({ running: false }));
  const runScript = vi.fn();
  const cache = createCache();
  const routes = createRoutes({
    ...cache,
    repoRoot: process.cwd(),
    status,
    runScript,
    cdnOrigin: 'https://example.invalid',
    siteRoot: 'unavailable-site-fixture',
    stop: () => ({ ok: true }),
  });
  async function request(key: string, body = '{}') {
    const res = {
      code: 0,
      headers: {} as Record<string, string>,
      body: '',
      writeHead(code: number, headers: Record<string, string> = {}) {
        this.code = code;
        this.headers = headers;
        return this;
      },
      end(text: string) {
        this.body = text;
      },
    };
    const url = new URL(key.split(' ')[1], 'http://localhost');
    await routes[key](Readable.from([Buffer.from(body)]), res, url);
    return res;
  }
  return { status, request, runScript, cache };
}

it('shares service reads and invalidates them when a service changes', async () => {
  vi.stubEnv('DASHBOARD_CACHE_TTL_LOCAL_MS', '30000');
  const { request, status } = fixture();
  await Promise.all([request('GET /api/services'), request('GET /api/services')]);
  expect((await request('GET /api/services')).headers['x-cache']).toBe('hit');
  expect(status).toHaveBeenCalledTimes(1);
  await request('POST /api/service/stop');
  expect((await request('GET /api/services')).headers['x-cache']).toBe('miss');
  expect(status).toHaveBeenCalledTimes(2);
});

it('honours a disabled cache and recovers from a failed read', async () => {
  vi.stubEnv('DASHBOARD_CACHE_TTL_LOCAL_MS', '0');
  const { request, status } = fixture();
  status.mockRejectedValueOnce(new Error('offline'));
  expect((await request('GET /api/services')).code).toBe(500);
  expect((await request('GET /api/services')).code).toBe(200);
  expect((await request('GET /api/services')).headers['x-cache']).toBe('miss');
});

it('reports the real stale age and refreshes in the background', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DASHBOARD_CACHE_TTL_LOCAL_MS', '100');
  const { request, status } = fixture();
  await request('GET /api/services');
  vi.advanceTimersByTime(105);
  const response = await request('GET /api/services');
  expect(response.headers).toMatchObject({ 'x-cache': 'stale', 'x-cache-age-ms': '105' });
  expect(status).toHaveBeenCalledTimes(2);
});

it('refuses malformed requests before invoking tools', async () => {
  const { request, runScript } = fixture();
  for (const key of [
    'POST /api/launcher/release',
    'POST /api/catalog/create',
    'POST /api/news/publish',
    'POST /api/art/stage',
    'POST /api/publish',
  ]) {
    expect((await request(key, '{')).code).toBe(400);
  }
  expect((await request('POST /api/launcher/publish', '{"tag":"--confirm"}')).code).toBe(400);
  expect((await request('GET /api/art')).code).toBe(400);
  expect((await request('GET /api/meta')).code).toBe(400);
  expect(runScript).not.toHaveBeenCalled();
});

it('leaves the website timestamp unchanged after a launcher preview', async () => {
  const { request, runScript } = fixture();
  await request('POST /api/launcher/publish', '{"tag":"v1.0.0"}');
  const [script, args, , options] = runScript.mock.calls[0];
  expect(script).toBe('publish-launcher.mjs');
  expect(args).toEqual(['--tag', 'v1.0.0']);
  options.onExit(0);
  const website = await request('GET /api/website');
  expect(JSON.parse(website.body)).toMatchObject({ present: false, lastPublished: null });
});

it.each([0, 1, null])('drops data read during a launcher publish on exit %s', async (code) => {
  const { request, runScript } = fixture();
  const website = () => request('GET /api/website');
  await website();
  await request('GET /api/services');
  expect((await website()).headers['x-cache']).toBe('hit');
  await request('POST /api/launcher/publish', '{"tag":"v1.0.0","confirm":true}');
  expect((await website()).headers['x-cache']).toBe('miss');
  expect((await website()).headers['x-cache']).toBe('hit');
  runScript.mock.calls[0][3].onExit(code);
  const after = await website();
  expect(after.headers['x-cache']).toBe('miss');
  expect(JSON.parse(after.body).lastPublished).toEqual(code === 0 ? expect.any(Number) : null);
  expect((await request('GET /api/services')).headers['x-cache']).toBe('hit');
});

it('does not repopulate metadata from an in-flight read after a catalog preview', async () => {
  const { request, runScript, cache } = fixture();
  const url = new URL('http://localhost/api/meta?gameId=demo&channel=stable');
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await request('POST /api/catalog', '{"dryRun":true}');
  let complete!: (value: string) => void;
  const pending = new Promise<string>((resolve) => {
    complete = resolve;
  });
  const old = cache.sendRead(res, url, () => pending);
  runScript.mock.calls[0][3].onExit(0);
  complete('old');
  await old;
  await cache.sendRead(res, url, () => 'new');
  expect(res.end).toHaveBeenLastCalledWith(JSON.stringify('new'));
});

it('clears catalog reads even when a direct write fails', async () => {
  const { cache, request } = fixture();
  const url = new URL('http://localhost/api/catalog');
  const res = { writeHead: vi.fn(), end: vi.fn() };
  const read = vi.fn(async () => 'cached');
  await cache.sendRead(res, url, read);
  vi.stubGlobal('fetch', async () => {
    await cache.sendRead(res, url, read);
    return new Response(null, { status: 404 });
  });
  const failed = await request('POST /api/catalog/delete', '{"id":"demo","confirm":true}');
  expect(failed.code).toBe(409);
  await cache.sendRead(res, url, read);
  expect(read).toHaveBeenCalledTimes(3);
});

it('pins a release to the named version and requires explicit confirmation', async () => {
  const { request, runScript } = fixture();
  const version = bumpVersion(JSON.parse(readFileSync('package.json', 'utf8')).version, 'minor');
  const release = (tag: string, confirm: unknown) =>
    request('POST /api/launcher/release', JSON.stringify({ level: 'minor', tag, confirm }));
  expect((await release('v0.0.0', true)).code).toBe(409);
  expect(runScript).not.toHaveBeenCalled();
  await release('v' + version, 'false');
  await release('v' + version, true);
  expect(runScript.mock.calls.map((call) => call[1])).toEqual([[version], [version, '--confirm']]);
});

it.each(['build', 'retag'])(
  'refuses stale %s targets before calling external tools',
  async (verb) => {
    const { request, runScript } = fixture();
    const res = await request('POST /api/launcher/' + verb, '{"tag":"v0.0.0","confirm":true}');
    expect(res.code).toBe(409);
    expect(runScript).not.toHaveBeenCalled();
  }
);
