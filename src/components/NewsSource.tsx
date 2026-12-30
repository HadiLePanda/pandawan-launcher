import { useTranslation } from 'react-i18next';
import { formatNewsDate } from '@/lib/utils';
import type { NewsItem } from '@/types';

interface NewsSourceProps {
  item: NewsItem;
  name?: string;
  icon?: string | null;
}

export function NewsSource({ item, name, icon }: NewsSourceProps) {
  const { t, i18n } = useTranslation();
  return (
    <>
      <span className="news-source">
        <img
          src={icon || '/orbit.svg'}
          alt=""
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
        <strong>{name || item.gameId || t('news.launcher')}</strong>
      </span>
      <time className="news-date" dateTime={item.date}>
        {formatNewsDate(item.date, i18n.language)}
      </time>
    </>
  );
}
