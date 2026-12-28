import { describe, it, expect } from 'vitest';
import { planPrune, pruneProtection } from '../../scripts/lib/prune-plan.mjs';

const PREFIX = 'games/example-game/alpha';
const key = (rest) => `${PREFIX}/${rest}`;

const BUILDS = [
  key('0.4.0/UnityPlayer.dll'),
  key('0.4.0/example-game.exe'),
  key('0.3.0/example-game.exe'),
  key('0.2.0/example-game.exe'),
  key('0.1.0/example-game.exe'),
];

describe('planPrune', () => {
  it('keeps the newest N builds and marks the rest for deletion', () => {
    const plan = planPrune(BUILDS, PREFIX, 2, '0.4.0');
    expect(plan.all.map(([v]) => v)).toEqual(['0.4.0', '0.3.0', '0.2.0', '0.1.0']);
    expect(plan.doomed.map(([v]) => v)).toEqual(['0.2.0', '0.1.0']);
  });

  it('never deletes the version the manifest points at, even when old', () => {
    // The manifest can name a build outside the keep window after a rollback.
    // Deleting it breaks every install in progress, which is the one failure this
    // whole function exists to prevent.
    const plan = planPrune(BUILDS, PREFIX, 1, '0.1.0');
    expect(plan.doomed.map(([v]) => v)).not.toContain('0.1.0');
    expect(plan.protectedVersions.has('0.1.0')).toBe(true);
  });

  it('keeps only the newest build when the manifest cannot be read', () => {
    const plan = planPrune(BUILDS, PREFIX, 1, null);
    expect(plan.doomed.map(([v]) => v)).toEqual(['0.3.0', '0.2.0', '0.1.0']);
    expect(plan.doomed.map(([v]) => v)).not.toContain('0.4.0');
  });

  it('never treats a Unity folder as a build', () => {
    // D3D12 contains a 3 and a 1; MonoBleedingEdge and example-game_Data are not
    // versions. Reading either as deletable would wipe live files.
    const withEngineDirs = [
      ...BUILDS,
      key('D3D12/D3D12Core.dll'),
      key('MonoBleedingEdge/etc/'),
      key('example-game_Data/globalgamemanagers'),
      key('latest.json'),
      key('manifest.json'),
    ];

    const plan = planPrune(withEngineDirs, PREFIX, 1, '0.4.0');

    expect(plan.all.map(([v]) => v)).toEqual(['0.4.0', '0.3.0', '0.2.0', '0.1.0']);
    expect(plan.doomed.map(([v]) => v)).not.toContain('D3D12');
  });

  it('never lists a live channel file as a flat leftover', () => {
    // A recursive delete of the channel prefix would take manifest.json with it
    // and break every install. latest.json is the per-platform pointer, and
    // deleting it leaves every client unable to resolve its version.
    //
    // The signatures are in the same list for the same reason, sharper: the launcher
    // refuses a document whose signature is missing, so sweeping one takes the game away
    // from every player.
    const flat = [
      key('manifest.json'),
      key('manifest.json.sig'),
      key('latest.json'),
      key('latest.json.sig'),
      key('D3D12/D3D12Core.dll'),
      key('0.4.0/example-game.exe'),
    ];

    const plan = planPrune(flat, PREFIX, 1, '0.4.0');

    expect(plan.flatLeftovers).not.toContain(key('manifest.json'));
    expect(plan.flatLeftovers).not.toContain(key('manifest.json.sig'));
    expect(plan.flatLeftovers).not.toContain(key('latest.json'));
    expect(plan.flatLeftovers).not.toContain(key('latest.json.sig'));
    expect(plan.flatLeftovers).toEqual([key('D3D12/D3D12Core.dll')]);
  });

  it('orders versions numerically, not lexically', () => {
    const versions = [key('0.9.0/a'), key('0.10.0/a'), key('0.4.0/a')];
    const plan = planPrune(versions, PREFIX, 1, null);
    // Lexical ordering would put 0.9.0 above 0.10.0 and delete the newer build.
    expect(plan.all[0][0]).toBe('0.10.0');
  });

  it('deletes nothing when there is only the active build', () => {
    const plan = planPrune([key('0.4.0/a')], PREFIX, 3, '0.4.0');
    expect(plan.doomed).toEqual([]);
  });
});

