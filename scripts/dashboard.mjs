// Local admin server. Keep all routes behind the loopback and token checks.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, r2Config } from './lib/r2.mjs';
import { TOKEN_HEADER, injectToken, requiresToken, tokenMatches } from './lib/dashboard-access.mjs';
import { killTree, processStartedAt, reapManifest, writeManifest } from './lib/service-reaper.mjs';
import { createCache } from './dashboard/server/cache.mjs';
import { createRoutes } from './dashboard/server/routes.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const assetDir = path.join(here, 'dashboard');

const repoRoot = path.resolve(here, '..');

// The public download page is a separate repository next to this one.
const siteRoot = path.resolve(repoRoot, '..', 'pandawan-launcher-site');

loadDotEnv();
const { cdnOrigin, endpoint, bucket } = r2Config();

const portArg = process.argv.indexOf('--port');
const PORT = portArg > -1 ? Number(process.argv[portArg + 1]) : 4400;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * The token every /api/ request must carry. A cross-origin page reaches loopback
 * with no preflight, so the bind address and the Host check are not enough; a custom
 * header is. Stable across restarts, or a restart would refuse every open tab.
 * Override with DASHBOARD_TOKEN.
 */
const tokenPath = path.join(os.tmpdir(), 'pandawan-dashboard-token');
const TOKEN = dashboardToken();

function dashboardToken() {
  const fromEnv = String(process.env.DASHBOARD_TOKEN ?? '').trim();
  if (fromEnv) return fromEnv;

  try {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    if (existing) return existing;
  } catch {
    /* no token file yet */
  }

  const minted = randomBytes(32).toString('hex');
  try {
    writeFileSync(tokenPath, `${minted}\n`, { mode: 0o600 });
  } catch (err) {
    console.warn(`Could not write ${tokenPath}: ${String(err?.message ?? err)}`);
  }
  return minted;
}

const artStagingDir = path.join(repoRoot, '.publish', 'artwork-staging');
rm(artStagingDir, { recursive: true, force: true }).catch(() => {});

// Whether the React dashboard app has been built. Checked once at startup so a
// request cannot see the answer change mid-session.
const appBuilt = existsSync(path.join(here, 'dashboard', 'app', 'dist', 'index.html'));

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  // A wrong content-type stops the browser executing a module script or applying
  // a stylesheet, which looks like an app that built fine and then did nothing.
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};
function rejectRebinding(req, res) {
  const host = (req.headers.host ?? '').split(':')[0].replace(/^\[|\]$/g, '');
  if (!LOOPBACK.has(host)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('This dashboard only answers requests from localhost.');
    return true;
  }
  return rejectCrossOrigin(req, res);
}

/**
 * Refuse a mutating request that some other page caused.
 *
 * The Host check above stops DNS rebinding; it does not stop CSRF, because a page
 * on any origin can send a simple POST (form or text/plain) to a loopback URL and
 * the browser will attach no Origin this server is entitled to trust. Every write
 * here touches R2 with real credentials, so a cross-origin write is refused and
 * application/json is required: both together force a CORS preflight that a
 * foreign page cannot pass.
 */
function rejectCrossOrigin(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;

  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try {
      host = new URL(origin).hostname;
    } catch {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Malformed Origin.');
      return true;
    }
    if (!LOOPBACK.has(host)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Cross-origin writes are refused; this dashboard is local-only.');
      return true;
    }
  }

  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/json') {
    res.writeHead(415, { 'content-type': 'text/plain' });
    res.end(`Send application/json, not ${type}.`);
    return true;
  }

  return false;
}

/**
 * Refuse a request that does not carry this run's token.
 *
 * The Host check stops a remote host and the Origin check stops a cross-origin write,
 * but neither stops a cross-origin READ: a page the operator visits can send a simple
 * GET to loopback with no preflight, and a read here is not free. Only a header such a
 * page cannot attach tells the panel apart from it, and the panel is served the value.
 */
