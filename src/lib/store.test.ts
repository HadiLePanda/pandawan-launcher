import { loadCatalog } from './catalog-service';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import {
  checkForUpdates as serviceCheckForUpdates,
  loadInstallation,
  loadInstalledGames,
  pendingUpdate,
  launchGame,
  patchGame,
} from './game-service';
import {
  notifyInstallComplete,
  notifyUpdateAvailable,
  notifyUpdateComplete,
} from './notifications';
import type { Game, GameInfo, GameInstallation, LauncherSettings } from '@/types';

vi.mock('./game-service', () => ({
  checkForUpdates: vi.fn(),
  loadInstallation: vi.fn(),
  loadInstalledGames: vi.fn(),
  saveSettings: vi.fn(),
  uninstallGame: vi.fn(),
  pendingUpdate: vi.fn(),
  launchGame: vi.fn(),
  patchGame: vi.fn(),
  rememberSupportedPlatforms: vi.fn(),
}));

vi.mock('./catalog-service', () => ({
  loadCatalog: vi.fn(),
}));

vi.mock('./news-service', () => ({
  loadNews: vi.fn(),
}));

vi.mock('./notifications', () => ({
  notifyInstallComplete: vi.fn(),
  notifyUpdateAvailable: vi.fn(),
  notifyUpdateComplete: vi.fn(),
}));

function makeGameInfo(overrides?: Partial<GameInfo>): GameInfo {
  return {
    id: 'game-1',
    channel: 'stable',
    name: 'Example Game',
    description: '',
    developer: 'Pandawan Corp',
    genre: [],
    iconUrl: '',
    bannerUrl: '',
    screenshots: [],
    version: '1.0.0',
    sizeBytes: 0,
    isAvailableOnThisPlatform: true,
    releaseDate: '2026-01-01',
    ...overrides,
  };
}

function makeGame(overrides?: Partial<Game>): Game {
  return {
    info: makeGameInfo(),
    installation: null,
    status: 'installed',
    hasUpdate: false,
    ...overrides,
  };
}

function makeInstallation(): GameInstallation {
  return {
    game_id: 'game-1',
    installed_version: '1.1.0',
    installed_build: 2,
    channel: 'stable',
    install_path: 'C:/games/game-1',
    installed_files: {},
    installed_at: '2026-01-01T00:00:00Z',
    last_played: null,
    total_playtime_seconds: 0,
    executable: 'game.exe',
  };
}

function makeSettings(overrides?: Partial<LauncherSettings>): LauncherSettings {
  return {
    gamesInstallPath: null,
    maxDownloadSpeed: null,
    maxConcurrentDownloads: 4,
    autoUpdateLauncher: true,
    closeToTray: true,
    trayHintShown: false,
    language: 'en',
    theme: 'adaptive',
    notifyGameUpdates: true,
    notifyDownloadComplete: true,
    ...overrides,
  };
}

