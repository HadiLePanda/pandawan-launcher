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
}

export function NotificationsPanel({
  notifications,
  onMarkAllRead,
  onDismiss,
  onClearAll,
}: NotificationsPanelProps) {
  const { t, i18n } = useTranslation();
  const unread = notifications.filter((n) => !n.read).length;

  return (
    <div className="notifications-panel">
      <div className="notifications-panel-header">
        <h1 id="notifications-panel-title" className="notifications-panel-title">
          {t('notificationsPanel.title')} {unread > 0 && <span>({unread})</span>}
        </h1>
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
