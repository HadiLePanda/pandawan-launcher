import { expect, it, vi } from 'vitest';
import { checkCatalog } from '../check-catalog.mjs';

function fixture() {
  const origin = 'https://cdn.example';
  const game = {
    id: 'demo',
    channel: 'stable',
    supportedPlatforms: ['windows'],
    availableChannels: ['stable'],
    developmentOnly: false,
  };
  const prefix = 'games/demo/stable';
  const directory = prefix + '/1.0.0';
  const file = { path: 'game.exe', url: 'game.exe', hash: '1'.repeat(64), size: 42 };
  const manifest = {
    game_id: 'demo',
    channel: 'stable',
    version: '1.0.0',
    build_number: 1,
    base_url: origin + '/' + directory,
    executable: file.path,
    files: [file],
  };
  const docs = new Map<string, unknown>([
    ['launcher/catalog.json', { games: [game] }],
    [prefix + '/manifest.json', { ...manifest }],
    [prefix + '/latest.json', { windows: { version: '1.0.0', build: 1 } }],
    [directory + '/manifest.json', manifest],
  ]);
  const read = vi.fn(async (key: string) => {
    if (!docs.has(key)) throw Error('Missing ' + key);
    return docs.get(key);
  });
  const list = vi.fn(() => [[directory + '/game.exe', 42]]);
  return { options: { origin, read, list }, game, docs, directory, file };
}

it('checks each advertised channel and lists the shared prefix once', async () => {
  const { options, game } = fixture();
  game.availableChannels.push('alpha');
  await expect(checkCatalog(options)).rejects.toThrow('demo/alpha/manifest.json');
  expect(options.list).toHaveBeenCalledExactlyOnceWith('games/demo/stable/');
});

it('checks development entries only on request', async () => {
  const { options, game, docs, directory } = fixture();
  game.developmentOnly = true;
  docs.delete(directory + '/manifest.json');
  await checkCatalog(options);
  expect(options.read).toHaveBeenCalledTimes(1);
  await expect(checkCatalog({ ...options, includeDev: true })).rejects.toThrow(
    '1.0.0/manifest.json'
  );
});

it.each([0, 41])('rejects missing or truncated objects (%i)', async (size) => {
  const { options, directory } = fixture();
  options.list.mockReturnValue(size ? [[directory + '/game.exe', size]] : []);
  await expect(checkCatalog(options)).rejects.toThrow('Missing or wrong size');
});

it('rejects unsafe file references', async () => {
  const { options, file } = fixture();
  file.url = '../game.exe';
  await expect(checkCatalog(options)).rejects.toThrow('Invalid file entry');
});

it('rejects advertised platforms without pins', async () => {
  const { options, game } = fixture();
  game.supportedPlatforms.push('macos');
  await expect(checkCatalog(options)).rejects.toThrow('missing advertised platform');
});

it('rejects drift between the root manifest and pins', async () => {
  const { options, docs } = fixture();
  const key = 'games/demo/stable/manifest.json';
  docs.set(key, { ...(docs.get(key) as object), build_number: 2 });
  await expect(checkCatalog(options)).rejects.toThrow('disagrees');
});

it('matches encoded Unicode keys without decoding literal percent escapes twice', async () => {
  const { options, docs, directory, file } = fixture();
  const path = 'fran�ais%20.exe';
  file.path = file.url = path;
  const key = directory + '/manifest.json';
  docs.set(key, { ...(docs.get(key) as object), executable: path });
  options.list.mockReturnValue([[encodeURIComponent(directory + '/' + path), 42]]);
  await checkCatalog(options);
});
