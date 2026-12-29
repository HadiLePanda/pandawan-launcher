import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { News, NewsList } from './News';
import { NewsArticleView } from './NewsArticleView';
import { formatNewsDate } from '@/lib/utils';
const item = { id: 'test', title: 'Announcement', excerpt: 'Hello', date: '2026-06-03' };
it('opens text announcements from native buttons without placeholder art', () => {
  const html = renderToStaticMarkup(
    <NewsList news={[item]} games={[]} onSelectArticle={vi.fn()} />
  );
  expect(html).toContain('<button');
  expect(html).not.toContain('<img');
  expect(formatNewsDate(item.date, 'fr')).toBe('3 juin 2026');
});
it('shows empty news without inventing entries', () => {
  expect(
    renderToStaticMarkup(<News news={[]} games={[]} onSelectArticle={vi.fn()} />)
  ).not.toContain('news-card');
});
it('shows repeated summaries once and labels the return destination', () => {
  const html = renderToStaticMarkup(
    <NewsArticleView article={{ ...item, content: 'Hello' }} backLabel="Demo" onBack={vi.fn()} />
  );
  expect(html.match(/Hello/g)).toHaveLength(1);
  expect(html).toContain('Demo');
  expect(html).not.toContain('<img');
});
