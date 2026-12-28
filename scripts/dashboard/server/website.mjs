import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DOWNLOADS_KEY, cdnUrl } from '../../lib/r2-keys.mjs';
import {
  SITE_PLATFORM_NAMES,
  SITE_PLATFORMS,
  SITE_PROJECT_NAME,
  parseAheadCount,
  parseGitRemote,
  parsePagesDeployments,
  siteGitSummary,
  siteMissingMessage,
  summariseDownloads,
} from '../../lib/website-status.mjs';
import { CDN_FETCH_TIMEOUT_MS, readJson, JSON_REFUSED } from './http.mjs';
export function websiteRoutes({ siteRoot, cdnOrigin, publication, sendRead, invalidateCache }) {
  /**
   * The git facts about the site repo, read with spawnSync. Read-only commands and
   * `-C <siteRoot>` rather than a cwd change, so nothing here can touch another
   * repository's index or working tree. `dirty` counts untracked files: they are
   * still files in the tree a deploy would ship. Every command is allowed to fail
   * - git may be absent, a fresh clone may have no commits - and that is reported
   * as unknown facts rather than refusing the panel.
   */
  function readSiteGit() {
    const run = (args) =>
      spawnSync('git', ['-C', siteRoot, ...args], {
        encoding: 'utf-8',
        shell: false,
        // Bounded: the default is infinite, and a hung git would hang the status
        // poll with it.
        timeout: 10_000,
      });

    const text = (out) => (out && out.status === 0 ? String(out.stdout ?? '') : '');

    const status = run(['status', '--porcelain']);
    const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
    const commit = run(['rev-parse', '--short', 'HEAD']);
    const subject = run(['log', '-1', '--pretty=%s']);
    // `get-url origin` rather than `remote`: the latter prints one line per remote
    // per direction, and parseGitRemote takes the first, which is alphabetical
    // rather than the one a deploy would push to. The full list is the fallback for
    // a repo whose remote is not named "origin".
    const origin = run(['remote', 'get-url', 'origin']);
    const remotes = run(['remote', '-v']);
    // Absent upstream is normal, so a non-zero exit here means "unknown", not
    // "behind".
    const ahead = run(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);

    return siteGitSummary({
      porcelain: text(status),
      branch: text(branch).trim(),
      commit: text(commit).trim(),
      subject: text(subject).trim(),
      ahead: parseAheadCount(text(ahead)),
      remote: text(origin).trim() || parseGitRemote(text(remotes)),
    });
  }

  /**
   * The live Pages deployment list, or why it could not be read. `available: false`
   * is a first-class answer: wrangler is a devDependency of the site repo and this
   * must work where it is not installed or not authenticated. It runs through the
   * site's own node_modules rather than a global wrangler, which the site's README
   * forbids installing. `--json` suppresses the banner; a warning printed in front
   * of the array is still recovered by parsePagesDeployments.
   */
  function readPagesDeployments() {
    const wrangler = path.join(siteRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    if (!existsSync(wrangler)) {
      return {
        available: false,
        reason: 'wrangler is not installed in the site repo (npm install there)',
        latest: null,
        deployments: [],
      };
    }

    const out = spawnSync(
      process.execPath,
      [wrangler, 'pages', 'deployment', 'list', '--project-name', SITE_PROJECT_NAME, '--json'],
      {
        cwd: siteRoot,
        encoding: 'utf-8',
        shell: false,
        // Talks to the Cloudflare API; a hung request must not hold the status poll.
        timeout: 20_000,
      }
    );

    if (out.error)
      return {
        available: false,
        reason: String(out.error.message ?? out.error),
        latest: null,
        deployments: [],
      };
    if (out.status !== 0) {
      // wrangler's own stderr is the actionable part ("not logged in"); first line
      // only, and never its stdout, which for a failed call can hold a whole error
      // payload.
      const reason = (String(out.stderr ?? '') || String(out.stdout ?? ''))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return {
        available: false,
        reason: `wrangler exited ${out.status}${reason ? `: ${reason}` : ''}`,
        latest: null,
        deployments: [],
      };
    }

    const parsed = parsePagesDeployments(out.stdout);
    if (parsed.error) {
      return { available: false, reason: parsed.error, latest: null, deployments: [] };
    }
    return {
      available: true,
      reason: null,
      latest: parsed.latest,
      deployments: parsed.deployments,
    };
  }

  /**
   * Whether a download URL resolves, and how big it is. A HEAD, not a GET:
   * downloading a 200 MB installer to answer "would this button work" is not a
   * check, and R2 sends content-length on HEAD. A failed check is reported per
   * artifact rather than thrown: one missing .dmg is the state this panel exists
   * to surface, not a failure of the endpoint.
   */
  async function headArtifact(url) {
    try {
      const response = await fetch(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
      });
      const length = Number(response.headers.get('content-length'));
      return {
        ok: response.ok,
        status: response.status,
        // Null rather than 0: "no header" and "empty file" are different facts, and
        // only the second is a broken download.
        size: Number.isFinite(length) && length > 0 ? length : null,
      };
    } catch (err) {
      return { ok: false, status: null, size: null, error: String(err?.message ?? err) };
    }
  }

  /**
   * The website panel's one number that matters: what the page is showing.
   * downloads.json is fetched from the CDN, not the site repo, because the site
   * reads it from there and the checkout has no copy. no-store because it is a
   * mutable index: a cached response would report a version no longer offered.
   * Returned as {error} rather than thrown so the rest of the panel still shows
   * when the bucket cannot be reached.
   */
  async function readLiveDownloads() {
    const url = cdnUrl(cdnOrigin, DOWNLOADS_KEY);
    let response;
    try {
      response = await fetch(url, {
        cache: 'no-store',
        signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      return { url, error: String(err?.message ?? err), ...summariseDownloads(null) };
    }

    if (!response.ok) {
      return { url, error: `HTTP ${response.status}`, ...summariseDownloads(null) };
    }

    let doc;
    try {
      doc = await response.json();
    } catch (err) {
      return { url, error: `not valid JSON: ${err.message}`, ...summariseDownloads(null) };
    }

    const summary = summariseDownloads(doc);
    // Only the preferred artifact is HEAD-checked: a request per file a person
    // could click is too many, and the site's own verify walks every URL anyway.
    const platforms = await Promise.all(
      summary.platforms.map(async (platform) => {
        if (!platform.preferred) return platform;
        return {
          ...platform,
          preferred: { ...platform.preferred, ...(await headArtifact(platform.preferred.url)) },
        };
      })
    );

    return { url, error: null, version: summary.version, platforms };
  }

  /**
   * Everything the Website panel shows. Read-only: nothing here writes to the site
   * repo or runs a git write command. The three sources answer three different
   * questions and are deliberately not collapsed into one "up to date" flag - the
   * checkout is what WOULD be deployed, the deployments are what IS deployed, and
   * downloads.json is what the live page SHOWS. Publishing a launcher version
   * moves only the third, so an old deployment can still show today's version.
   */
  async function websiteStatus() {
    const present = existsSync(siteRoot);
    if (!present) {
      // The other fields are omitted rather than nulled: a row of nulls reads like
      // a broken panel rather than a missing folder.
      return {
        present: false,
        path: siteRoot,
        reason: siteMissingMessage(siteRoot),
        lastPublished: publication.lastLauncherPublishAt,
      };
    }

    const [downloads, pages] = await Promise.all([readLiveDownloads(), readPagesDeployments()]);
    const git = readSiteGit();

    return {
      present: true,
      path: siteRoot,
      git,
      pages,
      downloads,
      lastPublished: publication.lastLauncherPublishAt,
      // Served so the client need not hard-code a project name or infer one.
      project: SITE_PROJECT_NAME,
      platforms: SITE_PLATFORMS.map((id) => ({ id, name: SITE_PLATFORM_NAMES[id] ?? id })),
    };
  }

  /**
   * Refuse a site-repo action when the checkout is absent, answering the request
   * itself. Returns true when it answered. A missing sibling repository is an
   * ordinary state and must read as "here is where I looked" rather than an
   * unhandled ENOENT.
   */
  function siteAbsentResponse(res) {
    if (existsSync(siteRoot)) return false;
    res.writeHead(409, { 'content-type': 'text/plain' }).end(siteMissingMessage(siteRoot));
    return true;
  }

  // A fixed set, because cmd.exe /c re-parses its command line: a name from anywhere
  // else could append its own command with `&`.
  const SITE_SCRIPTS = new Set(['verify', 'deploy']);

  /**
   * Run an npm script in the site repo. cmd.exe rather than a direct npm spawn: spawning
   * a `.cmd` with shell:false raises EINVAL on current Node.
   */
  function runSiteScript(script, res) {
    if (!SITE_SCRIPTS.has(script)) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`No site script named ${script}.`);
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    const send = (event, data) => res.write(`event: ${event}\ndata: ${data}\n\n`);

    const comspec = process.env.ComSpec || 'cmd.exe';
    const commandLine = `npm run ${script}`;
    const child = spawn(comspec, ['/d', '/s', '/c', commandLine], {
      cwd: siteRoot,
      env: process.env,
      shell: false,
    });

    child.stdout?.on('data', (chunk) => send('output', String(chunk)));
    child.stderr?.on('data', (chunk) => send('output', String(chunk)));
    child.on('error', (err) => send('error', String(err)));
    child.on('close', (code) => {
      invalidateCache('/api/website');
      send('done', JSON.stringify({ code }));
      res.end();
    });
  }

  return {
    'GET /api/website': async (req, res, url) => {
      return sendRead(res, url, websiteStatus);
    },
    'POST /api/website/verify': async (req, res, url) => {
      const missing = siteAbsentResponse(res);
      if (missing) return;

      // The site repo's own `npm run verify`, not a reimplementation: it prints what
      // the page will render from the LIVE downloads.json and exits non-zero on a
      // problem, which catches "published a launcher build whose .msi never landed
      // on the bucket" before a player clicks it. Its real network requests to R2 are
      // the point, not a side effect.
      invalidateCache('/api/website');
      runSiteScript('verify', res);
    },
    'POST /api/website/deploy': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      const missing = siteAbsentResponse(res);
      if (missing) return;

      // Publishes the LIVE public site (`build && wrangler pages deploy dist`), which
      // replaces what every visitor sees. No dry run and no undo, so it is refused
      // unless the request says confirm: true. Strictly `=== true`: a truthy string
      // from a form would otherwise sail through a check meant to be deliberate.
      if (payload.confirm !== true) {
        res
          .writeHead(400)
          .end(
            'This publishes the website repo to Cloudflare Pages, replacing the live public ' +
              'download page for everyone. It cannot be undone from here. Send confirm: true ' +
              'to proceed.'
          );
        return;
      }

      // Warn about a dirty tree rather than blocking, and say what is uncommitted: a
      // deploy that silently ships a half-finished edit is the failure this prevents,
      // but the operator may have intended exactly those changes.
      const git = readSiteGit();
      if (git.dirty) {
        const detail = `${git.changedFiles} uncommitted change(s) in the site repo`;
        const ahead = git.ahead === null ? null : `${git.ahead} commit(s) not pushed`;
        process.stdout.write(
          `[website] deploying with ${detail}${ahead ? `, ${ahead}` : ''} - the deploy ships the working tree, not the remote.\n`
        );
      }

      // wrangler only reads the checkout and uploads dist; the dashboard writes
      // nothing to the site repo.
      invalidateCache('/api/website');
      runSiteScript('deploy', res);
    },
  };
}
