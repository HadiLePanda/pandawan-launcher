import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { UpdateBanner } from './UpdateBanner';
import { MainNav } from './AppHeader';
import type { UpdaterStatus } from '@/lib/updater-service';

const state = vi.hoisted(() => ({
  status: 'idle' as UpdaterStatus,
  error: null as string | null,
  dismissed: false,
}));
vi.mock('@/lib/updater-service', () => ({ useUpdaterStore: () => state }));
vi.mock('./WindowControls', () => ({ WindowControls: () => null }));

it.each(['available', 'downloading', 'ready'] as const)(
  'keeps %s in the header alone',
  (status) => {
    Object.assign(state, { status, error: null, dismissed: false });
    expect(renderToStaticMarkup(<UpdateBanner />)).toBe('');
  }
);

it('only warns on actionable download and restart failures', () => {
  Object.assign(state, { status: 'available', error: 'error', dismissed: false });
  expect(renderToStaticMarkup(<UpdateBanner />)).toContain('Retry update');
  state.status = 'ready';
  expect(renderToStaticMarkup(<UpdateBanner />)).toContain('Restart failed');
  state.dismissed = true;
  expect(renderToStaticMarkup(<UpdateBanner />)).toBe('');
});

it('shows the download percentage in the header only when known', () => {
  const noop = vi.fn();
  const render = (progress: number | null) =>
    renderToStaticMarkup(
      <MainNav
        activeView="games"
        activeDownloads={new Map()}
        notificationProps={{
          notifications: [],
          onMarkAllRead: noop,
          onDismiss: noop,
          onClearAll: noop,
        }}
        launcherUpdate={{
          version: '1.0',
          downloading: true,
          ready: false,
          errored: false,
          progress,
        }}
        onGamesClick={noop}
        onNewsClick={noop}
        onStoreClick={noop}
        onDownloadsNavigate={noop}
        onNotificationsClick={noop}
        onSettingsClick={noop}
        onNavigatePrev={noop}
        onNavigateNext={noop}
        canNavigatePrev={false}
        canNavigateNext={false}
        onLauncherUpdateClick={noop}
        onCatalogRefresh={noop}
      />
    );
  for (const icon of ['download', 'bell']) {
    const svg = render(null)
      .match(/<svg[^>]+>/g)
      ?.find((tag) => tag.includes('lucide-' + icon));
    expect(svg).toContain('width="20"');
    expect(svg).toContain('height="20"');
  }
  expect(render(62)).toContain('Downloading 62%');
  expect(render(0)).toContain('Downloading 0%');
  expect(render(null)).not.toContain('%');
});
