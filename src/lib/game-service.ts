import i18n from './i18n';
import { commands } from './commands';
import { Channel } from '@tauri-apps/api/core';
import type { VerifyProgress } from '@/types';
import { createDownloadChannel, type DownloadProgressSnapshot } from './download-channel';
import { unwrapResult } from './errors';
import type {
  GameInstallation,
  GameManifest,
  LauncherSettings,
  LaunchResult,
  VerificationResult,
} from '@/types';
import { resolveManifestForPlatform } from './catalog-service';
import { resolveBaseUrl } from './cdn';
import { detectPlatform, selectPlatformBuild } from './platform';
import type { GameInfo } from '@/types';

export interface PatchCallbacks {
  onProgress: (gameId: string, snapshot: DownloadProgressSnapshot) => void;
  onComplete: (gameId: string) => void;
  onError: (message: string) => void;
}

export interface PatchResult {
  manifest: GameManifest;
  installation: GameInstallation;
}

export async function patchGame(
  gameId: string,
  channel: string,
  callbacks: PatchCallbacks,
  checkedManifest?: GameManifest
): Promise<PatchResult> {
  const platformManifest = checkedManifest ?? (await resolveBuild(gameId, channel));
  const baseUrl = platformManifest.base_url ?? '';

  const downloadChannel = createDownloadChannel(gameId, callbacks);
  const installation = unwrapResult(
    await commands.installGame(platformManifest, baseUrl, downloadChannel)
  );
  return { manifest: platformManifest, installation };
}

/**
 * Narrow a manifest to this machine's build before handing it to the backend.
 *
 * Every command taking a `GameManifest` needs this, not just the two that
 * read files. A multi-platform manifest keeps the per-platform builds under
 * `platforms` with a null top-level `files`, and the Rust type is
 * `files: Vec<FileEntry>`, so passing the raw manifest through makes serde
 * reject the call ("invalid type: null, expected a sequence") before the
 * command runs. `install_game` and `verify_game` were narrowed for exactly
 * that reason; `check_game_update` was missed, so every update check on a
 * multi-platform build failed and left the card silently reporting "up to date".
 */
function toPlatformManifest(gameId: string, manifest: GameManifest): GameManifest {
  const build = selectPlatformBuild(manifest, detectPlatform(), supportedPlatformsFor(gameId));
  if (!build) {
    throw new Error(
      `No build of "${gameId}" is available for this platform (${detectPlatform() ?? 'unknown'}).`
    );
  }

  // Flat manifests published before the version-stamped layout carry no
  // base_url, so the build resolves to an empty string. The backend turns that
  // into "/" and rejects it as a relative URL, so the channel directory is the
  // only place its files can live.
  return {
    ...manifest,
    executable: build.executable,
    files: build.files,
    base_url: build.baseUrl || resolveBaseUrl(manifest),
    platforms: undefined,
  };
}

/**
 * The catalog's declared platforms for a game, used to decide whether a flat
 * (pre-platform) manifest can run here. Read from the last resolved catalog
 * rather than re-fetched.
 */
let lastSupportedPlatforms: Record<string, string[]> = {};

export function rememberSupportedPlatforms(games: GameInfo[]): void {
  const next: Record<string, string[]> = {};
  for (const game of games) {
    if (game.supportedPlatforms) next[game.id] = game.supportedPlatforms;
  }
  lastSupportedPlatforms = next;
}

function supportedPlatformsFor(gameId: string): string[] | undefined {
  return lastSupportedPlatforms[gameId];
}

export async function uninstallGame(gameId: string): Promise<void> {
  unwrapResult(await commands.uninstallGame(gameId));
}

export async function launchGame(gameId: string, gameName?: string): Promise<LaunchResult> {
  const result = unwrapResult(await commands.launchGame(gameId, gameName ?? null));
  if (!result.success) {
    throw new Error(result.message);
  }
  return result;
}

export async function closeGame(gameId: string): Promise<void> {
  unwrapResult(await commands.closeGame(gameId));
}

async function resolveBuild(gameId: string, channel: string, refresh = false) {
  const resolved = await resolveManifestForPlatform(gameId, channel, undefined, refresh);
  if (resolved.status === 'unavailable')
    throw new Error('No build of ' + gameId + ' is available for this platform.');
  const manifest = toPlatformManifest(gameId, resolved.manifest);
  if (manifest.game_id !== gameId || manifest.channel !== channel)
    throw new Error('Game or channel mismatch');
  return manifest;
}

export async function pendingUpdate(gameId: string, channel: string, refresh = true) {
  const manifest = await resolveBuild(gameId, channel, refresh);
  return unwrapResult(await commands.checkGameUpdate(gameId, manifest)) ? manifest : null;
}

export async function checkForUpdates(gameId: string, channel: string): Promise<boolean> {
  return (await pendingUpdate(gameId, channel, false)) !== null;
}

export async function verifyGame(
  gameId: string,
  channel: string,
  onProgress?: (row: VerifyProgress) => void
): Promise<VerificationResult> {
  const installation = unwrapResult(await commands.getGameInstallation(gameId));
  if (!installation) {
    throw new Error('Game is not installed');
  }
  const resolved = await resolveManifestForPlatform(gameId, channel);
  if (resolved.status === 'unavailable') {
    throw new Error('No build of ' + gameId + ' is available for this platform.');
  }
  const manifest = toPlatformManifest(gameId, resolved.manifest);

  if (
    manifest.version !== installation.installed_version ||
    manifest.build_number !== installation.installed_build ||
    installation.channel !== channel
  ) {
    throw new Error(i18n.t('verifyGameModal.differentBuild'));
  }
  const channelHandle = new Channel<VerifyProgress>();
  channelHandle.onmessage = (row) => onProgress?.(row);
  return unwrapResult(
    await commands.verifyGame(manifest, installation.install_path, channelHandle)
  );
}

export async function loadInstalledGames(): Promise<GameInstallation[]> {
  return unwrapResult(await commands.getInstalledGames());
}

export async function loadInstallation(gameId: string): Promise<GameInstallation | null> {
  return unwrapResult(await commands.getGameInstallation(gameId));
}

export async function loadSettings(): Promise<LauncherSettings> {
  return unwrapResult(await commands.getSettings());
}

export async function saveSettings(settings: LauncherSettings): Promise<void> {
  unwrapResult(await commands.saveSettings(settings));
}

/**
 * Open the folder picker.
 *
 * `start` is where the dialog opens. Pass the folder currently in use so
 * changing it is a short move rather than a full navigation; the backend
 * ignores it if that directory no longer exists.
 */
export async function selectInstallFolder(start?: string): Promise<string | null> {
  return unwrapResult(await commands.selectInstallFolder(start ?? null));
}

/** Open the games folder in the system file manager. The backend resolves it from the
 * settings, so nothing here names a path: the shell plugin's allowlist could not describe
 * a folder the user chose. */
export async function openGamesFolder(): Promise<void> {
  unwrapResult(await commands.openGamesFolder());
}

/** Open the log folder. The backend resolves it, so nothing here names a folder. */
export async function openLogsFolder(): Promise<void> {
  unwrapResult(await commands.openLogsFolder());
}

/** Open the store page. The address is a constant in the backend, so this takes no URL. */
export async function openStorePage(): Promise<void> {
  unwrapResult(await commands.openStorePage());
}

export async function cancelOperation(): Promise<void> {
  unwrapResult(await commands.cancelOperation());
}
