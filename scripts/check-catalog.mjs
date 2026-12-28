import { execFileSync } from 'node:child_process';
import { isDevelopmentGame } from '../src/lib/catalog-visibility.ts';
import { catalogGameId } from './lib/catalog-edit.mjs';
import { validateCatalog } from './lib/catalog-merge.mjs';
import { checkPinnedBuilds, manifestPlatforms } from './lib/game-manifests.mjs';
import { CHANNELS } from './lib/metadata-fields.mjs';
import { CATALOG_KEY } from './lib/r2-keys.mjs';
import { r2Config, repoRoot } from './lib/r2.mjs';
import { readSignedJson } from './lib/signed-document.mjs';
import { publicKeyPath } from './lib/updater-key.mjs';

async function checkChannel(game, channel, { origin, read, list }) {
  const { id } = game;
  const prefix = `games/${id}/${channel}`;
  const root = await read(prefix + '/manifest.json');
  const platforms = manifestPlatforms(root, id, channel);
  const pins = await read(prefix + '/latest.json');
  const builds = await checkPinnedBuilds({ id, channel, pins, origin, read });
  for (const platform of platforms) {
    const pin = pins[platform];
    if (pin?.version !== root.version || pin.build !== root.build_number) {
      throw Error(`${prefix}: ${platform} disagrees with channel manifest`);
    }
  }
  if (channel === game.channel && game.supportedPlatforms?.some((p) => !Object.hasOwn(pins, p))) {
    throw Error(`${prefix}: missing advertised platform`);
  }
  const sizes = new Map(
    (await list(prefix + '/')).map(([key, size]) => [decodeURIComponent(key), size])
  );
  for (const { directory, files } of builds) {
    const paths = new Set();
    for (const file of files) {
      const key = directory + '/' + file.url;
      if (
        typeof file.path !== 'string' ||
        file.path !== file.url ||
        paths.has(file.path) ||
        file.path.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\\')) ||
        !/^[a-f0-9]{64}$/.test(file.hash) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0
      ) {
        throw Error(`Invalid file entry: ${key}`);
      }
      paths.add(file.path);
      if (sizes.get(key) !== file.size) throw Error(`Missing or wrong size: ${key}`);
    }
  }
  return builds.reduce((sum, b) => sum + b.files.length, 0);
}

export async function checkCatalog(options) {
  const catalog = await options.read(CATALOG_KEY);
  const error = validateCatalog(catalog);
  if (error) throw Error(error);
  const seen = new Set();
  for (const game of catalog.games) {
    const { id, channel, availableChannels = [] } = game;
    if (catalogGameId(id).id !== id || seen.has(id)) throw Error(`Invalid or duplicate id: ${id}`);
    seen.add(id);
    if (isDevelopmentGame(game) && !options.includeDev) {
      console.warn(`Skipped development game still in public catalog: ${id}`);
      continue;
    }
    if (!Array.isArray(availableChannels)) throw Error(`Invalid channels: ${id}`);
    for (const name of new Set([channel, ...availableChannels])) {
      if (!CHANNELS.includes(name)) throw Error(`Invalid channel: ${id}/${name}`);
      const count = await checkChannel(game, name, options);
      console.log(`${id}/${name}: ${count} files checked`);
    }
  }
}

if (import.meta.main) {
  const { bucket, endpoint, cdnOrigin } = r2Config();
  try {
    await checkCatalog({
      includeDev: process.argv.includes('--include-dev'),
      origin: cdnOrigin,
      read: (key) => readSignedJson(cdnOrigin + '/' + key, publicKeyPath(repoRoot)),
      // Windows console encodings can corrupt Unicode keys in plain s3 ls output.
      list: (prefix) =>
        JSON.parse(
          execFileSync(
            'aws',
            [
              's3api',
              'list-objects-v2',
              '--bucket',
              bucket,
              '--prefix',
              prefix,
              '--endpoint-url',
              endpoint,
              '--encoding-type',
              'url',
              '--query',
              'Contents[].[Key,Size]',
              '--output',
              'json',
            ],
            { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
          )
        ) ?? [],
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
