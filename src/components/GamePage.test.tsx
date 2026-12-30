import { PinManagerModal } from './PinManagerModal';
import { GameDetailsModal } from './GamePage';
import { StorePlaceholder } from './StorePlaceholder';
import { GamesPage } from './GamesPage';
import { emptyFilters } from '@/lib/game-filters';
import { GamesHome } from './GamesHome';
import { VerifyGameModal } from './VerifyGameModal';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { Game, NewsItem } from '@/types';
import { GamesBar } from './GamesBar';
import { GamePage } from './GamePage';

const installed: Game = {
  info: {
    id: 'demo',
    name: 'Demo',
    channel: 'alpha',
    version: '2.0.0-alpha.2',
    description: '',
    developer: '',
    genre: [],
    iconUrl: '',
    bannerUrl: 'banner.png',
    screenshots: [],
    sizeBytes: 100,
    releaseDate: '',
    isAvailableOnThisPlatform: true,
  },
  installation: {
    game_id: 'demo',
    installed_version: '1.0.0-alpha.1',
    installed_build: 3,
    channel: 'alpha',
    install_path: 'demo',
    installed_files: {},
    installed_at: '',
    last_played: null,
    total_playtime_seconds: 3240,
    executable: 'demo.exe',
  },
  status: 'installed',
  hasUpdate: false,
};

function render(game: Game, news: NewsItem[] = []) {
  const action = vi.fn();
  return renderToStaticMarkup(
    <GamePage
      game={game}
      channel={game.info.channel}
      catalogChannel="alpha"
      news={news}
      onPlay={action}
      onClose={action}
      onInstall={action}
      onCancel={action}
      onVerify={action}
      onUninstall={action}
      onChannelChange={action}
      onSelectNewsArticle={action}
    />
  );
}

