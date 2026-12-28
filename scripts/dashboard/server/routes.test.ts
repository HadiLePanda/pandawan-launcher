import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.mjs';
import { createCache } from './cache.mjs';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function fixture() {
  const status = vi.fn(async () => ({ running: false }));
  const runScript = vi.fn();
  const routes = createRoutes({
    ...createCache(),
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
  return { status, request, runScript };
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
