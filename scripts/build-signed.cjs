#!/usr/bin/env node
/** Build locally and verify the updater artifacts from this run. */
const { spawnSync } = require('node:child_process');
const { existsSync, readdirSync, statSync } = require('node:fs');
const { join, resolve } = require('node:path');
const {
  runTauriCli,
  secretKeyBody,
  secretKeyPath,
  publicKeyPath,
} = require('./lib/updater-key.mjs');
const { verifySignedFile } = require('./lib/minisign-verify.mjs');

const projectRoot = resolve(__dirname, '..');
const appDir = join(projectRoot, 'src-tauri');
const bundleDir = resolve(appDir, process.env.CARGO_TARGET_DIR || 'target', 'release', 'bundle');
const check = spawnSync(process.execPath, [join(__dirname, 'check-updater-keys.cjs')], {
  stdio: 'inherit',
});
if (check.status !== 0) process.exit(check.status ?? 1);

const modified = (file) => statSync(file, { bigint: true }).mtimeNs;
const before = new Map(findSignatureFiles(bundleDir).map((file) => [file, modified(file)]));
const build = runTauriCli(projectRoot, ['build'], {
  cwd: appDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    TAURI_SIGNING_PRIVATE_KEY: secretKeyBody(secretKeyPath(projectRoot)),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
  },
});
if (build.status !== 0) process.exit(build.status ?? 1);

const signatures = findSignatureFiles(bundleDir).filter(
  (file) => modified(file) !== before.get(file)
);
if (!signatures.length) throw new Error('This build produced no updater signatures.');
for (const signature of signatures) {
  const artifact = signature.slice(0, -4);
  if (!existsSync(artifact) || !verifySignedFile(artifact, signature, publicKeyPath(projectRoot))) {
    throw new Error('Invalid updater signature for ' + artifact);
  }
  console.log('Verified ' + artifact);
}
reportCodeSigning();

/**
 * Say whether the installer carries a code-signing signature. Not fatal on purpose: this
 * signature needs a certificate, so it is a purchase rather than a step. Without it Windows
 * shows an unknown publisher on the SmartScreen prompt.
 */
function reportCodeSigning() {
  if (process.platform !== 'win32') return;

  const nsis = join(bundleDir, 'nsis');
  if (!existsSync(nsis)) return;
  if (!readdirSync(nsis).some((entry) => entry.endsWith('.exe'))) return;

  // One PowerShell call, argv-arrayed rather than shelled: nothing here is input.
  const script =
    `Get-ChildItem -Path '${nsis}' -Filter *.exe | ` +
    'ForEach-Object { "$($_.Name)|$((Get-AuthenticodeSignature $_.FullName).Status)" }';
  const result = spawnSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf-8',
  });
  if (result.status !== 0) return;

  const lines = `${result.stdout ?? ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const unsigned = lines.filter((line) => !line.endsWith('|Valid'));

  if (unsigned.length === 0) {
    console.log('Code signing: the installer is signed.');
    return;
  }

  console.warn(
    `\nCode signing: ${unsigned.length} installer(s) carry no Authenticode signature.` +
      `\n  ${unsigned.join('\n  ')}\n` +
      '  Windows shows "Unknown publisher" on the SmartScreen prompt for these, and the\n' +
      '  install is refused outright for anyone whose policy blocks unknown publishers.\n' +
      '  See "Code signing" in docs/RELEASE.md for what this needs.\n'
  );
}

/** Recursively collect the `.sig` files a signed bundle produces. */
function findSignatureFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      found.push(...findSignatureFiles(full));
    } else if (entry.endsWith('.sig')) {
      found.push(full);
    }
  }
  return found;
}
