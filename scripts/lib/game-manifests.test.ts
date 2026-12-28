import { expect, it, vi } from 'vitest';
import { checkPinnedBuilds, manifestPlatforms } from './game-manifests.mjs';

const origin = 'https://example.invalid';
const pin = { version: '1.0.0', build: 1 };
const payload = {
  executable: 'game.exe',
  files: [{ path: 'game.exe' }],
  base_url: origin + '/games/demo/stable/1.0.0/',
};
const manifest = {
  game_id: 'demo',
  channel: 'stable',
  version: pin.version,
  build_number: 1,
  ...payload,
};
const target = { id: 'demo', channel: 'stable', origin, pins: { windows: pin } };

it('checks both platforms against one signed version', async () => {
  const read = vi.fn(async () => ({
    ...manifest,
    platforms: {
      windows: { ...payload, base_url: payload.base_url + 'windows/' },
      macos: { ...payload, base_url: payload.base_url + 'macos/' },
    },
  }));
  expect(
    await checkPinnedBuilds({ ...target, pins: { windows: pin, macos: pin }, read })
  ).toHaveLength(2);
  expect(read).toHaveBeenCalledExactlyOnceWith('games/demo/stable/1.0.0/manifest.json');
});

it('validates every retained platform before backfill', async () => {
  const read = vi.fn(async (key: string) => {
    if (key.includes('/0.9.0/')) throw Error('missing versioned manifest');
    return manifest;
  });
  await expect(
    checkPinnedBuilds({
      ...target,
      pins: { windows: pin, macos: { version: '0.9.0', build: 0 } },
      read,
    })
  ).rejects.toThrow(/missing/);
});

it.each([
  { game_id: 'other' },
  { channel: 'alpha' },
  { version: '1.0.1' },
  { build_number: 2 },
  { files: [] },
  { platforms: { macos: payload } },
  { base_url: undefined },
])('refuses mismatched build %j', async (change) => {
  await expect(
    checkPinnedBuilds({ ...target, read: async () => ({ ...manifest, ...change }) })
  ).rejects.toThrow();
});

it('rejects invalid root identity and unsafe version paths', () => {
  expect(() => manifestPlatforms(manifest, 'other', 'stable')).toThrow();
  expect(() => manifestPlatforms({ ...manifest, version: '../bad' }, 'demo', 'stable')).toThrow();
});