function rejectWithoutToken(req, res, pathname) {
  if (!requiresToken(pathname)) return false;
  if (tokenMatches(TOKEN, req.headers[TOKEN_HEADER])) return false;

  res.writeHead(403, { 'content-type': 'text/plain' });
  res.end(
    `This request carried no ${TOKEN_HEADER} header. Reload the dashboard page. ` +
      'If it keeps refusing, the UI is older than the server: run ' +
      '`npm run dashboard:build`, then reload.'
  );
  return true;
}
/**
 * Where the React dashboard app builds to. Outside the repo-root dist/ on
 * purpose: the launcher bundles dist/ and this server holds R2 credentials.
 * scripts/dashboard/app/vite.config.ts and bundle_contents_tests.rs enforce it.
 */
const appDistDir = path.join(assetDir, 'app', 'dist');

/**
 * Serve a file from the React build, or the app shell for a client-side route.
 * no-store on everything, including hashed asset filenames: a cached index.html
 * pointing at assets that no longer exist is a blank page after every rebuild.
 *
 * @param pathname a request path, always starting with '/'
 * @returns {Promise<boolean>} true when the response was written here
 */
async function serveAppDist(res, pathname) {
  // Only inside app/dist: without this a request for `/../../.env` escapes a
  // process whose whole reason to exist is the credentials it holds. A malformed
  // percent-escape (GET /%) makes decodeURIComponent throw, and this async handler
  // has no outer catch, so answer it as "not a static file".
  let relative;
  try {
    relative = path.normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  } catch {
    return false;
  }
  const target = path.resolve(appDistDir, relative);
  if (target !== appDistDir && !target.startsWith(appDistDir + path.sep)) return false;

  let body;
  let file = target;
  try {
    body = await readFile(file);
  } catch {
    // SPA fallback: a client-side route like /games/catalog is not a file, so the
    // app shell is served for any path that did not resolve to one. Two kinds must
    // NOT get it: `/api/...`, where a 200 of HTML would look like a server bug at
    // the fetch call, and the app's own index.html, which resolved or there would
    // be no build.
    if (relative === 'index.html') return false;
    if (pathname === '/api' || pathname.startsWith('/api/')) return false;
    if (!appBuilt) return false;

    file = path.join(appDistDir, 'index.html');
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
  }

  // Injected on the way out rather than stored in the build, so the gate also covers
  // a build that predates it.
  if (path.basename(file) === 'index.html') {
    body = Buffer.from(injectToken(body.toString('utf8'), TOKEN), 'utf8');
  }

  res.writeHead(200, {
    'content-type': mimeTypes[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(body);
  return true;
}

/**
 * Run a publishing script and stream its output as server-sent events. The
 * scripts are not reimplemented here on purpose: publish-game.mjs carries the
 * channel/version guard, the version-stamped layout, platform validation and the
 * stale-multipart cleanup a dashboard copy would silently lose.
 *
 * `onExit` fires once, after the `done` event, with the child's exit code. It
 * exists because some facts are only knowable when a child exits, and it is a
 * hook only: the three SSE events, their order and their payload shape are
 * unchanged, so a caller that passes nothing behaves exactly as before.
 */
function runScript(name, args, res, { onExit } = {}) {
  streamChild(res, { id: name, onExit }, () =>
    spawn(process.execPath, [path.join(here, name), ...args], {
      cwd: path.resolve(here, '..'),
      env: process.env,
    })
  );
}

/**
 * Run an external command (gh, git) and stream it exactly as runScript streams a
 * node script. Used for the CI verbs, which are `gh` calls rather than one of the
 * publishing scripts - the two must share the SSE frame format, the close-kill
 * and the reap manifest, or a cancelled rerun would strand a process.
 */
function runCommand(command, args, res, { onExit } = {}) {
  streamChild(res, { id: command, onExit }, () =>
    spawn(command, args, { cwd: repoRoot, env: process.env, shell: false })
  );
}

/**
 * The shared body of runScript and runCommand: open the SSE response, spawn the
 * child, forward its output, then its exit code.
 *
 * `spawnChild` is a thunk rather than a ready child so the response head is
 * written before the spawn, matching the order the streaming pump always used.
 */
function streamChild(res, { id, onExit }, spawnChild) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const send = (event, data) => res.write(`event: ${event}\ndata: ${data}\n\n`);

  const child = spawnChild();

  // Recorded so a dashboard that dies mid-publish does not leave the upload
  // running behind it, with no window on screen to stop it.
  const script = { pid: child.pid, startedAt: processStartedAt(child.pid), id };
  runningScripts.add(script);
  persist();

  // Set by the child's own close, because a normal completion ends the response
  // and would otherwise cancel the child it just finished reporting on.
  let finished = false;

  // A closed tab, a reload or a sleeping laptop drops the stream mid-publish and
  // leaves the upload running with nothing left to stop it. Cancelling kills the
  // tree: the child records the exit in its own handler, and a taskkill that did
  // not land leaves the manifest entry for the watchdog to reap.
  res.on('close', () => {
    if (finished) return;
    finished = true;
    killTree(child.pid);
  });

  child.stdout.on('data', (chunk) => send('output', String(chunk)));
  child.stderr.on('data', (chunk) => send('output', String(chunk)));
  child.on('error', (err) => send('error', String(err)));
  child.on('close', (code) => {
    finished = true;
    runningScripts.delete(script);
    persist();
    send('done', JSON.stringify({ code }));
    res.end();
    // After the stream is closed, so the hook cannot interleave output into an
    // ended response; its own failure is swallowed - bookkeeping must never change
    // what the client saw.
    try {
      onExit?.(code);
    } catch {
      // Nothing to do - the publish already happened either way.
    }
  });
}

/**
 * Every dev surface, as data. `port` is what makes "is it up" answerable - a
 * service is running when something listens there - and it lets the panel report
 * a target as up even when the dashboard did not start it, which stops Stop from
 * claiming to own someone else's process.
 */
// A `.bat` service is OPENED, not spawned: `start` gives it its own console
// window that outlives the dashboard and whose output the user reads directly,
// rather than truncating `npm run tauri:dev` into a 1500-char tail. Consequence:
// an opened service has pid null, so persist() filters it out and stop() cannot
// kill it (it only stops offering to reopen one).
const SERVICES = [
  {
    id: 'launcher',
    name: 'Launcher',
    note: 'Tauri app with hot reload, in its own window. First build takes minutes.',
    bat: 'run-launcher.bat',
    cwd: repoRoot,
    port: 1420,
    url: null,
  },
  {
    id: 'dashboard',
    name: 'Publishing dashboard',
    note: 'Local R2 publish panel. Needs .env for credentials.',
    cwd: repoRoot,
    command: 'npm',
    args: ['run', 'dashboard'],
    port: 4400,
    url: 'http://127.0.0.1:4400',
  },
  {
    id: 'website',
    name: 'Website',
    note: 'pandawan-launcher-site, via wrangler pages dev.',
    bat: 'run-website.bat',
    cwd: repoRoot,
    port: 8788,
    url: 'http://127.0.0.1:8788',
    // The site is a sibling checkout, so the .bat is only runnable when present.
    requires: siteRoot,
  },
];

/**
 * Crash-safe record of what this hub started. On Windows, closing a console app
 * does not reliably deliver SIGINT or SIGTERM, and process.on('exit') does not
 * run when the window is closed with X - exactly how run-dashboard.bat ends - so
 * the reap-on-exit handler is best effort and a hard kill would strand every tree
 * it started. The on-disk manifest is the real guarantee, and two cleaners read
 * it: the watchdog the moment this process dies, and the next launch for anything
 * a hard kill stranded. Each pid is written with its process start time, which is
 * what makes killing it later safe - a recycled pid will not match, so it is
 * never killed.
 */
const manifestPath = path.join(os.tmpdir(), 'pandawan-dashboard-services.json');

/**
 * Mirror the live map to disk so the watchdog and the next launch can clean up
 * after this one.
 */
function persist() {
  writeManifest(
    manifestPath,
    [
      // `pid` is null for a service opened in its own window: there is no process
      // of ours to remember, so it is left out rather than persisted as "unknown
      // pid" on the next launch.
      ...[...started.values()].map((e) => ({
        pid: e.pid,
        startedAt: e.startedAt,
        id: e.service.id,
      })),
      ...[...runningScripts].map((e) => ({ pid: e.pid, startedAt: e.startedAt, id: e.id })),
    ].filter((e) => e.pid)
  );
}

/**
 * Nothing inside this process runs when its window is closed with X, so when the
 * killing has to happen the process doing it must outlive us. The watchdog holds
 * the write end of our stdin and is never sent a byte: the pipe closing is the
 * death notice, so the manifest is reaped the moment this process goes, whether
 * that was a window close, a crash or a kill from outside.
 */
function startWatchdog() {
  const child = spawn(process.execPath, [path.join(here, 'dashboard-watchdog.mjs'), manifestPath], {
    detached: true,
    // A background reaper, not a service: it opens no console window of its own.
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  // The pipe is the signal and stays open; unref only releases the event loop,
  // which is what lets a dashboard that finishes on its own still exit.
  child.stdin?.unref?.();
  child.unref();
}

/**
 * The toolchain directories scripts/dev-env.bat adds on a double-click, mirrored
 * here because the dashboard starts commands directly. Without it a hub started
 * from a desktop predating a Rust install cannot find cargo.
 */
function buildEnv() {
  const env = { ...process.env };

  // Windows spells this variable "Path" far more often than "PATH", and env keys
  // are case-insensitive to the OS but case-SENSITIVE to a JS object, so reading
  // env.PATH returned undefined and prepending produced the literal string
  // "dir;undefined" - destroying PATH for every child. Use whichever spelling
  // this process actually has.
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';

  const add = (dir) => {
    if (dir && existsSync(dir)) env[pathKey] = `${dir};${env[pathKey] ?? ''}`;
  };

  const userProfile = env.USERPROFILE || `${env.SystemDrive || 'C:'}\\Users\\${env.USERNAME}`;
  if (spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status !== 0) {
    add(path.join(userProfile, '.cargo', 'bin'));
  }
  add('C:\\Program Files\\Amazon\\AWSCLIV2');
  return env;
}

/**
 * Everything the dashboard has started, keyed by service id. `pid` is the root of
 * the tree we spawned; the whole tree dies with it, so children are not tracked.
 */
const started = new Map();

/**
 * Publishing scripts currently running, as `{ pid, startedAt, id }`. They are
 * not services and have no SERVICES entry, but an in-flight upload is exactly
 * the thing that must not be left running with nothing on screen to stop it, so
 * they are recorded the same way.
 */
const runningScripts = new Set();

/** True when something is accepting connections on the port. */
function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    // The timeout matters: a port held by a half-dead process accepts the
    // connection slowly, and a hung probe would stall the whole status poll.
    socket.setTimeout(700);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function start(service) {
  if (started.has(service.id)) return { ok: false, error: 'already started by the dashboard' };
  if (service.requires && !existsSync(service.requires)) {
    return { ok: false, error: `folder not found: ${service.requires}` };
  }

  // `shell: true` on Windows resolves `npm`/`python` through the PATHEXT lookup.
  // The pid then belongs to cmd.exe rather than to node, which is harmless here
  // precisely because killTree walks the tree.
  const comspec = process.env.ComSpec || 'cmd.exe';

  // A .bat service is opened, not spawned: `start` gives it its own console
  // window that outlives this dashboard. `start` returns as soon as the window
  // opens, so there is nothing to wait on and nothing keeping this process alive.
  if (service.bat) {
    const child = spawn(comspec, ['/d', '/s', '/c', 'start', '""', service.bat], {
      cwd: service.cwd,
      env: buildEnv(),
      shell: false,
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    started.set(service.id, {
      // pid null: the console window belongs to cmd, and killing it would close
      // the user's terminal rather than the dev server. Presence is tracked by the
      // port instead, which is what the user actually cares about.
      pid: null,
      startedAt: null,
      service,
      exited: false,
    });
    persist();
    return { ok: true, opened: true };
  }

  const commandLine = [service.command, ...service.args].join(' ');
  const child = spawn(comspec, ['/d', '/s', '/c', commandLine], {
    cwd: service.cwd,
    env: buildEnv(),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tail = [];
  // Output is kept, not discarded: a service that dies during startup is the most
  // common failure here, and with stdio ignored the only symptom was a button
  // that stopped working.
  const collect = (chunk) => {
    tail.push(chunk.toString());
    while (tail.length > 1 && tail.join('').length > 1500) tail.shift();
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);

  const entry = {
    pid: child.pid,
    startedAt: processStartedAt(child.pid),
    tail,
    service,
    exited: false,
  };
  started.set(service.id, entry);
  persist();

  // On an unexpected exit the entry is kept (marked exited) rather than deleted,
  // so the status endpoint can still report why the service died. Starting the
  // same service again overwrites it.
  child.on('error', (err) => {
    tail.push('\nspawn failed: ' + err.message);
    entry.exited = true;
  });
  child.on('exit', () => {
    entry.exited = true;
  });

  return { ok: true, pid: child.pid };
}

function stop(id) {
  const entry = started.get(id);
  if (!entry) return { ok: false, error: 'not started by the dashboard' };

  // An opened service has no process of ours to kill, and killing the window
  // would close the user's terminal rather than the dev server. The window is
  // theirs to close; the button only stops offering to reopen one.
  if (!entry.pid) {
    started.delete(id);
    persist();
    return { ok: true, opened: true, note: 'close its window to stop it' };
  }

  killTree(entry.pid);
  started.delete(id);
  persist();
  return { ok: true };
}

async function status() {
  return Promise.all(
    SERVICES.map(async (service) => {
      const entry = started.get(service.id);
      return {
        ...service,
        up: await portInUse(service.port),
        ours: Boolean(entry) && !entry.exited,
        // True when this service runs in its own console window rather than as a
        // process we can stop. The UI needs it to avoid offering a Stop button that
        // would only kill part of the tree, and to say where the output is going.
        opened: Boolean(service.bat),
        // The last few lines of output, so a service that failed to start can
        // explain itself in the page. Always null for a `bat` service: its output
        // is in its own window, not here.
        log: entry?.exited ? entry.tail.join('').trim().slice(-600) : null,
      };
    })
  );
}

/**
 * The pid currently listening on a loopback port, or null. Used by the explicit
 * "stop it anyway" action: a service whose root process died can leave a
 * descendant still holding the port, and that descendant is no longer provably
 * ours, so killing it automatically could kill an unrelated program that later
 * inherited the pid. Making it a button keeps the decision with the person who
 * can see what they are stopping.
 */
function listenerPid(port) {
  const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', maxBuffer: 1 << 24 });
  for (const line of (out.stdout ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // columns: protocol, local address, foreign address, state, pid
    if (parts.length < 5 || parts[3] !== 'LISTENING') continue;
    // Take the port from the local-address column rather than matching the whole
    // line: a server may bind 0.0.0.0, and a regex pinned to loopback silently
    // failed to find exactly the processes it was meant to clean up.
    const local = parts[1];
    const colon = local.lastIndexOf(':');
    if (colon === -1 || Number(local.slice(colon + 1)) !== port) continue;
    const pid = Number(parts[parts.length - 1]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

function forceStop(id) {
  const service = SERVICES.find((s) => s.id === id);
  if (!service) return { ok: false, error: 'unknown service' };
  const pid = listenerPid(service.port);
  if (!pid) return { ok: false, error: 'nothing is listening on that port' };
  killTree(pid);
  started.delete(id);
  persist();
  return { ok: true, pid };
}

/**
 * Resolve an operator-supplied local artwork path, refusing anything that did not
 * come from `/api/art/stage`.
 *
 * The only legitimate producer of these paths is the stage route, which writes
 * under `artStagingDir` and hands back an absolute path for the existing
 * `--icon-file` flow. Checking only that a path exists let a request name any file
 * on the machine -- `.env` included -- and the publisher would hash its bytes and
 * `aws s3 cp` them to a public content-addressed URL. One check, at the only two
 * call sites, closes it.
 */
function resolveStagedArtwork(res, raw) {
  const localPath = path.resolve(String(raw).trim());
  const stage = path.resolve(artStagingDir) + path.sep;
  if (!localPath.startsWith(stage)) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Only artwork staged by /api/art/stage can be uploaded.');
    return null;
  }
  if (!existsSync(localPath)) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(`No such staged file: ${raw}`);
    return null;
  }
  return localPath;
}

const cache = createCache();
const { CACHE_TTL_ONLINE_MS, CACHE_TTL_LOCAL_MS } = cache;
const routes = createRoutes({
  ...cache,
  repoRoot,
  siteRoot,
  cdnOrigin,
  endpoint,
  bucket,
  artStagingDir,
  resolveStagedArtwork,
  runScript,
  runCommand,
  SERVICES,
  status,
  start,
  stop,
  forceStop,
});
const server = http.createServer(async (req, res) => {
  if (rejectRebinding(req, res)) return;

  const url = new URL(req.url, 'http://localhost');
  if (rejectWithoutToken(req, res, url.pathname)) return;

  const route = routes[req.method + ' ' + url.pathname];
  if (route) return route(req, res, url);
  // --- Static files -------------------------------------------------------
  //
  // The React build's files, and its app shell for any path that is not a file -
  // so `/` and a deep client-side link like /games/catalog both load.
  if (await serveAppDist(res, url.pathname)) return;

  // An unknown /api/ path is a caller bug, not a client-side route: answering it
  // with the app shell would turn "does not exist" into a 200 of HTML that a JSON
  // parser reports as a syntax error. Explicitly not falling through.
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `no such endpoint: ${req.method} ${url.pathname}` }));
    return;
  }

  // The only remaining explanation is a build that is not there, and saying so
  // beats a bare 404 that reads like a broken route.
  res.writeHead(appBuilt ? 404 : 503, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(
    appBuilt
      ? 'not found'
      : 'The dashboard app is not built. Run `npm run dashboard:build`, then reload.'
  );
});

for (const signal of ['exit', 'SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const entry of started.values()) killTree(entry.pid);
    for (const entry of runningScripts) killTree(entry.pid);
    started.clear();
    runningScripts.clear();
    writeManifest(manifestPath, []);
    if (signal !== 'exit') process.exit(0);
  });
}

startWatchdog();

const reaped = reapManifest(manifestPath);

// Without this, a port already in use is an unhandled 'error' event: the process
// dies on a stack trace that never names the port, and the .bat launchers go on
// polling it until their own timeout instead of reporting the collision at once.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `Port ${PORT} is already in use - close whatever is listening there, or pass --port.`
    );
  } else {
    console.error(`Dashboard server error: ${String(err?.message ?? err)}`);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  if (reaped) console.log(`Stopped ${reaped} leftover service tree(s) from a previous run`);
  console.log(`Dashboard on http://127.0.0.1:${PORT}`);
  console.log(`Bucket: ${bucket}`);
  // Once, at startup: a missing build is the only thing that can serve nothing.
  console.log(
    appBuilt
      ? 'UI: React build (scripts/dashboard/app/dist)'
      : 'UI: NOT BUILT - run `npm run dashboard:build`'
  );
  // A request refused for a missing token is otherwise indistinguishable from a
  // broken route.
  console.log(`/api/ requests need the ${TOKEN_HEADER} header; token file: ${tokenPath}`);
  // The effective values are printed because they are what an operator needs when
  // a panel looks stale.
  console.log(
    `Read cache TTL: ${CACHE_TTL_ONLINE_MS}ms online (DASHBOARD_CACHE_TTL_MS), ` +
      `${CACHE_TTL_LOCAL_MS}ms local (DASHBOARD_CACHE_TTL_LOCAL_MS)`
  );
});