describe('game page', () => {
  it('shows an icon-free empty news card below the game news heading', () => {
    const rail = render(installed)
      .split('<aside class="game-detail-news">')[1]
      ?.split('</aside>')[0];
    expect(rail).toContain('No posts yet');
    expect(rail).not.toContain('<svg');
  });
  it('opens game news from a card with the game and date in the dialog', () => {
    const item = {
      id: 'demo-news',
      excerpt: 'Join the playtest.',
      gameId: 'demo',
      title: 'Playtest',
      date: '2026-06-03',
      category: 'Release',
    };
    const html = renderToStaticMarkup(
      <GameDetailsModal
        game={installed}
        news={[item]}
        view="news"
        onClose={vi.fn()}
        onSelectNewsArticle={vi.fn()}
      />
    );
    expect(html).toContain('class="news-card"');
    expect(html).toContain('<strong>' + installed.info.name + '</strong>');
    expect(html).toContain('3 June 2026');
    expect(html).not.toContain('Release');
  });
  it('uses article art first and the project news default instead of repeating the hero', () => {
    const game = {
      ...installed,
      info: {
        ...installed.info,
        newsImageUrl: 'default.png',
        screenshots: ['banner.png', 'shot.png'],
      },
    };
    const item = { id: '1', gameId: 'demo', title: 'Update', excerpt: '', date: '2026-06-03' };
    const rail = (imageUrl?: string) =>
      render(game, [{ ...item, imageUrl }]).split('<aside class="game-detail-news">')[1];
    expect(rail('update.png')).toContain('update.png');
    expect(rail('update.png')).not.toContain('shot.png');
    for (const image of [undefined, 'banner.png', '/placeholder-banner.svg']) {
      expect(rail(image)).toContain('default.png');
      expect(rail(image)).not.toContain('shot.png');
    }
  });
  it('keeps game news accessible without repeating the banner', () => {
    const item = {
      id: '1',
      gameId: 'demo',
      title: 'Playtest',
      excerpt: 'Ready',
      date: '2026-09-30T12:00:00Z',
      imageUrl: 'banner.png',
    };
    const html = render(installed, [
      item,
      { ...item, id: '2', gameId: 'other', title: 'Other news' },
    ]);
    expect(html.match(/src="banner.png"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]+aria-label="Playtest"/);
    expect(html).not.toContain('Read more');
    expect(html).toContain('class="game-detail-news-card"');
    expect(html).not.toContain('Other news');
  });
  it('only offers a channel menu when a different channel is available', () => {
    expect(render(installed)).not.toContain('aria-label="Channel Alpha"');
    const html = render({
      ...installed,
      info: { ...installed.info, availableChannels: ['alpha', 'beta'] },
    });
    expect(html).toContain('aria-label="Channel Alpha"');
    expect(html).toContain('aria-haspopup="menu"');
  });
  it('identifies the installed build when a different channel is selected', () => {
    expect(render({ ...installed, info: { ...installed.info, channel: 'beta' } })).toContain(
      'Installed 1.0.0-alpha.1'
    );
  });
  it('shows the installed build while an update is available', () => {
    const html = render({ ...installed, hasUpdate: true });
    expect(html).toContain('>1.0.0</span>');
    expect(html).not.toContain('Build 3');
    expect(html).not.toContain('2.0.0-alpha.2');
    expect(html).toContain('54 min');
    expect(html).toContain('Update and play');
  });

  it('shows the available version once beside the channel before installation', () => {
    const html = render({ ...installed, installation: null, status: 'not_installed' });
    expect(html).toContain('>2.0.0</span>');
    expect(html).not.toContain('2.0.0-alpha.2');
    expect(html).not.toContain('Build 3');
  });
  it.each([
    ['installed', 'Play'],
    ['running', 'Close'],
    ['updating', 'Cancel'],
    ['downloading', 'Cancel'],
  ] as const)('keeps local controls enabled while %s without a remote build', (status, label) => {
    const html = render({
      ...installed,
      status,
      info: { ...installed.info, isAvailableOnThisPlatform: false },
    });
    expect(html).toContain(label);
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*game-detail-play-btn/);
  });
  it('blocks a new installation without a platform build', () => {
    const html = render({
      ...installed,
      status: 'not_installed',
      installation: null,
      info: { ...installed.info, isAvailableOnThisPlatform: false },
    });
    expect(html).toContain('Not available on this device');
    expect(html).toMatch(/<button[^>]*disabled[^>]*game-detail-play-btn/);
  });
});

it('labels the library and pinned games and keeps the overflow count', () => {
  const games = Array.from({ length: 8 }, (_, i) => ({
    ...installed.info,
    id: String(i),
    name: 'Demo ' + i,
    iconUrl: i === 0 ? 'demo.png' : '',
  }));
  const action = vi.fn();
  const html = renderToStaticMarkup(
    <GamesBar
      games={games}
      installedIds={new Set(['0'])}
      unpinnedGameIds={[]}
      selectedGameId="0"
      onSelect={action}
      onContextMenu={action}
      onOpenPins={action}
    />
  );
  expect(html).toContain('library-grid-icon');
  expect(html).toContain('src="demo.png"');
  expect(html).toContain('data-art-failed="true" aria-label="Demo 1"');
  expect(html).toContain('games-bar-icon installed selected');
  expect(html).toMatch(/aria-label="Demo 0"[^>]*aria-pressed="true"/);
  expect(html).toMatch(/aria-label="Demo 1"[^>]*aria-pressed="false"/);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="All Games"');
  expect(html).toContain('>All Games</span>');
  expect(html).toContain('>Demo 0</span>');
  expect(html).not.toContain('Demo 7');
  expect(html).toContain('aria-label="Add game" title="Add game"');
  expect(html).toContain('+1');
});

