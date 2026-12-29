import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPlan, readBuildSource, rememberBuildSource } from './build';
import { buildSourceKey } from './storage';

const folders = { executable: ' Example.exe ', inputDir: ' flat ', windows: ' win ', macos: ' ' };
const latest = { windows: { version: '1.0.0', build: 1 } };
const plan = (perPlatform: boolean, source = folders, live = latest) =>
  buildPlan('example', 'alpha', '1.0.1', '2', source, perPlatform, live);

describe('game build preview', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends only the selected layout and skips blank folders', () => {
    expect(plan(false).request.inputDir).toBe('flat');
    expect(plan(false).request.platforms).toEqual({});
    expect(plan(true).request.inputDir).toBe('');
    expect(plan(true).request.platforms).toEqual({ windows: 'win' });
    expect(plan(true, { ...folders, windows: '' }).hasFolder).toBe(false);
    expect(plan(false, { ...folders, inputDir: '' }).hasFolder).toBe(false);
  });

  it('requires a new preview if a folder, executable, layout or live build changes', () => {
    const { previewKey } = plan(true);
    expect(plan(false).previewKey).not.toBe(previewKey);
    expect(plan(true, { ...folders, windows: 'new' }).previewKey).not.toBe(previewKey);
    expect(plan(true, { ...folders, executable: 'Other.exe' }).previewKey).not.toBe(previewKey);
    expect(plan(true, folders, { windows: { ...latest.windows, build: 2 } }).previewKey).not.toBe(
      previewKey
    );
  });

  it('remembers only source fields for the exact game and channel', () => {
    const files = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: { getItem: files.get.bind(files), setItem: files.set.bind(files) },
    });
    rememberBuildSource(plan(true).request);
    expect(readBuildSource('example', 'alpha')).toEqual({
      executable: 'Example.exe',
      inputDir: '',
      windows: 'win',
      macos: '',
    });
    expect(readBuildSource('example', 'stable').windows).toBe('');
    expect(readBuildSource('other', 'alpha').executable).toBe('other.exe');
    files.set(buildSourceKey('example', 'alpha'), '{"inputDir": 5}');
    expect(readBuildSource('example', 'alpha').inputDir).toBe('');
  });
});
