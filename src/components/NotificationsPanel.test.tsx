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