it('asks before showing scan progress and lists every problem afterwards', () => {
  const props = { game: installed, rows: [], onClose: vi.fn(), error: null };
  const html = renderToStaticMarkup(
    <VerifyGameModal {...props} result={null} onConfirm={vi.fn()} />
  );
  expect(html).toContain('Cancel');
  expect(html).not.toContain('verify-bar');
  const done = renderToStaticMarkup(
    <VerifyGameModal
      {...props}
      result={{
        is_valid: false,
        valid_files: 1,
        missing_files: ['a', 'b', 'c', 'd', 'last.dll'],
        invalid_files: [],
      }}
      onConfirm={undefined}
    />
  );
  expect(done).toContain('last.dll');
  expect(done).not.toContain('Cancel');
});

it('explains the single channel badge and offers a picker for multiple channels', () => {
  expect(render(installed)).toContain('Only one channel');
  expect(
    render({ ...installed, info: { ...installed.info, availableChannels: ['alpha', 'beta'] } })
  ).not.toContain('Only one channel');
});

it('only dims games unavailable on this platform', () => {
  const card = (game: Game) =>
    renderToStaticMarkup(<GamesHome games={[game]} onSelectGame={vi.fn()} />);
  const available: Game = { ...installed, installation: null, status: 'not_installed' };
  expect(card(available)).toEqual(card(installed));
  expect(
    card({ ...available, info: { ...available.info, isAvailableOnThisPlatform: false } })
  ).toContain('game-card-unavailable');
});

it('keeps the library card focused on cover, name and genres', () => {
  const html = renderToStaticMarkup(
    <GamesHome
      games={[{ ...installed, info: { ...installed.info, genre: ['Party'] } }]}
      onSelectGame={vi.fn()}
    />
  );
  expect(html).toContain('Party');
  expect(html).not.toContain('title=');
  expect(html).toContain('Demo');
  expect(html).not.toContain('alpha');
  expect(html).not.toContain('news-feed');
});
it('previews the actual catalog without purchase links', () => {
  const html = renderToStaticMarkup(
    <StorePlaceholder games={[installed]} onSelectGame={vi.fn()} />
  );
  expect(html).toContain('Demo');
  expect(html).toContain('Game details');
  expect(html).not.toContain('<a ');
});

it('pairs game information with its own cover and labeled values', () => {
  const html = renderToStaticMarkup(
    <GameDetailsModal game={installed} news={[]} view="info" onClose={vi.fn()} />
  );
  expect(html).toContain('info-art');
  expect(html).toContain('<dt');
  expect(html).toContain('1.0.0-alpha.1');
});

it('prevents a second play while checking', () => {
  expect(render({ ...installed, status: 'checking' })).toMatch(
    /<button[^>]*disabled[^>]*>[^]*?Checking…/
  );
});

it('uses explicit pin states and hides search for small libraries', () => {
  const renderPins = (ids: string[]) =>
    renderToStaticMarkup(
      <PinManagerModal
        isOpen
        games={[installed.info]}
        unpinnedGameIds={ids}
        onTogglePin={vi.fn()}
        onClose={vi.fn()}
      />
    );
  expect(renderPins([])).toContain('aria-pressed="true"');
  expect(renderPins(['demo'])).toContain('aria-pressed="false"');
  expect(renderPins([])).not.toContain('type="search"');
});

it('keeps search and platform filters available with one game and no matches', () => {
  const game = { ...installed, info: { ...installed.info, supportedPlatforms: ['windows'] } };
  const library = (search: string) =>
    renderToStaticMarkup(
      <GamesPage
        games={[game]}
        installedIds={new Set(['demo'])}
        filters={{ ...emptyFilters, search }}
        onFilterChange={vi.fn()}
        onSelectGame={vi.fn()}
        onContextMenu={vi.fn()}
      />
    );
  expect(library('demo')).toContain('games-grid');
  const empty = library('other');
  expect(empty).toContain('No matching games');
  expect(empty).toContain('type="search"');
  expect(empty).toContain('Reset filters');
  expect(empty).toContain('Windows');
  expect(empty).not.toContain('games-grid');
});
