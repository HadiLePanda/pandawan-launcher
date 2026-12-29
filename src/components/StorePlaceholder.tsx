import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import type { Game } from '@/types';

export function StorePlaceholder({
  games,
  onSelectGame,
}: {
  games: Game[];
  onSelectGame: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="h-full overflow-auto page">
      <div className="max-w-4xl mx-auto">
        <h1 className="text-2xl font-semibold mb-2">{t('store.title')}</h1>
        <p className="text-ink-muted mb-6">
          {games.length ? t('store.subtitle') : t('store.soon')}
        </p>
        {games.map(({ info }) => (
          <button key={info.id} className="store-game" onClick={() => onSelectGame(info.id)}>
            {info.bannerUrl && (
              <img
                className="w-1/3 aspect-video object-cover rounded-lg"
                src={info.bannerUrl}
                alt=""
              />
            )}
            <span className="flex-1">
              <strong className="text-xl">{info.name}</strong>
              <span className="block text-ink-muted mt-1">{info.genre.join(' · ')}</span>
              <span className="block mt-4">{t('gamesHome.details')}</span>
            </span>
            <ChevronRight size={18} />
          </button>
        ))}
      </div>
    </div>
  );
}
