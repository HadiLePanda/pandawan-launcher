import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifySignedBytes } from './minisign-verify.mjs';
import { publicKeyPath } from './updater-key.mjs';
import { signFile } from './manifest-sign.mjs';
import { IMMUTABLE, NO_CACHE, S3, repoRoot, upload } from './r2.mjs';

const pinnedKey = () => readFileSync(publicKeyPath(repoRoot), 'utf8');

function withTempDir(action) {
  const dir = mkdtempSync(path.join(tmpdir(), 'signed-publication-'));
  try {
    return action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Read the bucket directly. A cached CDN response cannot establish which upload landed.
function readObject({ bucket, endpoint }, key, dir) {
  const file = path.join(dir, 'object');
  const result = spawnSync(
    'aws',
    [
      's3api',
      'get-object',
      '--bucket',
      bucket,
      '--endpoint-url',
      endpoint,
      '--key',
      key,
      '--no-cli-pager',
      file,
    ],
    { encoding: 'utf8' }
  );
  if (result.status === 0) return readFileSync(file);
  if (/\(NoSuchKey\)|\(404\)/.test(result.stderr)) return null;
  throw Error(`Cannot read ${key}: ${result.error || result.stderr}`);
}

// Keep one pair of signatures per mutable key. The old JSON stays in place
// until the final upload, so recovery never needs to overwrite a document.
function backupSignature(target, next, dir) {
  const { bucket, key, endpoint } = target;
  let previous = readObject(target, key + '.sig', dir)?.toString();
  if (!previous) return;
  const bytes = readObject(target, key, dir);
  if (!bytes) return;
  if (!verifySignedBytes(bytes, previous, pinnedKey())) {
    previous = recoverSignature(target);
    if (!previous) throw Error(`Refusing to replace an invalid signature for ${key}.`);
  }
  if (previous === next) return;
  const file = path.join(dir, 'recovery.json');
  writeFileSync(file, JSON.stringify({ previous, next }));
  upload(file, S3.s3Uri(bucket, '_recovery/' + key), {
    endpoint,
    cacheControl: NO_CACHE,
    contentType: 'application/json',
    throwOnFailure: true,
  });
}

export function recoverSignature(target) {
  const { bucket, key, endpoint } = target;
  return withTempDir((dir) => {
    const backup = readObject(target, '_recovery/' + key, dir);
    if (!backup) return false;
    const { previous, next } = JSON.parse(backup);
    const signature = readObject(target, key + '.sig', dir)?.toString();
    if (!signature || signature !== next || typeof previous !== 'string') return false;
    const bytes = readObject(target, key, dir);
    const pinned = pinnedKey();
    if (
      !bytes ||
      verifySignedBytes(bytes, signature, pinned) ||
      !verifySignedBytes(bytes, previous, pinned)
    )
      return false;
    const file = path.join(dir, 'previous.sig');
    writeFileSync(file, previous);
    upload(file, S3.s3Uri(bucket, key + '.sig'), {
      endpoint,
      cacheControl: NO_CACHE,
      contentType: 'text/plain',
      throwOnFailure: true,
    });
    console.warn(`Restored the verified signature for ${key}.`);
    return previous;
  });
}

export function uploadSignedDocument(file, target) {
  const {
    bucket,
    key,
    endpoint,
    cacheControl = NO_CACHE,
    contentType = 'application/json',
  } = target;
  const signature = readFileSync(file + '.sig', 'utf8');
  if (!verifySignedBytes(readFileSync(file), signature, pinnedKey())) {
    throw Error(`Refusing to upload ${key}: signature does not match the pinned release key.`);
  }
  const mutable = cacheControl !== IMMUTABLE;
  if (mutable) withTempDir((dir) => backupSignature(target, signature, dir));
  const options = { endpoint, cacheControl, throwOnFailure: true };
  try {
    upload(file + '.sig', S3.s3Uri(bucket, key + '.sig'), {
      ...options,
      contentType: 'text/plain',
    });
    upload(file, S3.s3Uri(bucket, key), { ...options, contentType });
  } catch (error) {
    if (mutable) {
      try {
        recoverSignature(target);
      } catch (repairError) {
        console.error(`Signature recovery pending for ${key}: ${repairError.message}`);
      }
    }
    throw error;
  }
}

/** Sign `file`, then upload it with its signature. Returns the signFile result. */
export function signAndUploadDocument(file, { repoRoot, keyPath, ...uploadOptions }) {
  const signed = signFile(file, { repoRoot, keyPath });
  if (!signed.ok) return signed;
  uploadSignedDocument(file, uploadOptions);
  return signed;
}
