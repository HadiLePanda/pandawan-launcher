import { buildSourceKey, readRaw, writeRaw } from './storage';
import { PLATFORMS, type Platform, type PlatformRelease } from '../types/api';

type BuildSource = Record<Platform | 'inputDir' | 'executable', string>;

export function readBuildSource(gameId: string, channel: string): BuildSource {
  const defaults = { executable: gameId + '.exe', inputDir: '', windows: '', macos: '' };
  try {
    const saved = JSON.parse(readRaw(buildSourceKey(gameId, channel)) ?? 'null');
    if (!saved || !Object.keys(defaults).every((key) => typeof saved[key] === 'string'))
      return defaults;
    return {
      executable: saved.executable,
      inputDir: saved.inputDir,
      windows: saved.windows,
      macos: saved.macos,
    };
  } catch {
    return defaults;
  }
}

export function buildPlan(
  gameId: string,
  channel: string,
  version: string,
  buildNumber: string,
  source: BuildSource,
  perPlatform: boolean,
  latest: Record<string, PlatformRelease>
) {
  const platforms: Partial<Record<Platform, string>> = {};
  if (perPlatform) {
    for (const platform of PLATFORMS) {
      const dir = source[platform].trim();
      if (dir) platforms[platform] = dir;
    }
  }
  const request = {
    gameId,
    channel,
    version: version.trim(),
    buildNumber: buildNumber.trim(),
    executable: source.executable.trim(),
    inputDir: perPlatform ? '' : source.inputDir.trim(),
    platforms,
  };
  return {
    request,
    previewKey: JSON.stringify([request, latest]),
    hasFolder: Boolean(request.inputDir || Object.keys(platforms).length),
  };
}

export function rememberBuildSource(request: ReturnType<typeof buildPlan>['request']) {
  const { gameId, channel, inputDir, executable, platforms } = request;
  writeRaw(
    buildSourceKey(gameId, channel),
    JSON.stringify({ inputDir, executable, windows: '', macos: '', ...platforms })
  );
}
