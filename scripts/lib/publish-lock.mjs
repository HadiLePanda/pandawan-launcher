import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// An empty object is idle. Each owner writes unique bytes so a late release
// cannot clear a new owner's lock. Never expire a running upload by age.
export function acquirePublishLock({ bucket, endpoint }) {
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
  const busy = 'Publisher lock held. Check active publishers before clearing _publish.lock.';
  if (current && current.ContentLength !== 0) throw Error(busy);
  const condition = current ? ['--if-match', current.ETag] : ['--if-none-match', '*'];
  const dir = mkdtempSync(path.join(tmpdir(), 'publisher-'));
  try {
    const body = path.join(dir, 'owner');
    writeFileSync(body, randomUUID());
    const put = request('put-object', '--body', body, ...condition);
    if (put.status !== 0) {
      if (/PreconditionFailed|ConditionalRequestConflict|412|409/.test(put.stderr))
        throw Error(busy);
      throw Error('Cannot acquire _publish.lock. ' + (put.error || put.stderr));
    }
    const owner = JSON.parse(put.stdout).ETag;
    if (!owner) throw Error('Missing ETag for _publish.lock.');
    return () => {
      const release = request('put-object', '--if-match', owner);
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
