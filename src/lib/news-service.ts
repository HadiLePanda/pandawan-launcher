import type { NewsItem } from '@/types';
import { fetchRemoteText } from './catalog-service';
import { CdnUrl } from './cdn';
import { fetchCachedText, lastReadSource } from './http-cache';
import { logger } from './logger';

export interface NewsFeed {
  items: NewsItem[];
}

export async function loadNews(): Promise<NewsFeed & { unavailable: boolean }> {
  try {
    const body = await fetchCachedText(CdnUrl.news(), async (url) => {
      const feed = validateNewsFeed(JSON.parse(await fetchRemoteText(url)));
      return JSON.stringify(feed);
    });
    return {
      ...validateNewsFeed(JSON.parse(body)),
      unavailable: lastReadSource(CdnUrl.news()) === 'stale',
    };
  } catch (err) {
    logger.warn('Remote news feed unavailable, using bundled copy', { error: String(err) });
    return { items: await loadEmbeddedNews(), unavailable: true };
  }
}

/** The news feed shipped inside the app bundle, or an empty feed if unreadable. */
async function loadEmbeddedNews(): Promise<NewsItem[]> {
  try {
    const response = await fetch('/news.json');
    if (!response.ok) return [];
    return validateNewsFeed(await response.json()).items;
  } catch (err) {
    logger.warn('No embedded news feed found', { error: String(err) });
    return [];
  }
}

function validateNewsFeed(feed: unknown): NewsFeed {
  if (!feed || typeof feed !== 'object') {
    throw new Error('News feed must be an object');
  }

  const raw = feed as Record<string, unknown>;
  if (!Array.isArray(raw.items)) throw new Error('Missing news items');
  const items = raw.items.filter(isValidNewsItem);
  if (raw.items.length && !items.length) throw new Error('No valid news items');

  return {
    items,
  };
}

function isValidNewsItem(item: unknown): item is NewsItem {
  if (!item || typeof item !== 'object') return false;
  const i = item as Record<string, unknown>;
  return typeof i.id === 'string' && !!i.id && typeof i.title === 'string' && !!i.title;
}
