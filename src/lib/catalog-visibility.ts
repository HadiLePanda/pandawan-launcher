// The legacy smoke-test entry predates the developmentOnly field.
export function isVisibleGame(game: { id: string; developmentOnly?: boolean }): boolean {
  if (game.id !== 'pandawan-test-game' && !game.developmentOnly) return true;
  return import.meta.env.DEV && import.meta.env.VITE_SHOW_TEST_GAMES === 'true';
}
