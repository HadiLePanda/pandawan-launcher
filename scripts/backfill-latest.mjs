/**
 * Backfill latest.json for channels published before the per-platform index
 * existed.
 *
 * Mirrors the attribution publish-game.mjs performs, so the result is what the
 * next publish would have written. Reads the channel-root manifest because it is
 * the one object that states a channel's current version, and it exists for every
 * channel whether old or new.
 *
 *   node scripts/backfill-latest.mjs --game-id example-game --channel alpha
 *
 * Dry run unless --confirm is passed, like every other publish verb: this writes
 * to the bucket.
 */
import path from 'node:path';
import { createStaging } from './lib/staging.mjs';
import { writeFileSync } from 'node:fs';
import { fail, repoRoot, r2Config } from './lib/r2.mjs';
import { parseArgs } from './lib/args.mjs';
import { catalogGameId } from './lib/catalog-edit.mjs';
import { CHANNELS } from './lib/metadata-fields.mjs';
import { checkReleaseKey } from './lib/manifest-sign.mjs';
import { signAndUploadDocument } from './lib/signed-upload.mjs';
import { isDeepStrictEqual } from 'node:util';
import { nextPins } from './lib/game-pins.mjs';
import { fetchSignedDocument } from './lib/signed-document.mjs';
import { publicKeyPath, secretKeyPath } from './lib/updater-key.mjs';

const args = parseArgs(process.argv.slice(2));

const gameIdArg = args['game-id'];
const channel = args.channel ?? 'stable';
if (!gameIdArg) fail('--game-id is required.');

// Same validator the other publish scripts use: the id and channel become a
// bucket path segment, and this one overwrites latest.json under it.
const gameIdCheck = catalogGameId(gameIdArg);
if (!gameIdCheck.ok) fail(`--game-id: ${gameIdCheck.error}`);
if (!CHANNELS.includes(channel)) {
  fail(`--channel must be one of ${CHANNELS.join(', ')} (got "${channel}").`);
}
const gameId = gameIdCheck.id;

const dryRun = !args.confirm || Boolean(args['dry-run']);
const { bucket, cdnOrigin, endpoint } = r2Config({ publish: !dryRun });
const prefix = `games/${gameId}/${channel}`;
const manifestUrl = `${cdnOrigin}/${prefix}/manifest.json`;

console.log(`Reading ${manifestUrl}`);

const publicKey = publicKeyPath(repoRoot);
const source = await fetchSignedDocument(manifestUrl, publicKey);
if (source.status !== 'signed')
  fail(source.message ?? 'Backfill requires a signed channel manifest.');
const manifest = JSON.parse(source.text);
const build = manifest.build_number;

// A flat manifest is a single-platform publish. Windows is the only platform ever
// published that way, and claiming otherwise would advertise a macOS build that
// does not exist.
const platforms =
  manifest.platforms && Object.keys(manifest.platforms).length > 0
    ? Object.keys(manifest.platforms)
    : ['windows'];

const current = await fetchSignedDocument(
  `${cdnOrigin}/${prefix}/latest.json`,
  publicKey,
  dryRun ? null : { bucket, endpoint, key: `${prefix}/latest.json` }
);
if (current.status === 'error') fail(current.message);
const latest = nextPins(current.status === 'signed' ? JSON.parse(current.text) : {}, platforms, {
  version: manifest.version,
  build,
});
// Only migrate an unsigned index if the signed source accounts for every pin.
if (
  current.status === 'invalid' ||
  (current.status === 'unsigned' && !isDeepStrictEqual(JSON.parse(current.text), latest))
) {
  fail('Cannot verify every existing platform pin. Refusing to overwrite latest.json.');
}

console.log(`\n${JSON.stringify(latest, null, 2)}`);

if (Boolean(args['dry-run'])) {
  console.log('\nDry run. Nothing was uploaded.');
  process.exit(0);
}

// --dry-run is honoured above so a stale copy of the old invocation still lands
// on the safe path. The default is already dry, so the flag only matters as
// proof the operator meant it.
if (!Boolean(args.confirm)) {
  console.log('\nDry run. Nothing was uploaded.');
  console.log(`Re-run with --confirm to write ${prefix}/latest.json`);
  process.exit(0);
}

const outPath = path.join(createStaging(), 'latest.json');
writeFileSync(outPath, `${JSON.stringify(latest, null, 2)}\n`);

// Signed like every other write of a version index: the launcher refuses an index whose
// signature does not match.
const keyPath = secretKeyPath(repoRoot);
const keyCheck = checkReleaseKey(keyPath);
if (!keyCheck.ok) fail(keyCheck.detail);

const signing = signAndUploadDocument(outPath, {
  repoRoot,
  keyPath,
  bucket,
  key: `${prefix}/latest.json`,
  endpoint,
});
if (!signing.ok) fail(signing.detail);

console.log(`\nBackfilled ${prefix}/latest.json`);
console.log(`https://${cdnOrigin.replace(/^https?:\/\//, '')}/${prefix}/latest.json`);
