import { create } from 'zustand';
import { isVisibleGame } from './catalog-visibility';
import type { GameManifest, Game, GameInstallation, LauncherSettings, NewsItem } from '@/types';
import * as catalogService from './catalog-service';
import * as newsService from './news-service';
import * as gameService from './game-service';
import { logger } from './logger';
import i18n from './i18n';
import {
  notifyInstallComplete,
  notifyUpdateAvailable,
  notifyUpdateComplete,
} from './notifications';
import type { DownloadProgressSnapshot } from './download-channel';
import { CommandError } from './errors';
import { emptyFilters, type GameFilters } from './game-filters';
import { loadAvatarId, saveAvatarId } from './avatars';
import { loadUnpinnedGameIds, saveUnpinnedGameIds } from './pins';
import {
  loadChannelOverrides,
  resolveChannel,
  saveChannelOverrides,
  setChannelOverride,
  type Channel,
} from './channels';

export interface LauncherNotification {
  update?: { gameId: string; status: 'available' | 'complete' };
  id: string;
  title: string;
  body: string;
  date: string;
  read: boolean;
}

/**
 * A transfer that reached 100% and is waiting to be dismissed. Kept apart from
 * `activeDownloads` so "is anything running" and "what has happened this
 * session" stay two different questions, each with one owner.
 */
export interface FinishedDownload {
  gameId: string;
  name: string;
  iconUrl?: string;
  bannerUrl?: string;
  totalBytes: number;
  /** When it finished, for the row's timestamp. */
  finishedAt: number;
}

type SetState = (fn: (state: LauncherState) => Partial<LauncherState>) => void;

type GetState = () => LauncherState;

interface LauncherState {
  installingLauncher: boolean;
  pendingUninstalls: number;
  games: Game[];
  news: NewsItem[];
  newsUnavailable: boolean;
  error: string | null;
  activeDownloads: Map<string, DownloadProgressSnapshot>;
  /** Transfers that finished this session, newest last. Dismissed by the X. */
  finishedDownloads: FinishedDownload[];
  /** A cancel has been sent and the backend is winding down. */
  cancelling: boolean;
  settings: LauncherSettings | null;
  catalogSource: 'remote' | 'cache' | 'local' | 'embedded' | null;
  catalogUnreachable: boolean;
  gameFilters: GameFilters;
  notifications: LauncherNotification[];
  avatarId: string;
  unpinnedGameIds: string[];
  /** Per-game channel the player chose, keyed by game id. Absent = use the catalog's. */
  channelOverrides: Record<string, Channel>;

  // Actions
  setAvatarId: (avatarId: string) => void;
  toggleGamePinned: (gameId: string) => void;
  setGameChannel: (gameId: string, channel: Channel) => void;
  /** Channel currently in effect for a game: override, else the catalog's. */
  channelFor: (gameId: string, catalogChannel: string) => string;
  pushNotification: (notification: Omit<LauncherNotification, 'id' | 'date' | 'read'>) => void;
  markAllNotificationsRead: () => void;
  /** Remove one notification, read or not. */
  dismissNotification: (id: string) => void;
  clearNotifications: () => void;
  updateGameStatus: (
    gameId: string,
    status: Game['status'],
    installation?: GameInstallation
  ) => void;
  setDownloadProgress: (gameId: string, snapshot: DownloadProgressSnapshot) => void;
  removeDownload: (gameId: string) => void;
  /** Move a finished transfer to the finished list, so its row survives. */
  completeDownload: (gameId: string) => void;
  /** Dismiss one finished row. */
  dismissFinishedDownload: (gameId: string) => void;
  setSettings: (settings: LauncherSettings) => Promise<void>;
  setError: (error: string | null) => void;
  clearError: () => void;
  setGameFilters: (partial: Partial<GameFilters>) => void;

  // Async actions
  loadCatalog: () => Promise<void>;
  loadNews: () => Promise<void>;
  loadLibrary: () => Promise<void>;
  loadGames: () => Promise<void>;
  loadSettings: () => Promise<void>;
  installGame: (gameId: string, channel: string) => Promise<void>;
  updateGame: (gameId: string, channel: string) => Promise<void>;
  launchGame: (gameId: string) => Promise<void>;
  closeGame: (gameId: string) => Promise<void>;
  uninstallGame: (gameId: string) => Promise<void>;
  checkForUpdates: (gameId: string, channel: string) => Promise<boolean>;
  refreshUpdateStatus: () => Promise<void>;
  refreshInstallation: (gameId: string) => Promise<void>;
  cancelOperation: () => Promise<void>;
}

