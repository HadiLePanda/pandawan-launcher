import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: vi.fn(),
}));

function makeUpdate(overrides?: Record<string, unknown>) {
  return {
    version: '0.2.0',
    currentVersion: '0.1.0',
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('updater-service', () => {
  let service: typeof import('./updater-service');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    service = await import('./updater-service');
  });

  describe('initial state', () => {
    it('starts idle', () => {
      const state = service.useUpdaterStore.getState();
      expect(state.status).toBe('idle');
      expect(state.version).toBeNull();
      expect(state.dismissed).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('checkForUpdates', () => {
    it('transitions to available when an update is found', async () => {
      (check as Mock).mockResolvedValue(makeUpdate());

      const result = await service.checkForUpdates();

      expect(result).toBe('available');
      const state = service.useUpdaterStore.getState();
      expect(state.status).toBe('available');
      expect(state.version).toBe('0.2.0');
    });

    it('transitions to up-to-date when no update is available', async () => {
      (check as Mock).mockResolvedValue(null);

      const result = await service.checkForUpdates();

      expect(result).toBe('up-to-date');
      expect(service.useUpdaterStore.getState().status).toBe('up-to-date');
      expect(service.useUpdaterStore.getState().version).toBeNull();
    });

    it('swallows check failures and records the error', async () => {
      (check as Mock).mockRejectedValue(new Error('network unreachable'));

      const result = await service.checkForUpdates();

      expect(result).toBe('error');
      const state = service.useUpdaterStore.getState();
      expect(state.status).toBe('error');
      expect(state.error).toBe('network unreachable');
    });

    it('does not start a second check while one is in flight', async () => {
      let resolveCheck: (value: null) => void = () => {};
      (check as Mock).mockImplementation(
        () => new Promise<null>((resolve) => (resolveCheck = resolve))
      );

      const first = service.checkForUpdates();
      const second = service.checkForUpdates();

      expect(await second).toBe('checking');
      expect(check).toHaveBeenCalledTimes(1);

      resolveCheck(null);
      expect(await first).toBe('up-to-date');
      expect(check).toHaveBeenCalledTimes(1);
    });

    it('ignores re-checks once an update is ready to apply', async () => {
      (check as Mock).mockResolvedValue(makeUpdate());
      await service.checkForUpdates();
      await service.downloadAndInstall();
      expect(service.useUpdaterStore.getState().status).toBe('ready');

      const result = await service.checkForUpdates({ manual: true });

      expect(result).toBe('ready');
      expect(check).toHaveBeenCalledTimes(1);
      const state = service.useUpdaterStore.getState();
      expect(state.status).toBe('ready');
      expect(state.version).toBe('0.2.0');
    });

    it('re-surfaces a dismissed banner on a manual re-check', async () => {
      (check as Mock).mockResolvedValue(makeUpdate());
      await service.checkForUpdates();
      service.useUpdaterStore.getState().dismissBanner();

      const result = await service.checkForUpdates({ manual: true });

      expect(result).toBe('available');
      expect(service.useUpdaterStore.getState().dismissed).toBe(false);
    });

    it('keeps the banner dismissed on a silent startup re-check', async () => {
      (check as Mock).mockResolvedValue(makeUpdate());
      await service.checkForUpdates();
      service.useUpdaterStore.getState().dismissBanner();

      const result = await service.checkForUpdates();

      expect(result).toBe('available');
      expect(service.useUpdaterStore.getState().dismissed).toBe(true);
    });

    it('closes the previous update resource when replacing it', async () => {
      const first = makeUpdate();
      const second = makeUpdate({ version: '0.3.0' });
      (check as Mock).mockResolvedValueOnce(first).mockResolvedValueOnce(second);

      await service.checkForUpdates();
      await service.checkForUpdates({ manual: true });

      expect(first.close).toHaveBeenCalledTimes(1);
      expect(service.useUpdaterStore.getState().version).toBe('0.3.0');
    });

    it('closes the pending update when the launcher turns up-to-date', async () => {
      const update = makeUpdate();
      (check as Mock).mockResolvedValueOnce(update).mockResolvedValueOnce(null);

      await service.checkForUpdates();
      await service.checkForUpdates();

      expect(update.close).toHaveBeenCalledTimes(1);
      expect(service.useUpdaterStore.getState().status).toBe('up-to-date');
    });
  });

  describe('downloadAndInstall', () => {
    it.each(['checking', 'running', 'downloading', 'updating'] as const)(
      'waits for a game that becomes %s during download',
      async (status) => {
        const { useLauncherStore: store } = await import('./store');
        const update = makeUpdate({
          download: vi.fn(async () => {
            store.setState({ games: [{ status } as import('@/types').Game] });
          }),
        });
        (check as Mock).mockResolvedValue(update);
        const install = service.checkForUpdatesOnStartup({ autoInstall: () => true });
        await vi.waitFor(() => expect(update.download).toHaveBeenCalled());
        expect(update.install).not.toHaveBeenCalled();
        store.setState({ games: [] });
        await install;
        expect(update.install).toHaveBeenCalledTimes(1);
        expect(store.getState().installingLauncher).toBe(false);
      }
    );

    it('waits for outstanding writes and unlocks after an installer error', async () => {
      const { useLauncherStore: store } = await import('./store');
      store.setState({ pendingUninstalls: 1 });
      const update = makeUpdate({
        install: vi.fn(async () => {
          expect(store.getState().installingLauncher).toBe(true);
          throw new Error('installation failed');
        }),
      });
      (check as Mock).mockResolvedValue(update);
      await service.checkForUpdates();
      const run = service.downloadAndInstall();
      await vi.waitFor(() => expect(update.download).toHaveBeenCalled());
      expect(update.install).not.toHaveBeenCalled();
      store.setState({ pendingUninstalls: 0 });
      await run;
      expect(store.getState().installingLauncher).toBe(false);
      expect(service.useUpdaterStore.getState()).toMatchObject({
        status: 'available',
        error: 'installation failed',
      });
    });

    it('tracks progress events and becomes ready when finished', async () => {
      const update = makeUpdate({
        download: vi.fn(async (onEvent?: (event: unknown) => void) => {
          onEvent?.({ event: 'Started', data: { contentLength: 100 } });
          onEvent?.({ event: 'Progress', data: { chunkLength: 40 } });
          onEvent?.({ event: 'Progress', data: { chunkLength: 60 } });
          onEvent?.({ event: 'Finished' });
        }),
      });
      (check as Mock).mockResolvedValue(update);
      await service.checkForUpdates();
      service.useUpdaterStore.getState().dismissBanner();

      await service.downloadAndInstall();

      expect(update.download).toHaveBeenCalledTimes(1);
      const state = service.useUpdaterStore.getState();
      expect(state.status).toBe('ready');
      expect(state.downloadedBytes).toBe(100);
      expect(state.totalBytes).toBe(100);
      expect(state.dismissed).toBe(false);
    });

    it('returns to available when the download fails', async () => {
      (check as Mock).mockResolvedValue(
        makeUpdate({
          download: vi.fn(async () => {
            throw new Error('signature mismatch');
          }),
        })
      );
      await service.checkForUpdates();

      service.useUpdaterStore.getState().dismissBanner();
      await service.downloadAndInstall();

      const state = service.useUpdaterStore.getState();
      expect(state.status).toBe('available');
      expect(state.error).toBe('signature mismatch');
      expect(state.dismissed).toBe(false);
    });

    it('is a no-op when no update has been checked', async () => {
      await service.downloadAndInstall();

      expect(service.useUpdaterStore.getState().status).toBe('idle');
      expect(check).not.toHaveBeenCalled();
    });

    it('is a no-op while a download is already running', async () => {
      const update = makeUpdate({
        download: vi.fn(async () => {}),
      });
      (check as Mock).mockResolvedValue(update);
      await service.checkForUpdates();
      service.useUpdaterStore.setState({ status: 'downloading' });

      await service.downloadAndInstall();

      expect(update.download).not.toHaveBeenCalled();
    });
  });

  describe('restartToApplyUpdate', () => {
    it('relaunches the application', async () => {
      await service.restartToApplyUpdate();

      expect(relaunch).toHaveBeenCalledTimes(1);
      expect(service.useUpdaterStore.getState().error).toBeNull();
    });

    it('records a refused relaunch so the panel can report it', async () => {
      (relaunch as Mock).mockRejectedValue(new Error('restart denied'));

      await expect(service.restartToApplyUpdate()).resolves.toBeUndefined();

      expect(service.useUpdaterStore.getState().error).toBe('restart denied');
    });
  });

  describe('confirmRestartWhileGameRunning', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('restarts without asking when no game is running', () => {
      const ask = vi.fn(() => true);
      vi.stubGlobal('confirm', ask);

      expect(service.confirmRestartWhileGameRunning(false)).toBe(true);
      expect(ask).not.toHaveBeenCalled();
    });

    it('asks when a game is running, and a refusal cancels the restart', () => {
      const ask = vi.fn(() => false);
      vi.stubGlobal('confirm', ask);

      expect(service.confirmRestartWhileGameRunning(true)).toBe(false);
      expect(ask).toHaveBeenCalledTimes(1);
    });
  });

  describe('checkForUpdatesOnStartup', () => {
    it('checks on launch even when automatic install is off', async () => {
      (check as Mock).mockResolvedValue(null);

      await service.checkForUpdatesOnStartup({ autoInstall: () => false });

      expect(check).toHaveBeenCalledTimes(1);
      expect(service.useUpdaterStore.getState().status).toBe('up-to-date');
    });

    it('leaves a found update waiting when automatic install is off', async () => {
      const update = makeUpdate();
      (check as Mock).mockResolvedValue(update);

      const result = await service.checkForUpdatesOnStartup({ autoInstall: () => false });

      expect(result).toBe('available');
      expect(update.download).not.toHaveBeenCalled();
      expect(service.useUpdaterStore.getState().status).toBe('available');
    });

    it('downloads a found update when automatic install is on', async () => {
      const update = makeUpdate();
      (check as Mock).mockResolvedValue(update);

      await service.checkForUpdatesOnStartup({ autoInstall: () => true });

      expect(update.download).toHaveBeenCalledTimes(1);
      expect(service.useUpdaterStore.getState().status).toBe('ready');
    });

    it('reads the automatic-install flag after the check resolves', async () => {
      type FakeUpdate = ReturnType<typeof makeUpdate>;
      let resolveCheck: (value: FakeUpdate) => void = () => {};
      let autoInstall = false;
      (check as Mock).mockImplementation(
        () => new Promise<FakeUpdate>((resolve) => (resolveCheck = resolve))
      );

      const started = service.checkForUpdatesOnStartup({ autoInstall: () => autoInstall });
      const update = makeUpdate();
      // Settings finish loading while the network request is still open.
      autoInstall = true;
      resolveCheck(update);
      await started;

      expect(update.download).toHaveBeenCalledTimes(1);
    });

    it('does not download when the check finds nothing', async () => {
      (check as Mock).mockResolvedValue(null);

      await service.checkForUpdatesOnStartup({ autoInstall: () => true });

      expect(service.useUpdaterStore.getState().status).toBe('up-to-date');
    });
  });

  describe('dismissBanner', () => {
    it('hides the banner for the session', () => {
      service.useUpdaterStore.setState({ status: 'available', version: '0.2.0' });

      service.useUpdaterStore.getState().dismissBanner();

      expect(service.useUpdaterStore.getState().dismissed).toBe(true);
      expect(service.useUpdaterStore.getState().status).toBe('available');
    });
  });
});
