import type { NavView } from '@/lib/nav-history';
import { useState, useEffect, useRef } from 'react';
import {
  Download,
  Bell,
  User,
  Settings,
  ShoppingBag,
  ServerOff,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  ArrowUpCircle,
  Loader2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { WindowControls } from './WindowControls';
import { NotificationsPanel, type NotificationsPanelProps } from './NotificationsPanel';
import { UpdatePopover } from './UpdatePopover';
import { restartToApplyUpdate, confirmRestartWhileGameRunning } from '@/lib/updater-service';
import type { DownloadProgressSnapshot } from '@/lib/download-channel';

interface TitleBarProps {
  catalogUnreachable: boolean;
  catalogSource: 'remote' | 'cache' | 'local' | 'embedded' | null;
  onRetry: () => void;
  onDoubleClick?: () => void;
}

interface MainNavProps {
  activeView: NavView;
  onGamesClick: () => void;
  onNewsClick: () => void;
  onStoreClick: () => void;
  onDownloadsNavigate: () => void;
  onNotificationsClick: () => void;
  onSettingsClick: () => void;
  onNavigatePrev: () => void;
  onNavigateNext: () => void;
  canNavigatePrev: boolean;
  canNavigateNext: boolean;
  activeDownloads: Map<string, DownloadProgressSnapshot>;
  notificationProps: NotificationsPanelProps;
  avatarUrl?: string;
  /** Launcher self-update: an available version, and whether it is downloaded. */
  launcherUpdate?: {
    version: string | null;
    progress: number | null;
    ready: boolean;
    downloading: boolean;
    errored: boolean;
  } | null;
  onLauncherUpdateClick: () => void;
  /** True while a game is running; a restart would kill its playtime recorder. */
  gameRunning?: boolean;
  /** True when a background catalog poll found new content to load. */
  catalogStale?: boolean;
  onCatalogRefresh: () => void;
}

function TopBarButton({
  icon,
  label,
  badge,
  active,
  downloading,
  expanded,
  wide,
  variant,
  onClick,
  testId,
}: {
  icon: React.ReactNode;
  label: string;
  badge?: number | null;
  active?: boolean;
  /** A transfer is running: the button carries a tint, not just a count. */
  downloading?: boolean;
  expanded?: boolean;
  wide?: boolean;
  variant?: 'notifications';
  onClick?: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'topbar-btn',
        variant === 'notifications' && 'topbar-btn-notif',
        variant === 'notifications' && active && 'topbar-btn-notif-active',
        downloading && 'topbar-btn-downloading',
        active && variant !== 'notifications' && 'topbar-btn-active',
        wide && 'topbar-btn-wide'
      )}
      aria-expanded={expanded}
      aria-haspopup={expanded === undefined ? undefined : 'dialog'}
      aria-label={label}
      title={label}
      data-testid={testId}
    >
      {icon}
      {/* Directly a child of the button, with no positioning wrapper. The badge
                was absolute inside a span around the icon, so it measured itself
                against the icon's 16px box instead of the 44px button and landed
                nearer the middle than the corner - and moved whenever the icon did. */}
      {badge != null && badge > 0 && (
        <span className={cn('topbar-badge', variant === 'notifications' && 'topbar-badge-alert')}>
          {badge}
        </span>
      )}
    </button>
  );
}

export function TitleBar({
  catalogUnreachable,
  catalogSource,
  onRetry,
  onDoubleClick,
}: TitleBarProps) {
  const { t } = useTranslation();

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input, .no-drag')) {
      return;
    }
    onDoubleClick?.();
  };

  const showStatus = catalogUnreachable && catalogSource !== 'remote';

  return (
    <div
      data-tauri-drag-region
      onDoubleClick={handleDoubleClick}
      className={cn(
        'title-bar',
        showStatus ? 'title-bar-status-line status-error' : 'title-bar-status-line status-ok'
      )}
    >
      <div className="title-bar-status">
        {showStatus && (
          <>
            <ServerOff className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ember)' }} />
            <span className="title-bar-status-text">{t('titleBar.serverUnreachable')}</span>
            <button
              type="button"
              onClick={onRetry}
              className="titlebar-refresh-btn no-drag"
              aria-label={t('common.retry')}
              title={t('common.retry')}
            >
              <RefreshCw className="titlebar-refresh-icon w-3.5 h-3.5" />
            </button>
          </>
        )}
      </div>

      <div className="main-nav-right no-drag">
        <WindowControls />
      </div>
    </div>
  );
}

