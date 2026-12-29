import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { DownloadsPage } from './DownloadsPage';
it('shows the page title when idle and a timestamp instead of progress when complete', () => {
  const props = { downloads: new Map(), games: [], onCancel: vi.fn(), onDismiss: vi.fn() };
  expect(renderToStaticMarkup(<DownloadsPage {...props} finished={[]} />)).toContain(
    'downloads-title'
  );
  const html = renderToStaticMarkup(
    <DownloadsPage
      {...props}
      finished={[{ gameId: 'demo', name: 'Demo', totalBytes: 300, finishedAt: 0 }]}
    />
  );
  expect(html).toContain('Finished (1)');
  expect(html).toContain('1970-01-01');
  expect(html).not.toContain('progressbar');
});
