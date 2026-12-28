// Loaded only by the isolated publisher processes. Never delegate network commands.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

const bucket = path.resolve('bucket');
const object = (uri) => {
  const file = path.resolve(bucket, decodeURIComponent(new URL(uri).pathname.slice(1)));
  if (!file.startsWith(bucket + path.sep)) throw Error(uri);
  return file;
};
globalThis.fetch = async (url) => {
  const file = object(url);
  return existsSync(file) ? new Response(readFileSync(file)) : new Response(null, { status: 404 });
};

const assets = [
  [
    'latest.json',
    JSON.stringify({
      version: '1.0.0',
      platforms: {
        'windows-x86_64': { url: 'https://test.invalid/Demo-setup.exe', signature: 'fixture' },
      },
    }),
  ],
  ['Demo-setup.exe', 'installer'],
];
const spawn = childProcess.spawnSync;
childProcess.spawnSync = (cmd, args, options) => {
  if (cmd === 'python' || cmd === process.execPath) return spawn(cmd, args, options);
  if (cmd === 'gh') {
    if (args.includes('--slurp')) {
      const release = {
        tag_name: 'v1.0.0',
        assets: assets.map(([name, bytes], id) => ({ name, id, size: bytes.length })),
      };
      return { status: 0, stdout: JSON.stringify([[], [release]]) };
    }
    writeSync(options.stdio[1], assets[Number(args.at(-1).split('/').pop())][1]);
    return { status: 0 };
  }
  if (cmd !== 'aws') throw Error(cmd);
  if (args[1] === 'interrupt') process.exit(0);
  if (args[0] === 's3api' && args.includes('_publish.lock')) {
    const file = path.join(bucket, '_publish.lock');
    const owner = existsSync(file) ? readFileSync(file, 'utf8') : null;
    const state = (value) => ({
      status: 0,
      stdout: JSON.stringify({
        ETag: JSON.stringify(value),
        ContentLength: value.length,
      }),
    });
    if (args[1] === 'head-object') return owner === null ? { status: 1 } : state(owner);
    if (args[1] !== 'put-object') throw Error(args[1]);
    const [flag, condition] = args.slice(-2);
    if (
      owner === null
        ? flag !== '--if-none-match' || condition !== '*'
        : flag !== '--if-match' || condition !== JSON.stringify(owner)
    ) {
      return { status: 1, stderr: 'PreconditionFailed' };
    }
    mkdirSync(bucket, { recursive: true });
    const next = args.includes('--body')
      ? readFileSync(args[args.indexOf('--body') + 1], 'utf8')
      : '';
    writeFileSync(file, next);
    return state(next);
  }
  if (args[1] === 'get-object') {
    const file = object('s3://test/' + args[args.indexOf('--key') + 1]);
    if (!existsSync(file)) return { status: 1, stderr: '(NoSuchKey)' };
    copyFileSync(file, args.at(-1));
    return { status: 0 };
  }
  if (args[1] === 'list-multipart-uploads') return { status: 0, stdout: '{}' };
  if (args[1] !== 'cp') throw Error(args[1]);
  const [, , source, target] = args;
  if (target === process.env.TEST_FAIL_BEFORE) return { status: 1 };
  const remote = source.startsWith('s3://');
  appendFileSync('calls', (remote ? 'copy ' : 'put ') + target + '\n');
  const file = remote ? object(source) : source;
  if (!existsSync(file)) return { status: 1 };
  mkdirSync(path.dirname(object(target)), { recursive: true });
  copyFileSync(file, object(target));
  if (target === process.env.TEST_FAIL_AFTER) return { status: 1 };
  return { status: 0 };
};
syncBuiltinESMExports();