export function MainNav({
  activeView,
  onGamesClick,
  onNewsClick,
  onStoreClick,
  onDownloadsNavigate,
  onNotificationsClick,
  onSettingsClick,
  onNavigatePrev,
  onNavigateNext,
  canNavigatePrev,
  canNavigateNext,
  activeDownloads,
  notificationProps,
  avatarUrl,
  launcherUpdate,
  onLauncherUpdateClick,
  catalogStale,
  onCatalogRefresh,
  gameRunning,
}: MainNavProps) {
  const { t } = useTranslation();
  type Menu = 'profile' | 'update' | 'notifications';
  const [menu, setMenu] = useState<Menu | null>(null);
  const toggle = (name: Menu) => setMenu((current) => (current === name ? null : name));
  const unread = notificationProps.notifications.filter((n) => !n.read).length;
  // Covers the gap between "Restart" being chosen and the process actually
  // relaunching, which previously showed nothing at all.
  const [isRestarting, setIsRestarting] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      menuRef.current?.querySelector('button')?.focus();
      setMenu(null);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [menu]);

  const downloadsBadge = activeDownloads.size;

  const handleRestartUpdate = () => {
    // Relaunch replaces the process, so the waiter that records playtime dies
    // with it. Declining defers - the staged update still applies the next time
    // the launcher really exits, so waiting loses nothing.
    if (!confirmRestartWhileGameRunning(gameRunning ?? false)) return;
    setMenu(null);
    setIsRestarting(true);
    void restartToApplyUpdate().finally(() => setIsRestarting(false));
  };

  // The chip is the one place the update state and its action live. Restart is a
  // single click there; downloading opens the detail popover instead, since
  // there is nothing to act on mid-download.
  const handleUpdateChipClick = () => {
    if (isRestarting) return;
    if (launcherUpdate?.ready) {
      handleRestartUpdate();
      return;
    }
    if (launcherUpdate?.downloading) {
      toggle('update');
      return;
    }
    setMenu(null);
    onLauncherUpdateClick();
  };

  const updateChipText = isRestarting
    ? t('topBar.updating')
    : launcherUpdate?.ready
      ? t('topBar.restartToUpdate')
      : launcherUpdate?.downloading
        ? launcherUpdate.progress == null
          ? t('topBar.downloading')
          : t('topBar.downloadProgress', { percent: launcherUpdate.progress })
        : launcherUpdate?.errored
          ? t('topBar.updateFailed')
          : launcherUpdate?.version
            ? t('topBar.updateTo', { version: launcherUpdate.version })
            : t('topBar.update');

  // The chip stays neutral; only the icon carries the state colour, matching
  // the top progress line. Green while the launcher works (available,
  // downloading), blue once it is the user's turn, the error colour on failure.
  const updateChipIconClass = cn(
    'w-4 h-4 topbar-btn-update-icon',
    launcherUpdate?.ready && 'topbar-btn-update-icon-ready',
    launcherUpdate?.errored && 'topbar-btn-update-icon-error'
  );

  // The version is the tooltip's job in every state where it is known; the label
  // stays short so the chip does not grow. A failure states itself instead, so
  // the tooltip does not promise a version the download never delivered.
  const updateChipTitle = launcherUpdate?.errored
    ? updateChipText
    : launcherUpdate?.version
      ? t('topBar.updateTooltip', { version: launcherUpdate.version })
      : updateChipText;

  return (
    // data-tauri-drag-region makes the empty parts of the nav drag the window.
    // The interactive clusters opt out with .no-drag, so this only widens the
    // grab area between the logo and the right-hand buttons.
    <div className="main-nav" data-tauri-drag-region>
      <div className="cluster no-drag">
        <div className="nav-library-column">
          <div className="app-logo">
            <img src="/orbit.svg" alt="Pandawan Launcher" className="app-logo-image" />
          </div>
          <div className="nav-arrows">
            <button
              type="button"
              className="nav-arrow"
              onClick={onNavigatePrev}
              disabled={!canNavigatePrev}
              aria-label={t('topBar.previous')}
              title={t('topBar.previous')}
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              className="nav-arrow"
              onClick={onNavigateNext}
              disabled={!canNavigateNext}
              aria-label={t('topBar.next')}
              title={t('topBar.next')}
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
        <nav
          className="nav-sections"
          role="tablist"
          aria-label={t('topBar.mainNavigation')}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            e.preventDefault();
            const tabs = Array.from(
              e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
            );
            const current = tabs.indexOf(e.target as HTMLButtonElement);
            const next =
              tabs[(current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
            next?.focus();
            next?.click();
          }}
        >
          {/* Games is a plain tab now. The hover dropdown only ever offered
              "Library", which is the same destination as clicking the tab, so the
              hover state was pure friction - it delayed the click and hid a
              duplicate entry. */}
          <button
            type="button"
            onClick={onGamesClick}
            role="tab"
            aria-selected={activeView === 'games'}
            className="nav-tab"
          >
            {t('topBar.games')}
          </button>
          <button
            type="button"
            onClick={onNewsClick}
            role="tab"
            aria-selected={activeView === 'news'}
            className="nav-tab"
          >
            {t('topBar.news')}
          </button>
        </nav>
      </div>

      <div className="main-nav-right no-drag">
        {(launcherUpdate || isRestarting) && (
          <div className="relative" ref={menu === 'update' ? menuRef : null}>
            <button
              type="button"
              className={cn(
                'topbar-btn topbar-btn-update',
                launcherUpdate?.ready && !isRestarting ? 'update-restart' : 'update-enter'
              )}
              onClick={handleUpdateChipClick}
              disabled={isRestarting}
              aria-label={updateChipText}
              aria-expanded={launcherUpdate?.downloading ? menu === 'update' : undefined}
              aria-haspopup={launcherUpdate?.downloading ? 'dialog' : undefined}
              title={updateChipTitle}
              data-testid="launcher-update"
            >
              {isRestarting ? (
                <Loader2 className="w-4 h-4 topbar-btn-update-icon update-spinner" />
              ) : (
                <ArrowUpCircle className={updateChipIconClass} />
              )}
              <span className="topbar-btn-update-label">{updateChipText}</span>
            </button>
            <UpdatePopover
              open={menu === 'update'}
              onRestart={handleRestartUpdate}
              gameRunning={gameRunning ?? false}
            />
          </div>
        )}
        {/* Downloads goes to its own page rather than opening the dropdown. The
            dropdown duplicated the page and had no keyboard path; the icon form
            matches Settings and Notifications beside it. */}
        <div className="relative">
          <TopBarButton
            icon={<Download className="w-4 h-4" />}
            label={t('topBar.downloads')}
            badge={downloadsBadge}
            active={activeView === 'downloads'}
            downloading={downloadsBadge > 0}
            onClick={onDownloadsNavigate}
            testId="nav-downloads"
          />
          {/* A background poll found catalog content this session has not loaded.
              It rides on Downloads because that is where transfers live; the
              blue pill stays reserved for the launcher's own self-update. */}
          {catalogStale && (
            <button
              type="button"
              className="topbar-btn topbar-btn-refresh no-drag"
              onClick={onCatalogRefresh}
              aria-label={t('topBar.catalogStale')}
              title={t('topBar.catalogStale')}
            >
              <RefreshCw className="w-3.5 h-3.5 animate-spin-once" />
            </button>
          )}
        </div>
        <div className="relative" ref={menu === 'notifications' ? menuRef : null}>
          <TopBarButton
            icon={<Bell className="w-4 h-4" />}
            label={t('topBar.notifications')}
            badge={unread}
            active={menu === 'notifications' || activeView === 'notifications'}
            expanded={menu === 'notifications'}
            variant="notifications"
            wide
            onClick={() => toggle('notifications')}
          />
          {menu === 'notifications' && (
            <div
              className="notifications-popover"
              role="dialog"
              aria-label={t('topBar.notifications')}
            >
              <NotificationsPanel
                {...notificationProps}
                onViewAll={() => {
                  setMenu(null);
                  onNotificationsClick();
                }}
              />
            </div>
          )}
        </div>
        <div className="relative" ref={menu === 'profile' ? menuRef : null}>
          <button
            type="button"
            className="topbar-btn topbar-btn-avatar"
            data-panel-trigger="profile"
            aria-label={t('topBar.playerProfile')}
            onClick={() => toggle('profile')}
          >
            <span className="topbar-avatar">
              {avatarUrl ? (
                <img src={avatarUrl} alt="" className="topbar-avatar-image" />
              ) : (
                <User className="w-4 h-4" />
              )}
            </span>
          </button>
          {menu === 'profile' && (
            <div className="profile-menu" role="menu" aria-label={t('topBar.playerProfile')}>
              <button
                type="button"
                role="menuitem"
                className="profile-menu-item"
                onClick={() => {
                  setMenu(null);
                  onSettingsClick();
                }}
              >
                <Settings className="w-4 h-4" aria-hidden="true" />
                <span>{t('topBar.profileSettings')}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="profile-menu-item"
                onClick={() => {
                  setMenu(null);
                  onStoreClick();
                }}
              >
                <ShoppingBag className="w-4 h-4" aria-hidden="true" />
                <span>{t('topBar.store')}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
