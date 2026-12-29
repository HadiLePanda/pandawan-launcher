import { useTranslation } from 'react-i18next';
import { formatNewsDate } from '@/lib/utils';
import { EmptyState } from '@components/EmptyState';

import { NEWS_PLACEHOLDER, resolveNewsImage } from '@/lib/cdn';
import type { Game, NewsItem } from '@/types';

interface NewsProps {
  news: NewsItem[];
  games: Game[];
  onSelectArticle: (article: NewsItem) => void;
}
export function News({ news, games, onSelectArticle }: NewsProps) {
  const { t } = useTranslation();
  if (!news.length)
    return (
      <div className="flex-1 flex flex-col justify-center">
        <EmptyState title={t('news.emptyTitle')} description={t('news.emptyDescription')} />
      </div>
    );
  return (
    <div className="h-full overflow-auto page">
      <div className="catalog-column">
        <h1 className="text-2xl font-semibold">{t('topBar.news')}</h1>
        <NewsList news={news} games={games} onSelectArticle={onSelectArticle} />
      </div>
    </div>
  );
}
export function NewsList({ news, games, onSelectArticle }: NewsProps) {
  const { i18n } = useTranslation();
  return (
    <div className="news-feed">
      {news.map((item) => {
        const game = games.find((g) => g.info.id === item.gameId)?.info;
        const image = resolveNewsImage(item, game);
        return (
          <button
            type="button"
            key={item.id}
            className="news-card"
            onClick={() => onSelectArticle(item)}
          >
            <span className="news-body">
              <span className="news-meta caption">
                {game?.name && <strong>{game.name}</strong>}
                {item.category && <span>{item.category}</span>}
                <time dateTime={item.date}>{formatNewsDate(item.date, i18n.language)}</time>
              </span>
              <span className="news-title">{item.title}</span>
              {item.excerpt && <span className="news-excerpt">{item.excerpt}</span>}
            </span>
            <span className="news-thumb" aria-hidden="true">
              {image !== NEWS_PLACEHOLDER && (
                <img
                  key={image}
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
          </button>
        );
      })}
    </div>
  );
}
