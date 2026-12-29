import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifySignedFile } from '../lib/minisign-verify.mjs';
import { tauriCliPath } from '../lib/updater-key.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-release-'));
const local = (name: string) => path.join(root, name);
const read = (name: string) => readFileSync(local(name), 'utf8');
const key = local('src-tauri/.secrets/updater.key');
const pub = local('src-tauri/updater.pub');
const cli = tauriCliPath(process.cwd());
const env = {
  ...process.env,
  TAURI_SIGNING_PRIVATE_KEY: '',
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
  R2_BUCKET: 'test',
  R2_ACCOUNT_ID: 'fake',
  R2_ACCESS_KEY_ID: 'fake',
  R2_SECRET_ACCESS_KEY: 'fake',
  R2_CDN_ORIGIN: 'https://test.invalid',
};

beforeAll(() => {
  for (const file of [
    'scripts/lib',
    'scripts/check-updater-keys.cjs',
    'scripts/build-signed.cjs',
    'node_modules/semver',
    'scripts/generate-manifest.py',
    'scripts/publish-game.mjs',
    'scripts/backfill-latest.mjs',
    'scripts/publish-launcher.mjs',
    'src-tauri/tauri.conf.json',
  ]) {
    cpSync(file, local(file), { recursive: true });
  }
  mkdirSync(path.dirname(key), { recursive: true });
  mkdirSync(path.dirname(tauriCliPath(root)), { recursive: true });
  writeFileSync(tauriCliPath(root), 'require(' + JSON.stringify(cli) + ')');
  execFileSync(process.execPath, [cli, 'signer', 'generate', '--ci', '-w', key], {
    cwd: root,
    env,
    stdio: 'pipe',
  });
  cpSync(key + '.pub', pub);
}, 30000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function publish(script: string, args: string[], faults: Record<string, string> = {}) {
  return execFileSync(
    process.execPath,
    [
      '--import',
      new URL('./offline.mjs', import.meta.url).href,
      'scripts/publish-' + script + '.mjs',
      ...args,
    ],
    { cwd: root, env: { ...env, ...faults }, encoding: 'utf8', stdio: 'pipe' }
  );
}
function signed(name: string) {
  const file = local('bucket/' + name);
  expect(verifySignedFile(file, file + '.sig', pub)).toBe(true);
  return JSON.parse(read('bucket/' + name));
}

it('checks the signing key against the pinned public key in a path with spaces', () => {
  const tmp = local('probe directory');
  mkdirSync(tmp);
  const config = 'src-tauri/tauri.conf.json';
  const original = read(config);
  const check = () =>
    execFileSync(process.execPath, ['scripts/check-updater-keys.cjs'], {
      cwd: root,
      env: { ...env, TEMP: tmp, TMP: tmp, TMPDIR: tmp },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  try {
    const settings = JSON.parse(original);
    settings.plugins.updater.pubkey = readFileSync(pub, 'utf8').trim();
    writeFileSync(local(config), JSON.stringify(settings));
    expect(check()).toContain('Signing check OK');
    cpSync('src-tauri/updater.pub', pub);
    expect(check).toThrow(/does not match updater.pub/);
  } finally {
    cpSync(key + '.pub', pub);
    writeFileSync(local(config), original);
  }
}, 30000);

it('rejects stale or invalid updater signatures after a local build', () => {
  const config = 'src-tauri/tauri.conf.json';
  const original = read(config);
  const entry = tauriCliPath(root);
  const shim = readFileSync(entry, 'utf8');
  const target = local('isolated target');
  const bundle = path.join(target, 'release/bundle');
  mkdirSync(bundle, { recursive: true });
  writeFileSync(path.join(bundle, 'old.sig'), 'stale');
  const build = (mode: string) =>
    execFileSync(process.execPath, ['scripts/build-signed.cjs'], {
      cwd: root,
      env: { ...env, BUILD_MODE: mode, CARGO_TARGET_DIR: target },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  try {
    const settings = JSON.parse(original);
    settings.plugins.updater.pubkey = readFileSync(pub, 'utf8').trim();
    writeFileSync(local(config), JSON.stringify(settings));
    writeFileSync(
      entry,
      `
      if (process.argv[2] === 'build') {
        if (process.env.BUILD_MODE === 'empty') process.exit(0);
        const file = require('node:path').join(process.env.CARGO_TARGET_DIR, 'release/bundle', process.env.BUILD_MODE);
        const fs = require('node:fs');
        fs.writeFileSync(file, 'fixture');
        if (process.env.BUILD_MODE === 'invalid') {
          fs.writeFileSync(file + '.sig', 'invalid');
          process.exit(0);
        }
        process.argv.splice(2, 1, 'signer', 'sign', file);
      }
      ${shim}
    `
    );
    expect(() => build('empty')).toThrow(/produced no updater signatures/);
    expect(() => build('invalid')).toThrow(/Invalid updater signature/);
    expect(build('valid')).toContain('Verified ');
  } finally {
    writeFileSync(entry, shim);
    writeFileSync(local(config), original);
  }
}, 30000);

it('recovers only a dead local publisher between writes', async () => {
  const boot = [
    '--import',
    new URL('./offline.mjs', import.meta.url).href,
    '--input-type=module',
    '-e',
  ];
  const acquire = `
    import { acquirePublishLock, runPublishWrite } from './scripts/lib/publish-lock.mjs';
    const release = acquirePublishLock({bucket:'test', endpoint:'https://test.invalid'});
  `;
  const retry = () =>
    execFileSync(process.execPath, [...boot, acquire + 'release();'], {
      cwd: root,
      env,
      stdio: 'pipe',
    });
  const child = spawn(
    process.execPath,
    [
      ...boot,
      acquire +
        `
      runPublishWrite(['s3', 'cp', 'src-tauri/tauri.conf.json', 's3://test/example']);
      process.stdin.resume();
      console.log("ready");
    `,
    ],
    { cwd: root, env }
  );
  const exited = once(child, 'exit');
  try {
    await Promise.race([once(child.stdout, 'data'), exited]);
    expect(child.exitCode).toBeNull();
    const owner = read('bucket/_publish.lock');
    expect(retry).toThrow(/Publisher lock held/);
    expect(read('bucket/_publish.lock')).toBe(owner);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const lock = local('bucket/_publish.lock');
  const abandoned = read('bucket/_publish.lock');
  writeFileSync(lock, 'different owner');
  expect(retry).toThrow(/Publisher lock held/);
  expect(read('bucket/_publish.lock')).toBe('different owner');
  writeFileSync(lock, abandoned);
  retry();
  expect(read('bucket/_publish.lock')).toBe('');

  // Stop inside the simulated AWS call, before the parent knows it finished.
  execFileSync(process.execPath, [...boot, acquire + "runPublishWrite(['s3','interrupt']);"], {
    cwd: root,
    env,
  });
  const interrupted = read('bucket/_publish.lock');
  expect(interrupted).not.toBe('');
  expect(retry).toThrow(/Publisher lock held/);
  expect(read('bucket/_publish.lock')).toBe(interrupted);
  rmSync(local('bucket/_publish.lock'));
}, 30000);

it('publishes two independent builds, retries a failed copy and rejects tampered pins', () => {
  mkdirSync(local('game'));
  writeFileSync(local('game/Demo.exe'), 'v1');
  writeFileSync(local('game/data.bin'), 'unchanged');
  writeFileSync(local('game/skip.txt'), 'excluded');
  const game = (build: number, ...extra: string[]) =>
    publish('game', [
      '--game-id',
      'demo',
      '--channel',
      'stable',
      '--version',
      '1.0.' + build,
      '--build-number',
      String(build),
      '--executable',
      'Demo.exe',
      '--input-dir',
      'game',
      '--exclude',
      'skip.txt',
      ...extra,
    ]);
  expect(() => game(1, '--exclude', 'Demo.exe')).toThrow(/missing or excluded/);
  mkdirSync(local('bucket'), { recursive: true });
  const lock = local('bucket/_publish.lock');
  writeFileSync(lock, 'other publisher');
  expect(() => game(1)).toThrow(/Publisher lock held/);
  expect(() => publish('launcher', ['--tag', 'v1.0.0', '--confirm'])).toThrow(
    /Publisher lock held/
  );
  game(1, '--dry-run');
  expect(read('bucket/_publish.lock')).toBe('other publisher');
  expect(existsSync(local('bucket/games'))).toBe(false);
  rmSync(lock);
  game(1);
  expect(read('bucket/_publish.lock')).toBe('');
  const base = 'games/demo/stable/';
  expect(signed(base + '1.0.1/manifest.json').files).toHaveLength(2);
  expect(existsSync(local('bucket/' + base + '1.0.1/skip.txt'))).toBe(false);
  writeFileSync(local('game/Demo.exe'), 'v2');
  const blocked = local('bucket/' + base + '1.0.2/Demo.exe');
  mkdirSync(blocked, { recursive: true });
  expect(() => game(2)).toThrow();
  expect(signed(base + 'latest.json').windows.build).toBe(1);
  expect(existsSync(local('bucket/' + base + '1.0.2/manifest.json'))).toBe(false);
  rmSync(blocked, { recursive: true });
  game(2);
  expect(read('calls')).toContain('copy s3://test/' + base + '1.0.2/data.bin');
  expect(read('calls')).not.toContain('put s3://test/' + base + '1.0.2/data.bin');
  expect(read('bucket/' + base + '1.0.2/Demo.exe')).toBe('v2');
  expect(read('bucket/' + base + '1.0.1/Demo.exe')).toBe('v1');
  rmSync(local('bucket/' + base + '1.0.2/data.bin'));
  game(3);
  expect(read('bucket/' + base + '1.0.3/data.bin')).toBe('unchanged');
  expect(signed(base + 'latest.json').windows.build).toBe(3);
  const calls = read('calls');
  const backfill = () =>
    execFileSync(
      process.execPath,
      [
        '--import',
        new URL('./offline.mjs', import.meta.url).href,
        'scripts/backfill-latest.mjs',
        '--game-id',
        'demo',
        '--channel',
        'stable',
        '--confirm',
      ],
      { cwd: root, env, stdio: 'pipe' }
    );
  const versioned = local('bucket/' + base + '1.0.3/manifest.json');
  const saved = readFileSync(versioned);
  rmSync(versioned);
  expect(backfill).toThrow(/Cannot backfill.*missing/);
  writeFileSync(versioned, '{}');
  expect(backfill).toThrow(/Cannot backfill.*does not match/);
  writeFileSync(versioned, saved);
  expect(read('calls')).toBe(calls);
  writeFileSync(local('bucket/' + base + 'latest.json'), '{}');
  expect(() => game(4)).toThrow(/does not match/);
  expect(read('calls')).toBe(calls);
}, 60000);

it('recovers an interrupted signed index only when the stored bytes verify', () => {
  const bundles = local('recovery');
  mkdirSync(bundles);
  const key = 'launcher/downloads.json';
  const uri = 's3://test/' + key;
  const index = local('bucket/' + key);
  const sig = index + '.sig';
  const args = ['--index-only', '--from', bundles, '--confirm'];
  const version = (v: string) =>
    writeFileSync(path.join(bundles, 'latest.json'), JSON.stringify({ version: v }));
  version('0.1.0');
  writeFileSync(path.join(bundles, 'Demo-setup.exe'), 'fixture');
  publish('launcher', args);
  const original = readFileSync(index);
  const originalSig = readFileSync(sig);
  version('0.2.0');
  for (const target of ['_recovery/' + key, key + '.sig', key]) {
    expect(() => publish('launcher', args, { TEST_FAIL_BEFORE: 's3://test/' + target })).toThrow();
    expect(signed(key).version).toBe('0.1.0');
  }
  // An acknowledgement can be lost after the final PUT succeeded.
  expect(() => publish('launcher', args, { TEST_FAIL_AFTER: uri })).toThrow();
  expect(signed(key).version).toBe('0.2.0');
  const newSig = readFileSync(sig);
  writeFileSync(index, original);
  expect(() => publish('launcher', [...args, '--dry-run'])).toThrow(/does not match/);
  expect(readFileSync(sig)).toEqual(newSig);
  writeFileSync(index, '{}');
  expect(() => publish('launcher', args)).toThrow(/does not match/);
  expect(readFileSync(sig)).toEqual(newSig);
  writeFileSync(index, original);
  const backup = local('bucket/_recovery/' + key);
  const saved = readFileSync(backup);
  writeFileSync(backup, JSON.stringify({ next: newSig.toString(), previous: 'invalid' }));
  expect(() => publish('launcher', args)).toThrow(/does not match/);
  expect(readFileSync(sig)).toEqual(newSig);
  writeFileSync(backup, saved);
  expect(() => publish('launcher', args, { TEST_FAIL_BEFORE: uri })).toThrow();
  expect(readFileSync(sig)).toEqual(originalSig);
  publish('launcher', args);
  expect(signed(key).version).toBe('0.2.0');
}, 60000);

it('repairs a launcher release from page two and preserves the other platform', () => {
  mkdirSync(local('bucket/launcher'), { recursive: true });
  writeFileSync(
    local('bucket/launcher/latest.json'),
    JSON.stringify({
      version: '1.0.0',
      platforms: { 'darwin-aarch64': { url: 'mac', signature: 'test' } },
    })
  );
  publish('launcher', ['--tag', 'v1.0.0', '--confirm']);
  const manifest = JSON.parse(read('bucket/launcher/latest.json'));
  expect(manifest.platforms['darwin-aarch64'].url).toBe('mac');
  expect(manifest.platforms['windows-x86_64'].url).toMatch(/launcher\/Demo-setup.exe$/);
  expect(read('bucket/launcher/Demo-setup.exe')).toBe('installer');
  expect(signed('launcher/downloads.json').platforms.windows).toHaveLength(1);
  const bundles = local('bundles');
  mkdirSync(bundles);
  writeFileSync(
    path.join(bundles, 'latest.json'),
    JSON.stringify({
      version: '1.0.0',
      platforms: {
        'windows-x86_64': { url: 'https://test.invalid/CI-setup.exe', signature: 'ci' },
      },
    })
  );
  writeFileSync(path.join(bundles, 'CI-setup.exe'), 'ci');
  writeFileSync(path.join(bundles, 'assets-compact.json'), 'private');
  const args = ['--tag', 'v1.0.0', '--bundles', '--from', bundles, '--confirm'];
  writeFileSync(local('bucket/_publish.lock'), 'other');
  expect(() => publish('launcher', args)).toThrow(/Publisher lock held/);
  expect(existsSync(local('bucket/launcher/CI-setup.exe'))).toBe(false);
  writeFileSync(local('bucket/_publish.lock'), '');
  publish('launcher', args);
  expect(read('bucket/launcher/CI-setup.exe')).toBe('ci');
  expect(existsSync(local('bucket/launcher/assets-compact.json'))).toBe(false);
  expect(JSON.parse(read('bucket/launcher/latest.json')).platforms['darwin-aarch64'].url).toBe(
    'mac'
  );
  expect(signed('launcher/downloads.json').platforms.windows[0].url).toMatch(/CI-setup.exe$/);
  expect(read('bucket/_publish.lock')).toBe('');
}, 30000);

it('blocks a stale launcher release before any upload unless explicitly overridden', () => {
  mkdirSync(local('bucket/launcher'), { recursive: true });
  const latest = local('bucket/launcher/latest.json');
  writeFileSync(latest, JSON.stringify({ version: '1.1.0', platforms: {} }));
  const args = ['--tag', 'v1.0.0', '--confirm'];
  const before = existsSync(local('calls')) ? read('calls') : '';
  expect(() => publish('launcher', args)).toThrow(/Refusing launcher downgrade/);
  expect(existsSync(local('calls')) ? read('calls') : '').toBe(before);
  expect(read('bucket/_publish.lock')).toBe('');
  publish('launcher', [...args, '--allow-downgrade']);
  expect(JSON.parse(read('bucket/launcher/latest.json')).version).toBe('1.0.0');
}, 30000);

it('reads the Mac executable from binary plists without guessing from the Windows name', () => {
  const contents = local('mac/Demo.app/Contents');
  mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  writeFileSync(path.join(contents, 'MacOS', 'Inner'), 'fixture');
  execFileSync(
    'python',
    [
      '-c',
      "import plistlib; plistlib.dump({'CFBundleExecutable':'Inner'}, open('Info.plist','wb'), fmt=plistlib.FMT_BINARY)",
    ],
    { cwd: contents }
  );
  publish('game', [
    '--game-id',
    'sample',
    '--channel',
    'stable',
    '--version',
    '1.0.0',
    '--build-number',
    '1',
    '--executable',
    'Demo.exe',
    '--platform',
    'macos=mac',
  ]);
  const manifest = signed('games/sample/stable/1.0.0/manifest.json');
  expect(manifest.platforms.macos.executable).toBe('Demo.app/Contents/MacOS/Inner');
}, 30000);
