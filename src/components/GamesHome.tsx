import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { NewsList } from './News';
import type { Game, NewsItem } from '@/types';
import { Play, Gamepad2 } from 'lucide-react';

/** Banner -> icon -> glyph. Truthiness cannot tell "no banner" from "the banner 404ed". */
function CardArt({ bannerUrl, iconUrl }: { bannerUrl?: string; iconUrl?: string }) {
  const sources = [bannerUrl, iconUrl].filter((url): url is string => Boolean(url));
  const [index, setIndex] = useState(0);
  const src = sources[index];

  if (!src) {
    return (
      <div className="game-card-fallback">
        <Gamepad2 className="w-10 h-10" />
      </div>
    );
  }

  return (
    <img src={src} alt="" className="game-card-image" onError={() => setIndex((i) => i + 1)} />
  );
}

interface GamesHomeProps {
  games: Game[];
  librarySize: number;
  news: NewsItem[];
  onPlay: (id: string) => void;
  onSelectArticle: (article: NewsItem) => void;
  onSelectGame: (gameId: string) => void;
  onContextMenu?: (e: React.MouseEvent, gameId: string) => void;
}

export function GamesHome({
  games,
  librarySize,
  news,
  onSelectArticle,
  onPlay,
  onSelectGame,
  onContextMenu,
}: GamesHomeProps) {
  const { t } = useTranslation();
  const game = games[0];
  if (librarySize === 1 && game) {
    const { info, installation } = game;
    const playable = game.status === 'installed' && !game.hasUpdate;
    return (
      <div className="h-full overflow-auto games-home">
        <div className="max-w-5xl mx-auto">
          <section
            className="library-feature"
            onContextMenu={(event) => onContextMenu?.(event, info.id)}
          >
            <div className="absolute inset-0">
              <CardArt bannerUrl={info.bannerUrl} iconUrl={info.iconUrl} />
            </div>
            <div className="relative">
              <h1 className="text-4xl font-bold">{info.name}</h1>
              <p className="mt-2 text-sm opacity-80">
                {!info.isAvailableOnThisPlatform && !installation
                  ? t('gamesHome.unavailableOnPlatform')
                  : [
                      ...info.genre,
                      installation
                        ? t('gamePage.buildLabel', {
                            version: installation.installed_version,
                            build: installation.installed_build,
                          })
                        : info.version,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
              </p>
              <div className="flex items-center gap-3 mt-6">
                {playable && (
                  <button
                    className="game-detail-play-btn action-green min-w-36"
                    onClick={() => onPlay(info.id)}
                  >
                    <Play size={18} fill="currentColor" />
                    {t('gamePage.play')}
                  </button>
                )}
                <button className="btn" onClick={() => onSelectGame(info.id)}>
                  {t('gamesHome.details')}
                </button>
              </div>
            </div>
          </section>
          {!!news.length && (
            <>
              <h2 className="mt-7 mb-3 text-lg font-semibold">{t('gamePage.latestNews')}</h2>
              <NewsList games={games} news={news.slice(0, 3)} onSelectArticle={onSelectArticle} />
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto games-home">
      <div className={cn('games-grid', librarySize <= 4 && 'games-grid-small')}>
        {games.map((game) => (
          <GameCard
            key={game.info.id}
            game={game}
            onClick={() => onSelectGame(game.info.id)}
            onContextMenu={onContextMenu}
          />
        ))}
      </div>
    </div>
  );
}

function GameCard({
  game,
  onClick,
  onContextMenu,
}: {
  game: Game;
  onClick: () => void;
  onContextMenu?: (e: React.MouseEvent, gameId: string) => void;
}) {
  const { t } = useTranslation();
  const isInstalled = game.status === 'installed';
  const genres = game.info.genre.join(', ');
  // A game with no build for this OS is still listed, greyed. Hiding it would
  // leave a Mac player wondering where Example Game went; showing it as normal would
  // offer an install that cannot possibly run.
  const unavailable = !game.info.isAvailableOnThisPlatform;

  return (
    <button
      type="button"
      onClick={onClick}
      onContextMenu={(e) => onContextMenu?.(e, game.info.id)}
      className={cn(
        'game-card',
        !isInstalled && 'game-card-uninstalled',
        unavailable && 'game-card-unavailable'
      )}
      title={unavailable ? t('gamesHome.unavailableOnPlatform') : game.info.name}
      // Unavailable is opacity and desaturation only, so without a stated reason the
      // greyed card is just a dim card to anyone not reading the colour.
      aria-disabled={unavailable}
    >
      <div className="game-card-art">
        <CardArt bannerUrl={game.info.bannerUrl} iconUrl={game.info.iconUrl} />
      </div>
      <div className="game-card-content">
        <h3 className="game-card-title">{game.info.name}</h3>
        <p className="game-card-genre">
          {unavailable
            ? t('gamesHome.unavailableOnPlatform')
            : genres || t('gamesHome.unknownGenre')}
        </p>
      </div>
    </button>
  );
}
