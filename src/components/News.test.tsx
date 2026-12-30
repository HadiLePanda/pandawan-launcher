import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { News, NewsList } from './News';
import { NewsArticleView } from './NewsArticleView';
import { formatNewsDate } from '@/lib/utils';
const feed = vi.hoisted(() => ({ newsUnavailable: false, loadNews: vi.fn() }));
vi.mock('@/lib/store', () => ({
  useLauncherStore: (selector: (state: typeof feed) => unknown) => selector(feed),
}));

const item = { id: 'test', title: 'Announcement', excerpt: 'Hello', date: '2026-06-03' };
it('labels launcher announcements and leaves the branded backdrop visible', () => {
  const html = renderToStaticMarkup(
    <NewsList news={[item]} games={[]} onSelectArticle={vi.fn()} />
  );
  expect(html).toContain('<button');
  expect(html).toContain('<strong>Pandawan Launcher</strong>');
  expect(html).toContain('src="/orbit.svg"');
  expect(formatNewsDate(item.date, 'fr')).toBe('3 juin 2026');
});
it('keeps the News heading and explains an empty feed without an icon', () => {
  const html = renderToStaticMarkup(<News news={[]} games={[]} onSelectArticle={vi.fn()} />);
  expect(html).toContain('>News</h1>');
  expect(html).toContain('No posts yet');
  expect(html).not.toMatch(/news-card|<svg/);
});
it('separates the date from the game and omits the category', () => {
  const article = { ...item, category: 'Release' };
  const feed = renderToStaticMarkup(
    <NewsList news={[article]} games={[]} onSelectArticle={vi.fn()} />
  );
  const detail = renderToStaticMarkup(
    <NewsArticleView article={article} gameName="Demo" backLabel="Back" onBack={vi.fn()} />
  );
  for (const html of [feed, detail]) {
    expect(html).not.toContain('Release');
    expect(html).toContain('dateTime="2026-06-03"');
  }
  expect(detail).toContain('Demo');
  expect(detail).not.toContain('Pandawan Launcher');
});
it('shows repeated summaries once and labels the return destination', () => {
  const html = renderToStaticMarkup(
    <NewsArticleView article={{ ...item, content: 'Hello' }} backLabel="Demo" onBack={vi.fn()} />
  );
  expect(html.match(/Hello/g)).toHaveLength(1);
  expect(html).toContain('Demo');
  expect(html).toContain('Pandawan Launcher');
  expect(html).toContain('src="/orbit.svg"');
});

it('reserves the same trailing artwork column for illustrated and text news', () => {
  const html = renderToStaticMarkup(
    <NewsList
      news={[{ ...item, id: 'cover', imageUrl: 'https://example.com/promo.jpg' }, item]}
      games={[]}
      onSelectArticle={vi.fn()}
    />
  );
  const rows = html.split('<button').slice(1);
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row).toMatch(/class="news-body".*class="news-thumb"/);
  expect(rows[0]).toContain('https://example.com/promo.jpg');
  expect(rows[1]).not.toContain('<span class="news-thumb" aria-hidden="true"><img');
});

it('offers retry instead of an empty feed when offline', () => {
  feed.newsUnavailable = true;
  try {
    const html = renderToStaticMarkup(<News news={[]} games={[]} onSelectArticle={vi.fn()} />);
    expect(html).toContain('temporarily unavailable');
    expect(html).toContain('Retry');
    expect(html).not.toContain('No posts yet');
  } finally {
    feed.newsUnavailable = false;
  }
});

it('places uncropped artwork beside the title inside the article header', () => {
  const html = renderToStaticMarkup(
    <NewsArticleView
      article={{ ...item, imageUrl: '/art.png', content: 'Story' }}
      backLabel="Back"
      onBack={vi.fn()}
    />
  );
  expect(html).toMatch(
    /<header class="news-article-intro">.*Announcement.*art.png.*<\/header>.*Story/
  );
  const [header, body] = html.split('</header>');
  expect(header).not.toContain('Hello');
  expect(body).toMatch(/Hello.*Story/);
  expect(html).not.toContain('object-position');
});

it('keeps a summary-only post readable below the title', () => {
  const html = renderToStaticMarkup(
    <NewsArticleView article={item} backLabel="Back" onBack={vi.fn()} />
  );
  expect(html).toContain('</header><p class="news-article-excerpt">Hello</p>');
  expect(html).not.toContain('news-article-content');
});

it('uses article text for a missing preview and keeps the full article readable', () => {
  const content = 'Long text '.repeat(120) + 'last word';
  const article = { ...item, excerpt: '', content };
  const list = renderToStaticMarkup(
    <NewsList news={[article]} games={[]} onSelectArticle={vi.fn()} />
  );
  const detail = renderToStaticMarkup(
    <NewsArticleView article={article} backLabel="Back" onBack={vi.fn()} />
  );
  expect(list).toContain('<span class="news-excerpt">' + content + '</span>');
  expect(detail).toContain('<div class="news-article-content">' + content + '</div>');
});

it('renders optional section headings and keeps author text literal', () => {
  const article = {
    ...item,
    content:
      'First paragraph.\r\n\r\n## Before you play\r\nOne\nTwo\n\n## Feedback\n<script>example</script>',
  };
  const html = renderToStaticMarkup(
    <NewsArticleView article={article} backLabel="Back" onBack={vi.fn()} />
  );
  expect(html).toContain(
    'First paragraph.<h2>Before you play</h2>One\nTwo<h2>Feedback</h2>&lt;script&gt;'
  );
  expect(html).not.toContain('news-article-banner');
});

it('shows the same game identity and date before both titles', () => {
  const post = { ...item, gameId: 'demo' };
  const game = {
    info: { id: 'demo', name: 'Demo', iconUrl: '/demo.png' },
  } as import('@/types').Game;
  for (const view of [
    <NewsList key="feed" news={[post]} games={[game]} onSelectArticle={vi.fn()} />,
    <NewsArticleView
      key="detail"
      article={post}
      gameName="Demo"
      gameIconUrl="/demo.png"
      backLabel="Back"
      onBack={vi.fn()}
    />,
  ]) {
    expect(renderToStaticMarkup(view)).toMatch(
      /news-source.*demo.png.*Demo.*news-date.*Announcement.*Hello/
    );
  }
});