export const useLauncherStore = create<LauncherState>((set, get) => ({
  installingLauncher: false,
  pendingUninstalls: 0,
  games: [],
  news: [],
  newsUnavailable: false,
  error: null,
  activeDownloads: new Map(),
  finishedDownloads: [],
  cancelling: false,
  settings: null,
  catalogSource: null,
  catalogUnreachable: false,
  gameFilters: emptyFilters,
  notifications: [],
  avatarId: loadAvatarId(),
  unpinnedGameIds: loadUnpinnedGameIds(),
  channelOverrides: loadChannelOverrides(),

  channelFor: (gameId, catalogChannel) =>
    resolveChannel(gameId, catalogChannel, get().channelOverrides),

  setGameChannel: (gameId, channel) =>
    set((state) => {
      const game = state.games.find((g) => g.info.id === gameId);
      // An installed game knows which channel it came from; that is the
      // publisher's channel for it, and matching it clears a redundant override.
      // A game not in the list has no catalog entry to compare against, so fall
      // back to stable rather than guessing.
      const catalogChannel = game?.info.channel ?? 'stable';
      const next = setChannelOverride(state.channelOverrides, gameId, channel, catalogChannel);
      saveChannelOverrides(next);
      return { channelOverrides: next };
    }),

  setAvatarId: (avatarId) => {
    saveAvatarId(avatarId);
    set({ avatarId });
  },

  toggleGamePinned: (gameId) =>
    set((state) => {
      const unpinned = state.unpinnedGameIds.includes(gameId)
        ? state.unpinnedGameIds.filter((id) => id !== gameId)
        : [...state.unpinnedGameIds, gameId];
      saveUnpinnedGameIds(unpinned);
      return { unpinnedGameIds: unpinned };
    }),

  pushNotification: (notification) =>
    set((state) => ({
      notifications: [
        { ...notification, id: crypto.randomUUID(), date: new Date().toISOString(), read: false },
        ...state.notifications.filter(
          (n) =>
            !notification.update ||
            n.update?.status !== 'available' ||
            n.update.gameId !== notification.update.gameId
        ),
      ],
    })),

  markAllNotificationsRead: () =>
    set((state) => ({
      notifications: state.notifications.map((n) => (n.read ? n : { ...n, read: true })),
    })),

  dismissNotification: (id) =>
    set((state) => ({ notifications: state.notifications.filter((n) => n.id !== id) })),

  clearNotifications: () => set({ notifications: [] }),

  updateGameStatus: (gameId, status, installation) => {
    set((state) => ({
      games: state.games.map((g) => {
        if (g.info.id !== gameId) return g;
        if (status === 'not_installed')
          return { ...g, status, installation: null, hasUpdate: false };
        return { ...g, status, installation: installation ?? g.installation };
      }),
    }));
  },

  setDownloadProgress: (gameId, snapshot) => {
    set((state) => {
      const newDownloads = new Map(state.activeDownloads);
      newDownloads.set(gameId, snapshot);
      return { activeDownloads: newDownloads };
    });
  },

  removeDownload: (gameId) => {
    set((state) => {
      const newDownloads = new Map(state.activeDownloads);
      newDownloads.delete(gameId);
      return {
        activeDownloads: newDownloads,
        // reset here too: it is only cleared in cancelOperation's catch, so a
        // cancel that succeeded left every cancel button spinning forever.
        cancelling: false,
      };
    });
  },

  completeDownload: (gameId) => {
    set((state) => {
      const snapshot = state.activeDownloads.get(gameId);
      const game = state.games.find((g) => g.info.id === gameId);
      if (!snapshot) return {};
      const newDownloads = new Map(state.activeDownloads);
      newDownloads.delete(gameId);
      return {
        activeDownloads: newDownloads,
        cancelling: false,
        // Re-completing the same game replaces its row instead of stacking a
        // second one: a row per attempt is history nobody asked for.
        finishedDownloads: [
          ...state.finishedDownloads.filter((f) => f.gameId !== gameId),
          {
            gameId,
            name: game?.info.name ?? gameId,
            iconUrl: game?.info.iconUrl,
            bannerUrl: game?.info.bannerUrl,
            totalBytes: snapshot.totalBytes,
            finishedAt: Date.now(),
          },
        ],
      };
    });
  },

  dismissFinishedDownload: (gameId) =>
    set((state) => ({
      finishedDownloads: state.finishedDownloads.filter((f) => f.gameId !== gameId),
    })),

  setError: (error) => set({ error }),
  clearError: () => set({ error: null }),
  setGameFilters: (partial) =>
    set((state) => ({ gameFilters: { ...state.gameFilters, ...partial } })),

  setSettings: async (settings) => {
    try {
      const folderChanged = get().settings?.gamesInstallPath !== settings.gamesInstallPath;
      await gameService.saveSettings(settings);
      set({ settings, error: null });
      if (folderChanged) await get().loadGames();
    } catch (err) {
      // Rethrown: Settings.tsx closes its dialog on success, so swallowing this
      // made a failed save look like it worked and the catch there was dead code.
      handleStoreError(err, set, 'setSettings');
      throw err;
    }
  },

  loadSettings: async () => {
    set({ error: null });
    try {
      const settings = await gameService.loadSettings();
      set({ settings });
    } catch (err) {
      handleStoreError(err, set, 'loadSettings');
    }
  },

  loadCatalog: async () => {
    set({ error: null, catalogSource: null, catalogUnreachable: false });
    try {
      const { games, source, unreachable } = await catalogService.loadCatalog();
      // The catalog names games; it says nothing about what is installed. Rebuilding
      // every entry as not_installed wiped install state, playtime and a running
      // game's status on every stale-refresh or retry, so carry what the store
      // already knows for each id and only take the fresh info from the catalog.
      set((state) => {
        const existing = new Map(state.games.map((game) => [game.info.id, game]));
        const refreshed = games.map<Game>((info) => {
          const previous = existing.get(info.id);
          existing.delete(info.id);
          return previous
            ? { ...previous, info }
            : { info, installation: null, status: 'not_installed', hasUpdate: false };
        });
        // A partial catalog cannot tell us that a local game was removed.
        const local = [...existing.values()].filter((game) => game.status !== 'not_installed');
        return {
          games: [...refreshed, ...local],
          catalogSource: source,
          catalogUnreachable: !!unreachable,
        };
      });
      gameService.rememberSupportedPlatforms(get().games.map((game) => game.info));
    } catch (err) {
      handleStoreError(err, set, 'loadCatalog');
      set({ catalogSource: null, catalogUnreachable: true });
    }
  },

  loadNews: async () => {
    try {
      const { items, unavailable } = await newsService.loadNews();
      set({ news: items, newsUnavailable: unavailable });
    } catch (err) {
      set({ newsUnavailable: true });
      logger.warn('Failed to load news', { error: String(err) });
    }
  },

  loadLibrary: async () => {
    const catalog = get().loadCatalog();
    await get().loadGames();
    if (!get().games.length) await catalog;
  },

  loadGames: async () => {
    set({ error: null });
    try {
      const installations = await gameService.loadInstalledGames();
      set((state) => ({ games: mergeInstallations(state.games, installations) }));
      // The install path needs each game's declared platforms to judge a flat,
      // pre-platform manifest. Cached here rather than re-fetched per install.
      gameService.rememberSupportedPlatforms(get().games.map((g) => g.info));
      void get().refreshUpdateStatus();
    } catch (err) {
      handleStoreError(err, set, 'loadGames');
    }
  },

  installGame: async (gameId, channel) => {
    if (get().installingLauncher) return;
    await runPatchFlow(get, set, gameId, channel, 'downloading');
  },

  updateGame: async (gameId, channel) => {
    if (get().installingLauncher) return;
    await runPatchFlow(get, set, gameId, channel, 'updating');
  },

  launchGame: async (gameId) => {
    if (get().installingLauncher) return;
    const game = get().games.find((g) => g.info.id === gameId);
    if (!game?.installation || game.status !== 'installed') return;
    const { updateGameStatus, channelFor } = get();
    const channel = channelFor(gameId, game.info.channel);
    updateGameStatus(gameId, 'checking');
    const manifest = await checkBeforePlay(gameId, channel);
    if (get().games.find((g) => g.info.id === gameId)?.status !== 'checking') return;
    if (manifest && !(await runPatchFlow(get, set, gameId, channel, 'updating', manifest))) return;
    try {
      updateGameStatus(gameId, 'running');
      await gameService.launchGame(gameId, game.info.name);
    } catch (err) {
      updateGameStatus(gameId, 'installed');
      handleStoreError(err, set, 'launchGame');
    }
  },

  closeGame: async (gameId) => {
    const { updateGameStatus } = get();
    try {
      await gameService.closeGame(gameId);
      // Status stays 'running' until game-exited arrives, because that event is
      // what records playtime. Claiming it stopped early would lose those seconds.
    } catch (err) {
      if (err instanceof CommandError && err.code === 'NotRunning') {
        // The game exited between the click and the command landing. A race, not
        // a failure, and not something the user can act on.
        updateGameStatus(gameId, 'installed');
        return;
      }
      handleStoreError(err, set, 'closeGame');
      updateGameStatus(gameId, 'installed');
    }
  },

  uninstallGame: async (gameId) => {
    if (get().installingLauncher) return;
    const { updateGameStatus } = get();
    try {
      set((state) => ({ pendingUninstalls: state.pendingUninstalls + 1 }));
      await gameService.uninstallGame(gameId);
      updateGameStatus(gameId, 'not_installed');
    } catch (err) {
      handleStoreError(err, set, 'uninstallGame');
    } finally {
      set((state) => ({ pendingUninstalls: state.pendingUninstalls - 1 }));
    }
  },

  checkForUpdates: async (gameId, channel) => {
    try {
      const hasUpdate = await gameService.checkForUpdates(gameId, channel);
      setGameHasUpdate(get, set, gameId, hasUpdate);
      return hasUpdate;
    } catch (err) {
      handleStoreError(err, set, 'checkForUpdates');
      return false;
    }
  },

  refreshUpdateStatus: async () => {
    const { games } = get();
    await Promise.all(
      games.map(async (g) => {
        if (g.status !== 'installed') return;
        try {
          // The player's channel override decides which manifest this install
          // follows, so checking the catalog channel reports the wrong build.
          const channel = get().channelFor(g.info.id, g.info.channel);
          const hasUpdate = await gameService.checkForUpdates(g.info.id, channel);
          const current = get().games.find((game) => game.info.id === g.info.id);
          if (
            current?.status === 'installed' &&
            current.installation === g.installation &&
            get().channelFor(g.info.id, current.info.channel) === channel
          ) {
            setGameHasUpdate(get, set, g.info.id, hasUpdate);
          }
        } catch (err) {
          logger.warn('Update check failed', { gameId: g.info.id, error: String(err) });
        }
      })
    );
  },

  cancelOperation: async () => {
    set({ cancelling: true });
    try {
      await gameService.cancelOperation();
      // Cleared when the download row is removed, which is what actually marks
      // the transfer as finished winding down.
    } catch (err) {
      handleStoreError(err, set, 'cancelOperation');
      set({ cancelling: false });
    }
  },

  // Re-fetches one installation record (playtime/last played). Used after a
  // game exits. Failures keep the cached record; they only stale the display.
  refreshInstallation: async (gameId) => {
    try {
      const installation = await gameService.loadInstallation(gameId);
      if (!installation) return;
      set((state) => ({
        games: state.games.map((g) => (g.info.id === gameId ? { ...g, installation } : g)),
      }));
    } catch (err) {
      logger.warn('Failed to refresh installation', { gameId, error: String(err) });
    }
  },
}));

