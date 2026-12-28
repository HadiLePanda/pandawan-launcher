// The legacy smoke-test entry predates the developmentOnly field.
export function isDevelopmentGame(game: { id: string; developmentOnly?: boolean }): boolean {
  return game.id === 'pandawan-test-game' || game.developmentOnly === true;
}