// Focused coverage for the hasUpdate false -> true notification gating in
// store.ts (setGameHasUpdate / runPatchFlow). The rest of the store is
// intentionally out of scope here.
describe('store update-notification gating', () => {
  let store: typeof import('./store');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    (patchGame as Mock).mockResolvedValue({ installation: makeInstallation() });
    store = await import('./store');
    store.useLauncherStore.setState({
      games: [makeGame()],
      settings: makeSettings(),
    });
  });

  it('rescans installations when changing folders and restoring the default', async () => {
    const { setSettings } = store.useLauncherStore.getState();
    vi.mocked(loadInstalledGames)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeInstallation()]);
    await setSettings(makeSettings({ gamesInstallPath: 'D:/empty' }));
    expect(store.useLauncherStore.getState().games[0]?.status).toBe('not_installed');
    await setSettings(makeSettings());
    expect(store.useLauncherStore.getState().games[0]?.status).toBe('installed');
  });

  it('notifies exactly once across repeated detections of the same update', async () => {
    (serviceCheckForUpdates as Mock).mockResolvedValue(true);
    const { checkForUpdates } = store.useLauncherStore.getState();

    expect(await checkForUpdates('game-1', 'stable')).toBe(true);
    expect(await checkForUpdates('game-1', 'stable')).toBe(true);

    expect(notifyUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(notifyUpdateAvailable).toHaveBeenCalledWith('Example Game', true);
  });

  it('does not notify when no update is found', async () => {
    (serviceCheckForUpdates as Mock).mockResolvedValue(false);
    const { checkForUpdates } = store.useLauncherStore.getState();

    expect(await checkForUpdates('game-1', 'stable')).toBe(false);

    expect(notifyUpdateAvailable).not.toHaveBeenCalled();
  });

  it('notifies again when a new update is detected after the game updated', async () => {
    (serviceCheckForUpdates as Mock).mockResolvedValue(true);
    const { checkForUpdates, updateGame } = store.useLauncherStore.getState();

    await checkForUpdates('game-1', 'stable');
    expect(notifyUpdateAvailable).toHaveBeenCalledTimes(1);

    // Applying the update resets hasUpdate to false...
    await updateGame('game-1', 'stable');
    expect(notifyUpdateComplete).toHaveBeenCalledTimes(1);
    expect(notifyUpdateComplete).toHaveBeenCalledWith('Example Game', true);
    expect(store.useLauncherStore.getState().games[0]!.hasUpdate).toBe(false);

    // ...so a later re-detection is a new transition and notifies again.
    await checkForUpdates('game-1', 'stable');
    expect(notifyUpdateAvailable).toHaveBeenCalledTimes(2);
  });

  it('passes the notifyGameUpdates toggle through to the notification helper', async () => {
    (serviceCheckForUpdates as Mock).mockResolvedValue(true);
    store.useLauncherStore.setState({ settings: makeSettings({ notifyGameUpdates: false }) });
    const { checkForUpdates } = store.useLauncherStore.getState();

    await checkForUpdates('game-1', 'stable');

    expect(notifyUpdateAvailable).toHaveBeenCalledWith('Example Game', false);
  });

  it('passes the notifyDownloadComplete toggle through on install completion', async () => {
    store.useLauncherStore.setState({
      games: [makeGame({ status: 'not_installed' })],
      settings: makeSettings({ notifyDownloadComplete: false }),
    });
    const { installGame } = store.useLauncherStore.getState();

    await installGame('game-1', 'stable');

    expect(notifyInstallComplete).toHaveBeenCalledTimes(1);
    expect(notifyInstallComplete).toHaveBeenCalledWith('Example Game', false);
  });
});

// Focused coverage for refreshInstallation, which re-fetches one installation
// record (playtime/last played) after a game exits.
describe('store refreshInstallation', () => {
  let store: typeof import('./store');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    store = await import('./store');
    store.useLauncherStore.setState({
      games: [makeGame({ installation: makeInstallation() })],
      settings: makeSettings(),
    });
  });

  it('replaces the cached installation record with the refreshed one', async () => {
    const refreshed: GameInstallation = {
      ...makeInstallation(),
      total_playtime_seconds: 45000,
      last_played: '2026-08-03T12:00:00Z',
    };
    (loadInstallation as Mock).mockResolvedValue(refreshed);

    await store.useLauncherStore.getState().refreshInstallation('game-1');

    expect(loadInstallation).toHaveBeenCalledWith('game-1');
    expect(store.useLauncherStore.getState().games[0]!.installation).toEqual(refreshed);
  });

  it('keeps the cached record and does not throw when the fetch fails', async () => {
    (loadInstallation as Mock).mockRejectedValue(new Error('backend gone'));

    await expect(
      store.useLauncherStore.getState().refreshInstallation('game-1')
    ).resolves.toBeUndefined();

    expect(store.useLauncherStore.getState().games[0]!.installation).toEqual(makeInstallation());
  });

  it('keeps the cached record when the backend returns no installation', async () => {
    (loadInstallation as Mock).mockResolvedValue(null);

    await store.useLauncherStore.getState().refreshInstallation('game-1');

    expect(store.useLauncherStore.getState().games[0]!.installation).toEqual(makeInstallation());
  });
});