describe('planPrune on a per-platform channel', () => {
  const PINNED = [
    key('0.4.0/example-game.exe'),
    key('0.4.0/UnityPlayer.dll'),
    key('0.3.9/example-game.exe'),
    key('0.3.8/example-game.exe'),
    key('0.3.7/example-game.exe'),
  ];

  it('protects every platform pin, not only the newest', () => {
    // Windows on 0.4.0, macOS still on 0.3.9. Deleting 0.3.9 would not remove
    // history, it would remove macOS's game entirely.
    const plan = planPrune(PINNED, PREFIX, 1, ['0.4.0', '0.3.9']);
    expect(plan.doomed.map(([v]) => v)).not.toContain('0.3.9');
    expect(plan.protectedVersions.has('0.3.9')).toBe(true);
  });

  it('still accepts a single string for a single-platform channel', () => {
    const plan = planPrune(PINNED, PREFIX, 1, '0.4.0');
    expect(plan.doomed.map(([v]) => v)).not.toContain('0.4.0');
  });
});

describe('planPrune --older-than', () => {
  const now = Date.parse('2026-03-01T00:00:00.000Z');
  const at = (version, modified) => ({
    key: `${PREFIX}/${version}/game.exe`,
    lastModified: modified,
  });

  const AGED = [
    at('0.4.0', '2026-01-01T00:00:00.000Z'),
    at('0.3.0', '2026-01-01T00:00:00.000Z'),
    at('0.2.0', '2026-02-27T00:00:00.000Z'),
  ];

  it('deletes an old build that keep-N would otherwise spare', () => {
    // keep:1 protects only 0.4.0; the age rule is what reaches 0.3.0.
    const plan = planPrune(AGED, PREFIX, 1, null, { olderThanDays: 7, now });
    expect(plan.doomed.map(([v]) => v)).toEqual(['0.3.0']);
  });

  it('leaves a recent build alone even outside keep-N', () => {
    const plan = planPrune(AGED, PREFIX, 1, null, { olderThanDays: 7, now });
    expect(plan.doomed.map(([v]) => v)).not.toContain('0.2.0');
  });

  it('never age-deletes a pinned version', () => {
    const plan = planPrune(AGED, PREFIX, 1, ['0.4.0'], { olderThanDays: 7, now });
    expect(plan.doomed.map(([v]) => v)).not.toContain('0.4.0');
  });

  it('reports what the age rule skipped instead of dropping it silently', () => {
    const plan = planPrune(AGED, PREFIX, 1, null, { olderThanDays: 7, now });
    expect(plan.skippedAsYoung).toContain('0.2.0');
  });

  it('never age-deletes a build it cannot date', () => {
    const plan = planPrune([key('0.4.0/a'), key('0.3.0/a')], PREFIX, 1, null, {
      olderThanDays: 7,
      now,
    });
    // Without a timestamp the age rule cannot judge it, so it is kept rather than
    // guessed at: a missing date must never become a deletion.
    expect(plan.doomed.map(([v]) => v)).toEqual([]);
  });
});

describe('pruning live channels', () => {
  const manifest = {
    game_id: 'example-game',
    channel: 'alpha',
    version: '1.0.0',
    build_number: 1,
    files: [{ path: 'demo.exe' }],
  };
  const pins = { windows: { version: '1.0.0', build: 1 } };
  const base_url = 'https://example.invalid/' + PREFIX + '/1.0.0/';
  it('blocks cleanup while any active build still uses the channel root', () => {
    expect(pruneProtection(PREFIX, manifest, pins).versioned).toBe(false);
    expect(
      pruneProtection(
        PREFIX,
        { ...manifest, platforms: { windows: { base_url }, macos: {} } },
        pins
      ).versioned
    ).toBe(false);
    expect(pruneProtection(PREFIX, { ...manifest, base_url }, pins).versioned).toBe(true);
  });
  it('rejects missing or malformed pins and mismatched channels', () => {
    for (const bad of [null, {}, { windows: {} }, { windows: { version: '../bad', build: 1 } }]) {
      expect(() => pruneProtection(PREFIX, manifest, bad)).toThrow();
    }
    expect(() => pruneProtection('games/other/alpha', manifest, pins)).toThrow();
  });
  it('refuses ambiguous keys and protects flat artwork', () => {
    for (const bad of [key('dir/\uFFFD'), PREFIX + '-other/game.exe']) {
      expect(() => planPrune([bad], PREFIX, 1, '1.0.0')).toThrow();
    }
    expect(planPrune([key('icon.png'), key('old.exe')], PREFIX, 1, '1.0.0').flatLeftovers).toEqual([
      key('old.exe'),
    ]);
  });
});
