import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../../.publish/', import.meta.url));
let active;

function receipt(bucket, endpoint, etag) {
  const key = createHash('sha256')
    .update(JSON.stringify([hostname(), bucket, endpoint, etag]))
    .digest('hex');
  return path.join(directory, `publisher-${key}.pid`);
}

function abandoned(file) {
  try {
    const text = readFileSync(file, 'utf8');
    if (!/^[1-9]\d*\n$/.test(text)) return false;
    process.kill(Number(text), 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  return false;
}

function markIdle(file) {
  writeFileSync(file, process.pid + '\n', { flag: 'wx' });
}

// An AWS child can outlive its parent. No receipt means no automatic takeover.
export function runPublishWrite(args) {
  if (!active) throw Error('R2 write requires the publisher lock.');
  unlinkSync(active);
  const result = spawnSync('aws', args, { stdio: 'inherit', shell: false });
  markIdle(active);
  return result;
}

// An empty object is idle. Each owner writes unique bytes so a late release
// cannot clear a new owner's lock. Never expire a running upload by age.
export function acquirePublishLock({ bucket, endpoint }) {
  const busy = 'Publisher lock held. Check active publishers before clearing _publish.lock.';
  if (active) throw Error(busy);
  function request(action, ...args) {
    return spawnSync(
      'aws',
      [
        's3api',
        action,
        '--bucket',
        bucket,
        '--endpoint-url',
        endpoint,
        '--key',
        '_publish.lock',
        '--output',
        'json',
        '--no-cli-pager',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required' },
      }
    );
  }

  const head = request('head-object');
  const current = head.status === 0 ? JSON.parse(head.stdout) : null;
  if (current && !current.ETag) throw Error('Missing ETag for _publish.lock.');
  const previous =
    current && current.ContentLength !== 0 ? receipt(bucket, endpoint, current.ETag) : null;
  if (previous && !abandoned(previous)) throw Error(busy);
  const condition = current ? ['--if-match', current.ETag] : ['--if-none-match', '*'];
  mkdirSync(directory, { recursive: true });
  const dir = mkdtempSync(path.join(tmpdir(), 'publisher-'));
  try {
    const body = path.join(dir, 'owner');
    writeFileSync(body, randomUUID());
    // Claim the same receipt a writer must remove before starting AWS.
    if (previous) unlinkSync(previous);
    const put = request('put-object', '--body', body, ...condition);
    if (put.status !== 0) {
      if (/PreconditionFailed|ConditionalRequestConflict|412|409/.test(put.stderr))
        throw Error(busy);
      throw Error('Cannot acquire _publish.lock. ' + (put.error || put.stderr));
    }
    const owner = JSON.parse(put.stdout).ETag;
    if (!owner) throw Error('Missing ETag for _publish.lock.');
    const file = receipt(bucket, endpoint, owner);
    markIdle(file);
    active = file;
    return () => {
      if (active !== file) return;
      active = undefined;
      const release = request('put-object', '--if-match', owner);
      if (release.status === 0 || /PreconditionFailed/.test(release.stderr))
        rmSync(file, { force: true });
      if (release.status !== 0)
        console.error('Cannot release _publish.lock.', release.error || release.stderr);
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function lockPublisher(target) {
  process.once('exit', acquirePublishLock(target));
}

export async function withPublishLock(target, res, action) {
  let release;
  try {
    release = acquirePublishLock(target);
  } catch (error) {
    res.writeHead(409, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: error.message }));
    return;
  }
  try {
    return await action();
  } finally {
    release();
  }
}
