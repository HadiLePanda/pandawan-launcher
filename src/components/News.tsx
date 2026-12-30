import { useTranslation } from 'react-i18next';
import { useLauncherStore } from '@/lib/store';
import { formatNewsDate } from '@/lib/utils';

import { NEWS_PLACEHOLDER, newsPosition, resolveNewsImage } from '@/lib/cdn';
import type { Game, NewsItem } from '@/types';

interface NewsProps {
  newsScroll?: React.Ref<HTMLDivElement>;
  news: NewsItem[];
  games: Game[];
  onSelectArticle: (article: NewsItem) => void;
}
export function News({ news, games, onSelectArticle, newsScroll }: NewsProps) {
  const { t } = useTranslation();
  return (
    <div ref={newsScroll} className="h-full overflow-auto page">
      <div className="catalog-column">
        <h1 className="text-2xl font-semibold">{t('topBar.news')}</h1>
        <NewsList news={news} games={games} onSelectArticle={onSelectArticle} />
      </div>
    </div>
  );
}
export function NewsEmpty() {
  const { t } = useTranslation();
  const unavailable = useLauncherStore((state) => state.newsUnavailable);
  const retry = useLauncherStore((state) => state.loadNews);
  if (unavailable)
    return (
      <div className="news-empty flex items-center justify-between gap-3">
        <strong>{t('news.unavailable')}</strong>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void retry()}>
          {t('common.retry')}
        </button>
      </div>
    );
  return (
    <div className="news-empty">
      <strong>{t('news.emptyTitle')}</strong>
      <p>{t('news.emptyDescription')}</p>
    </div>
  );
}

export function NewsList({ news, games, onSelectArticle }: NewsProps) {
  const { t, i18n } = useTranslation();
  if (!news.length) return <NewsEmpty />;
  return (
    <div className="news-feed">
      {news.map((item) => {
        const game = games.find((g) => g.info.id === item.gameId)?.info;
        const image = resolveNewsImage(item, game);
        return (
          <button
            type="button"
            key={JSON.stringify([item.gameId, item.id])}
            className="news-card"
            onClick={() => onSelectArticle(item)}
          >
            <span className="news-body">
              <span className="news-meta caption">
                <strong>{game?.name || item.gameId || t('news.launcher')}</strong>
                <time dateTime={item.date}>{formatNewsDate(item.date, i18n.language)}</time>
              </span>
              <span className="news-title">{item.title}</span>
              {item.excerpt && <span className="news-excerpt">{item.excerpt}</span>}
            </span>
            <NewsThumbnail focus={item.imageFocus} image={image} />
          </button>
        );
      })}
    </div>
  );
}

export function NewsThumbnail({ image, focus }: { image: string; focus?: string }) {
  return (
    <span className="news-thumb" aria-hidden="true">
      {image !== NEWS_PLACEHOLDER && (
        <img
          key={image}
          style={{ objectPosition: newsPosition(focus) }}
          decoding="async"
          loading="lazy"
          src={image}
          alt=""
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}