describe('store loadGames update checks', () => {
  let store: typeof import('./store');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    (loadInstalledGames as Mock).mockResolvedValue([makeInstallation()]);
    (serviceCheckForUpdates as Mock).mockResolvedValue(false);
    store = await import('./store');
    store.useLauncherStore.setState({
      games: [makeGame()],
      settings: makeSettings(),
    });
  });

  it.each([true, false])('hides local test games by default (dev=%s)', async (dev) => {
    vi.stubEnv('DEV', dev);
    vi.stubEnv('VITE_SHOW_TEST_GAMES', undefined);
    try {
      vi.mocked(loadInstalledGames).mockResolvedValueOnce([
        makeInstallation(),
        { ...makeInstallation(), game_id: 'pandawan-test-game' },
      ]);
      const get = store.useLauncherStore.getState;
      await get().loadGames();
      expect(get().games.map((g) => g.info.id)).toEqual(['game-1']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('clears installation data on uninstall and ignores a late update check', async () => {
    const get = store.useLauncherStore.getState;
    store.useLauncherStore.setState({
      games: [makeGame({ installation: makeInstallation(), hasUpdate: true })],
    });
    let finish!: (available: boolean) => void;
    vi.mocked(serviceCheckForUpdates).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const pending = get().checkForUpdates('game-1', 'stable');
    await get().uninstallGame('game-1');
    finish(true);
    await pending;
    expect(get().games[0]).toMatchObject({
      status: 'not_installed',
      installation: null,
      hasUpdate: false,
    });
    expect(notifyUpdateAvailable).not.toHaveBeenCalled();
  });

  it('opens installed games before slow catalog and update checks finish', async () => {
    const get = store.useLauncherStore.getState;
    store.useLauncherStore.setState({ games: [] });
    let finishCatalog!: () => void;
    let finishCheck!: () => void;
    vi.mocked(loadCatalog).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCatalog = () =>
          resolve({
            games: [makeGameInfo()],
            catalog: { schemaVersion: '1', games: [], lastUpdated: '' },
            source: 'remote',
          });
      })
    );
    vi.mocked(serviceCheckForUpdates).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCheck = () => resolve(true);
      })
    );
    await get().loadLibrary();
    expect(get().games[0]).toMatchObject({ status: 'installed', installation: makeInstallation() });
    finishCatalog();
    await vi.waitFor(() => expect(get().games[0]?.info.name).toBe('Example Game'));
    finishCheck();
    await vi.waitFor(() => expect(get().games[0]?.hasUpdate).toBe(true));
    expect(get().games).toHaveLength(1);
  });

  it('keeps local games through an empty catalog retry without duplicating them on reconnect', async () => {
    const running = makeGame({ installation: makeInstallation(), status: 'running' });
    store.useLauncherStore.setState({
      games: [running, makeGame({ info: makeGameInfo({ id: 'gone' }), status: 'not_installed' })],
    });
    const catalog = { schemaVersion: '1', games: [], lastUpdated: '' };
    vi.mocked(loadCatalog)
      .mockResolvedValueOnce({ games: [], catalog, source: 'embedded', unreachable: true })
      .mockResolvedValueOnce({
        games: [makeGameInfo({ name: 'New name' })],
        catalog,
        source: 'remote',
      });
    const get = store.useLauncherStore.getState;
    await get().loadCatalog();
    expect(get().games).toEqual([running]);
    await get().loadCatalog();
    expect(get().games).toEqual([{ ...running, info: makeGameInfo({ name: 'New name' }) }]);
  });
  it('keeps the installed channel when the catalog is offline', async () => {
    store.useLauncherStore.setState({ games: [] });
    vi.mocked(loadInstalledGames).mockResolvedValue([{ ...makeInstallation(), channel: 'alpha' }]);
    await store.useLauncherStore.getState().loadGames();
    expect(serviceCheckForUpdates).toHaveBeenCalledWith('game-1', 'alpha');
  });
  it('checks installed games on every library load', async () => {
    await store.useLauncherStore.getState().loadGames();

    expect(serviceCheckForUpdates).toHaveBeenCalledTimes(1);
    expect(serviceCheckForUpdates).toHaveBeenCalledWith('game-1', 'stable');
  });

  it('ignores a disabled check from old settings', async () => {
    const legacySettings = { ...makeSettings(), autoUpdateGames: false };
    store.useLauncherStore.setState({ settings: legacySettings });

    await store.useLauncherStore.getState().loadGames();

    expect(loadInstalledGames).toHaveBeenCalledTimes(1);
    expect(serviceCheckForUpdates).toHaveBeenCalledTimes(1);
  });

  it('checks before preferences finish loading', async () => {
    store.useLauncherStore.setState({ settings: null });

    await store.useLauncherStore.getState().loadGames();

    expect(serviceCheckForUpdates).toHaveBeenCalledTimes(1);
  });
});

