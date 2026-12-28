import { expect, it } from 'vitest';
import { nextPins } from './game-pins.mjs';

const live = { windows: { version: '1.0.0', build: 5 }, macos: { version: '1.1.0', build: 7 } };

it('advances platforms independently and permits a retry', () => {
  const next = { version: '1.0.1', build: 6 };
  const merged = nextPins(live, ['windows'], next);
  expect(merged).toEqual({ windows: next, macos: live.macos });
  expect(nextPins(merged, ['windows'], next)).toEqual(merged);
});

it('rejects a rollback or a reused build number on any target', () => {
  for (const build of [4, 5, 6]) {
    expect(() => nextPins(live, ['windows', 'macos'], { version: '1.0.1', build })).toThrow();
  }
  expect(() => nextPins(live, ['windows'], { version: '1.0.1', build: 5 })).toThrow();
});

it('rejects malformed data before publishing', () => {
  for (const bad of [null, [], { windows: {} }]) {
    expect(() => nextPins(bad, ['windows'], live.windows)).toThrow();
  }
  expect(() => nextPins({}, ['windows'], { version: '../bad', build: 1 })).toThrow();
});
