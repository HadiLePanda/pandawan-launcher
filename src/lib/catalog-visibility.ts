type CatalogGame = { id: string; developmentOnly?: boolean };

// The legacy smoke-test entry predates the developmentOnly field.
export function isDevelopmentGame(game: CatalogGame): boolean {
  return game.id === 'pandawan-test-game' || game.developmentOnly === true;
}

export function isVisibleGame(game: CatalogGame): boolean {
  return (
    !isDevelopmentGame(game) ||
    (import.meta.env.DEV && import.meta.env.VITE_SHOW_TEST_GAMES === 'true')
  );
}