describe('Play with an isolated installation', () => {
  let play: () => Promise<void>;
  let started: string[];
  beforeEach(async (ctx) => {
    vi.resetModules();
    vi.clearAllMocks();
    const dir = mkdtempSync(join(tmpdir(), 'pandawan-play-'));
    ctx.onTestFinished(() => {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    });
    const exe = join(dir, 'demo.cjs');
    writeFileSync(exe, "console.log('old')");
    started = [];
    const { useLauncherStore } = await import('./store');
    const installation = { ...makeInstallation(), install_path: dir, executable: 'demo.cjs' };
    useLauncherStore.setState({ games: [makeGame({ installation, hasUpdate: true })] });
    play = () => useLauncherStore.getState().launchGame('game-1');
    (pendingUpdate as Mock).mockResolvedValue({ build_number: 3 });
    (patchGame as Mock).mockImplementation(async () => {
      writeFileSync(exe, "console.log('new')");
      return { installation: { ...installation, installed_build: 3 } };
    });
    (launchGame as Mock).mockImplementation(async () => {
      started.push(execFileSync(process.execPath, [exe], { cwd: dir, encoding: 'utf8' }).trim());
    });
  });
  it('patches the checked build before starting once on double Play', async () => {
    await Promise.all([play(), play()]);
    expect(patchGame).toHaveBeenCalledWith('game-1', 'stable', expect.anything(), {
      build_number: 3,
    });
    expect(started).toEqual(['new']);
  });
  it('plays the current build without a download', async () => {
    vi.mocked(pendingUpdate).mockResolvedValue(null);
    await play();
    expect(started).toEqual(['old']);
    expect(patchGame).not.toHaveBeenCalled();
  });
  it('starts the installed build when offline despite a cached update', async () => {
    vi.mocked(pendingUpdate).mockRejectedValue(new Error('offline'));
    await play();
    expect(started).toEqual(['old']);
  });
  it('ignores a late check after starting offline', async () => {
    vi.useFakeTimers();
    let finish!: (m: unknown) => void;
    (pendingUpdate as Mock).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const attempt = play();
    await vi.advanceTimersByTimeAsync(5000);
    await attempt;
    finish({ build_number: 3 });
    await Promise.resolve();
    expect(started).toEqual(['old']);
    expect(patchGame).not.toHaveBeenCalled();
  });
  it.each(['cancelled', 'disk full'])('stops on %s and permits retry', async (reason) => {
    vi.mocked(patchGame).mockRejectedValueOnce(new Error(reason));
    await play();
    expect(started).toEqual([]);
    await play();
    expect(started).toEqual(['new']);
  });
});

it('replaces only the pending notification for the game that finished updating', async () => {
  const { useLauncherStore: store } = await import('./store');
  store.setState({ notifications: [] });
  const send = (gameId: string, status: 'available' | 'complete') =>
    store.getState().pushNotification({ title: 'Game', body: status, update: { gameId, status } });
  send('a', 'available');
  send('b', 'available');
  send('a', 'complete');
  expect(store.getState().notifications.map((n) => n.update)).toEqual([
    { gameId: 'a', status: 'complete' },
    { gameId: 'b', status: 'available' },
  ]);
});