// Private helpers

function handleStoreError(
  error: unknown,
  set:
    | ((partial: Partial<LauncherState>) => void)
    | ((fn: (state: LauncherState) => Partial<LauncherState>) => void),
  context: string
): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof CommandError ? error.code : 'unknown';
  logger.error(`Store action failed: ${context}`, { code, error: message });
  (set as (partial: Partial<LauncherState>) => void)({ error: message });
  return message;
}

function mergeInstallations(games: Game[], installations: GameInstallation[]): Game[] {
  const gamesWithInstalls = games.map((game) => {
    const installation = installations.find((i) => i.game_id === game.info.id);
    return {
      ...game,
      installation: installation || null,
      status: (installation ? 'installed' : 'not_installed') as Game['status'],
      hasUpdate: false,
    };
  });

  const existingIds = new Set(gamesWithInstalls.map((g) => g.info.id));
  const newGames: Game[] = installations
    .filter((i) => !existingIds.has(i.game_id))
    .filter((i) => isVisibleGame({ id: i.game_id }))
    .map((i) => ({
      info: {
        id: i.game_id,
        channel: i.channel,
        name: i.game_id,
        description: '',
        developer: 'Pandawan Corp',
        genre: [],
        iconUrl: '',
        bannerUrl: '',
        screenshots: [],
        version: i.installed_version,
        sizeBytes: 0,
        // An install that exists on disk was, by definition, installable here.
        isAvailableOnThisPlatform: true,
        releaseDate: i.installed_at,
      },
      installation: i,
      status: 'installed' as const,
      hasUpdate: false,
    }));

  return [...gamesWithInstalls, ...newGames];
}

