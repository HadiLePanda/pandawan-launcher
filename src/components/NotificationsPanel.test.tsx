import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { NotificationsPanel } from './NotificationsPanel';
it('names unread items and exposes clear only after reading', () => {
  const render = (read: boolean) =>
    renderToStaticMarkup(
      <NotificationsPanel
        onClearAll={vi.fn()}
        onDismiss={vi.fn()}
        onMarkAllRead={vi.fn()}
        notifications={[
          { id: '1', title: 'Title', body: 'Message', date: '2026-06-03T01:00:00Z', read },
        ]}
      />
    );
  expect(render(false)).toContain('<h1');
  expect(render(false)).toContain('>Unread<');
  expect(render(false)).not.toContain('Clear all');
  expect(render(true)).toContain('>Clear all<');
});

it('previews the newest five, counts all unread items and links to history', () => {
  const notifications = Array.from({ length: 6 }, (_, i) => ({
    id: String(i),
    title: 'Game ' + i,
    body: 'Update',
    date: '2026-06-03T01:00:00Z',
    read: false,
  }));
  const props = { notifications, onClearAll: vi.fn(), onMarkAllRead: vi.fn(), onDismiss: vi.fn() };
  const preview = renderToStaticMarkup(<NotificationsPanel {...props} onViewAll={vi.fn()} />);
  expect(preview).toContain('(6)');
  expect(preview).toContain('Game 4');
  expect(preview).not.toContain('Game 5');
  expect(preview).toContain('View all notifications');
  const history = renderToStaticMarkup(<NotificationsPanel {...props} />);
  expect(history).toContain('Game 5');
  expect(history).not.toContain('View all notifications');
});
