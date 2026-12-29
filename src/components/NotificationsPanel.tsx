import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { LauncherNotification } from '@/lib/store';

interface NotificationsPanelProps {
  notifications: LauncherNotification[];
  onMarkAllRead: () => void;
  /** Remove one notification. */
  onDismiss: (id: string) => void;
  /** Empty the whole list, once everything in it is already read. */
  onClearAll: () => void;
  onClose: () => void;
}

export function NotificationsPanel({
  notifications,
  onMarkAllRead,
  onDismiss,
  onClearAll,
  onClose,
}: NotificationsPanelProps) {
  const { t, i18n } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  // One button, two jobs, chosen by what is left to read. Mark-all-read and
  // clear-all were two permanently visible icons whose meaning depended on
  // state the user had to infer; this one states its own state.
  const unread = notifications.filter((n) => !n.read).length;

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      // Only the bell re-toggles this panel; clicking any other panel trigger
      // (the profile button) must close it, or two popovers end up stacked in
      // the same corner.
      if ((e.target as Element).closest('[data-panel-trigger="notifications"]')) return;
      if (!panelRef.current?.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  return (
    <div
      ref={panelRef}
      className="notifications-panel"
      role="dialog"
      aria-labelledby="notifications-panel-title"
    >
      <div className="notifications-panel-header">
        <span id="notifications-panel-title" className="notifications-panel-title">
          {t('notificationsPanel.title')} {unread > 0 && <span>({unread})</span>}
        </span>
        {notifications.length > 0 && (
          <button
            type="button"
            className="notifications-panel-action"
            onClick={unread ? onMarkAllRead : onClearAll}
          >
            {unread ? t('notificationsPanel.markAllRead') : t('notificationsPanel.clear')}
          </button>
        )}
      </div>

      <div className="notifications-panel-list">
        {notifications.length === 0 ? (
          <div className="notifications-panel-empty">
            <Bell className="w-8 h-8 mb-2 opacity-40" />
            <p>{t('notificationsPanel.empty')}</p>
          </div>
        ) : (
          notifications.map((n) => (
            <div
              key={n.id}
              className={cn(
                'notifications-panel-item',
                !n.read && 'notifications-panel-item-unread'
              )}
            >
              <div className="notifications-panel-item-body">
                <span className="notifications-panel-item-title">
                  {n.title}{' '}
                  {!n.read && (
                    <small className="ml-1 opacity-80">{t('notificationsPanel.unread')}</small>
                  )}
                </span>
                <span className="notifications-panel-item-text">{n.body}</span>
                <time className="notifications-panel-item-date" dateTime={n.date}>
                  {new Date(n.date).toLocaleString(i18n.language, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })}
                </time>
              </div>
              {/* Revealed on hover so a list stays quiet, but not
                  display:none: a keyboard user still has to reach it, and
                  opacity keeps it in the tab order and hit-testable. A bin, not
                  an X: an X reads as "close this item", a different promise. */}
              <button
                type="button"
                onClick={() => onDismiss(n.id)}
                className="notifications-panel-item-dismiss"
                title={t('notificationsPanel.dismiss')}
                aria-label={`${t('notificationsPanel.dismiss')}: ${n.title}`}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
