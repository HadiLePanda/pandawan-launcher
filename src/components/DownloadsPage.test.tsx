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

it.each([false, true])(
  'keeps progress and the cancel state together (cancelling: %s)',
  (cancelling) => {
    const progress = {
      progress: 80,
      overallProgress: 42,
      downloadedBytes: 420,
      totalBytes: 1000,
      currentFile: null,
      speed: '12 MB/s',
      totalFiles: 10,
      completedFiles: 4,
    };
    const render = (totalBytes: number) =>
      renderToStaticMarkup(
        <DownloadsPage
          games={[]}
          downloads={new Map([['demo', { ...progress, totalBytes }]])}
          finished={[]}
          onCancel={vi.fn()}
          onDismiss={vi.fn()}
          cancelling={cancelling}
        />
      );
    const html = render(1000);
    expect(html).toContain('aria-valuenow="42"');
    expect(html).toContain('12 MB/s');
    expect(html).toContain(cancelling ? 'Cancelling' : 'Cancel');
    expect(html.includes('disabled=""')).toBe(cancelling);
    const preparing = render(0);
    expect(preparing).toContain('Preparing');
    expect(preparing).not.toContain('aria-valuenow');
  }
);