// Only the read-only check can time out. Never race a file swap against launch.
async function checkBeforePlay(gameId: string, channel: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      gameService.pendingUpdate(gameId, channel),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      }),
    ]);
  } catch (err) {
    logger.warn('Update check unavailable, starting installed game', {
      gameId,
      error: String(err),
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runPatchFlow(
  get: GetState,
  set: SetState,
  gameId: string,
  channel: string,
  activeStatus: 'downloading' | 'updating',
  checkedManifest?: GameManifest
) {
  const { updateGameStatus, setDownloadProgress, completeDownload } = get();
  updateGameStatus(gameId, activeStatus);

  try {
    const { installation } = await gameService.patchGame(
      gameId,
      channel,
      {
        onProgress: (id, snapshot) => setDownloadProgress(id, snapshot),
        onComplete: (id) => completeDownload(id),
        onError: (message) => set((state) => ({ ...state, error: message })),
      },
      checkedManifest
    );

    updateGameStatus(gameId, checkedManifest ? 'checking' : 'installed', installation);
    set((state) => ({
      games: state.games.map((g) =>
        g.info.id === gameId
          ? { ...g, hasUpdate: activeStatus === 'updating' ? false : g.hasUpdate }
          : g
      ),
    }));

    const gameName = get().games.find((g) => g.info.id === gameId)?.info.name ?? gameId;
    // Missing settings (not loaded yet) are treated as enabled, matching the
    // DEFAULT_SETTINGS in Settings.tsx where these toggles default to true.
    const downloadNotify = get().settings?.notifyDownloadComplete ?? true;
    if (activeStatus === 'updating') {
      void notifyUpdateComplete(gameName, downloadNotify);
      get().pushNotification({
        title: gameName,
        body: i18n.t('notifications.updateComplete'),
        update: { gameId, status: 'complete' },
      });
    } else {
      void notifyInstallComplete(gameName, downloadNotify);
      get().pushNotification({
        title: gameName,
        body: i18n.t('notifications.installComplete'),
      });
    }
    return true;
  } catch (err) {
    const fallbackStatus = activeStatus === 'downloading' ? 'not_installed' : 'installed';
    updateGameStatus(gameId, fallbackStatus);
    // Cancelling and failing both land here, and only 'complete' removes the
    // entry. Without this the row stayed in Downloads forever after a cancel.
    get().removeDownload(gameId);
    handleStoreError(err, set, `runPatchFlow:${activeStatus}`);
    return false;
  }
}

// Sets the hasUpdate flag and notifies when an update is newly detected
// (false -> true transition only, to avoid repeat notifications on refresh).
function setGameHasUpdate(get: GetState, set: SetState, gameId: string, hasUpdate: boolean) {
  const previous = get().games.find((g) => g.info.id === gameId);
  if (!previous || previous.status === 'not_installed') return;
  set((state) => ({
    games: state.games.map((g) => (g.info.id === gameId ? { ...g, hasUpdate } : g)),
  }));
  if (hasUpdate && !previous.hasUpdate) {
    const enabled = get().settings?.notifyGameUpdates ?? true;
    void notifyUpdateAvailable(previous.info.name, enabled);
    get().pushNotification({
      title: previous.info.name,
      body: i18n.t('notifications.updateAvailable'),
      update: { gameId, status: 'available' },
    });
  }
}
