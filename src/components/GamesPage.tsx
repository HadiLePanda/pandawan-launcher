import { useTranslation } from 'react-i18next';
import { filterGames, type GameFilters } from '@/lib/game-filters';
import type { Game } from '@/types';
import { EmptyState } from './EmptyState';
import { FiltersPanel } from './FiltersPanel';
import { GamesHome } from './GamesHome';

interface GamesPageProps {
  games: Game[];
  installedIds: Set<string>;
  filters: GameFilters;
  onFilterChange: (filters: Partial<GameFilters>) => void;
  onSelectGame: (gameId: string) => void;
  onContextMenu: (event: React.MouseEvent, gameId: string) => void;
}

export function GamesPage({
  games,
  installedIds,
  filters,
  onFilterChange,
  onSelectGame,
  onContextMenu,
}: GamesPageProps) {
  const { t } = useTranslation();
  const infos = games.map((game) => game.info);
  const matches = new Set(filterGames(infos, installedIds, filters).map((info) => info.id));
  const visible = games.filter((game) => matches.has(game.info.id));

  return (
    <div className="flex flex-1 overflow-hidden">
      <FiltersPanel games={infos} filters={filters} onFilterChange={onFilterChange} />
      <div className="flex flex-1 flex-col overflow-hidden">
        {visible.length ? (
          <GamesHome games={visible} onSelectGame={onSelectGame} onContextMenu={onContextMenu} />
        ) : (
          <div className="games-page-empty">
            <EmptyState
              title={games.length ? t('gamesPage.noMatches') : t('gamesPage.emptyTitle')}
              description={games.length ? t('gamesPage.emptyDescription') : undefined}
            />
          </div>
        )}
      </div>
    </div>
  );
}
