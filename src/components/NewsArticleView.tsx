import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { formatNewsDate } from '@/lib/utils';
import { NEWS_PLACEHOLDER, handleImageError, resolveNewsImage } from '@/lib/cdn';
import type { NewsItem } from '@/types';

interface NewsArticleViewProps {
  newsScroll?: React.Ref<HTMLDivElement>;
  article: NewsItem;
  /** Absent for an item that belongs to no game. */
  gameName?: string;
  gameIconUrl?: string | null;
  /** The game's banner, used as the article image when the item has none of its own. */
  gameBannerUrl?: string | null;
  onBack: () => void;
  backLabel: string;
}

export function NewsArticleView({
  article,
  gameName,
  gameIconUrl,
  gameBannerUrl,
  onBack,
  backLabel,
  newsScroll,
}: NewsArticleViewProps) {
  const { t, i18n } = useTranslation();
  const image = resolveNewsImage(article, { bannerUrl: gameBannerUrl });

  return (
    <div ref={newsScroll} className="h-full overflow-auto news-article-view">
      <div className="news-article-header">
        <button type="button" onClick={onBack} className="news-article-header-btn">
          <ArrowLeft size={16} />
          {backLabel}
        </button>
      </div>
      <article className="news-article-body selectable">
        <header className="news-article-intro">
          <div>
            <div className="news-article-game">
              {gameIconUrl && <img src={gameIconUrl} alt="" className="news-article-game-icon" />}
              <span className="news-article-game-name">
                {gameName || article.gameId || t('news.launcher')}
              </span>
              <time className="news-article-date" dateTime={article.date}>
                {formatNewsDate(article.date, i18n.language)}
              </time>
            </div>
            <h1 className="news-article-title">{article.title}</h1>
            {article.excerpt && article.excerpt.trim() !== article.content?.trim() && (
              <p className="news-article-excerpt">{article.excerpt}</p>
            )}
          </div>
          {image !== NEWS_PLACEHOLDER && (
            <div className="news-article-banner">
              <img decoding="async" src={image} alt="" onError={handleImageError} />
            </div>
          )}
        </header>
        {article.content && <div className="news-article-content">{article.content}</div>}
      </article>
    </div>
  );
}
