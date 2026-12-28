import { validatePin, validatePins } from './game-pins.mjs';

export function manifestPlatforms(manifest, id, channel) {
  if (manifest?.game_id !== id || (manifest.channel ?? 'stable') !== channel) {
    throw Error(`Manifest does not belong to ${id}/${channel}`);
  }
  validatePin({ version: manifest.version, build: manifest.build_number });
  const platforms = manifest.platforms ? Object.keys(manifest.platforms) : ['windows'];
  if (!platforms.length || platforms.some((name) => !['windows', 'macos'].includes(name))) {
    throw Error('Invalid manifest platforms');
  }
  return platforms;
}

// A channel can pin different builds per platform. Read each signed version once.
export async function checkPinnedBuilds({ id, channel, pins, origin, read }) {
  validatePins(pins);
  if (!Object.keys(pins).length) throw Error('Empty platform index');
  const versions = new Map();
  const builds = [];
  for (const [platform, { version, build }] of Object.entries(pins)) {
    const prefix = `games/${id}/${channel}/${version}`;
    if (!versions.has(version)) versions.set(version, await read(prefix + '/manifest.json'));
    const manifest = versions.get(version);
    const platforms = manifestPlatforms(manifest, id, channel);
    if (
      manifest.version !== version ||
      manifest.build_number !== build ||
      !platforms.includes(platform)
    ) {
      throw Error(`${platform}: manifest does not match ${version} build ${build}`);
    }
    const payload = manifest.platforms?.[platform] ?? manifest;
    const directory = manifest.platforms ? prefix + '/' + platform : prefix;
    if (payload.base_url?.replace(/\/$/, '') !== origin + '/' + directory) {
      throw Error(`${platform}: expected versioned files under ${directory}`);
    }
    if (
      !payload.executable ||
      !Array.isArray(payload.files) ||
      !payload.files.some((file) => file.path === payload.executable)
    ) {
      throw Error(`${platform}: missing executable in ${directory}`);
    }
    builds.push({ platform, version, build, directory, files: payload.files });
  }
  return builds;
}
