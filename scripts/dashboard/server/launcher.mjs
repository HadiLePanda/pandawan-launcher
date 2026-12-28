import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { LATEST_KEY, cdnUrl } from '../../lib/r2-keys.mjs';
import { bumpVersion } from '../../lib/version.mjs';
import { runDidFail, runForTag, summariseRun } from '../../lib/ci-status.mjs';
import { CDN_FETCH_TIMEOUT_MS, readJson, JSON_REFUSED } from './http.mjs';
export function launcherRoutes({
  sendRead,
  cdnOrigin,
  repoRoot,
  invalidateCache,
  runScript,
  publication,
  runCommand,
}) {
  const execFileAsync = promisify(execFile);
  async function launcherStatus() {
    // Fetched over HTTP so this reflects exactly what an updater would see.
    // no-store because the live version is a live fact: a version just published
    // must not read as the previous one from a cache.
    let published = null;
    let publishedError = null;
    try {
      const response = await fetch(cdnUrl(cdnOrigin, LATEST_KEY), {
        cache: 'no-store',
        signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
      });
      if (response.ok) {
        const manifest = await response.json();
        const targets = Object.keys(manifest.platforms ?? {});
        published = {
          version: manifest.version ?? null,
          targets,
          artifactCount: new Set(Object.values(manifest.platforms ?? {}).map((entry) => entry.url))
            .size,
        };
      } else if (response.status !== 404) {
        // 404 is "nothing published yet"; anything else is "could not read", which
        // must not render as an empty bucket.
        publishedError = `latest.json answered HTTP ${response.status}`;
      }
    } catch (err) {
      // Unreachable is not the same fact as not published, so it is reported.
      publishedError = String(err?.message ?? err);
    }

    // Which releases exist, newest first. A missing gh, a logged-out gh and a JSON
    // shape this does not expect all answer an empty list; the panel still works
    // without it.
    const releases =
      (await ghJson(['release', 'list', '--limit', '10', '--json', 'tagName,isDraft'])) ?? [];

    const packageVersion = JSON.parse(
      await readFile(path.join(repoRoot, 'package.json'), 'utf-8')
    ).version;

    // What each bump level would produce from the repo's version, computed with
    // release.mjs's own rule so the preview and the release cannot disagree.
    const nextVersions = {
      patch: bumpVersion(packageVersion, 'patch'),
      minor: bumpVersion(packageVersion, 'minor'),
      major: bumpVersion(packageVersion, 'major'),
    };

    // The tag a release of this repo version would carry, and CI's run for it. The
    // version in package.json, NOT the newest GitHub release: after a bump the tag
    // is pushed before any release exists, so the release list still names the
    // previous version and would report the wrong run.
    const targetTag = packageVersion ? `v${packageVersion}` : null;
    const run = runForTag(await releaseWorkflowRuns(), targetTag);
    // Job conclusions exist only once the run is `completed`; reading jobs mid-run
    // costs a call for a status the headline word already gives, so they wait.
    const jobs = run && run.status === 'completed' ? await runJobs(run.databaseId) : [];
    const summary = summariseRun(run, jobs);
    // The reason a red run is red - a runner billing block, a missing secret, a
    // failed command - lives in an annotation, not in the job name. Fetched only
    // for a failed run, because that is the only time it exists.
    const reason = summary && runDidFail(summary) ? await failureReason(run.databaseId) : null;
    const ci = summary ? { ...summary, reason } : null;

    return {
      published,
      publishedError,
      releases,
      packageVersion,
      nextVersions,
      cdnOrigin,
      targetTag,
      ci,
    };
  }

  /**
   * Run `gh` and parse its JSON, or answer null.
   *
   * Async, because a synchronous child blocks the event loop for its whole duration and
   * these reads are what `/api/launcher/status` is made of. A missing `gh`, a logged-out
   * `gh`, a non-zero exit and an unexpected shape all answer null, so no caller can read
   * "no answer" as a fact about the repository.
   */
  async function ghJson(args) {
    try {
      const { stdout } = await execFileAsync('gh', args, { cwd: repoRoot, maxBuffer: 8 << 20 });
      return stdout ? JSON.parse(stdout) : null;
    } catch {
      return null;
    }
  }

  /** Run `git` and answer its stdout, or null. Async for the same reason as ghJson. */
  async function gitOut(args) {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: repoRoot, maxBuffer: 8 << 20 });
      return stdout;
    } catch {
      return null;
    }
  }

  /**
   * The release-workflow runs, newest first, or an empty list.
   *
   * A missing gh, a logged-out gh, or a JSON shape this does not expect all answer
   * an empty list: the panel then says "no run" rather than failing, and no caller
   * may read the absence as a pass.
   */
  async function releaseWorkflowRuns() {
    return (
      (await ghJson([
        'run',
        'list',
        '--workflow',
        'release.yml',
        '--json',
        'databaseId,status,conclusion,headBranch,event,url,createdAt',
        '--limit',
        '20',
      ])) ?? []
    );
  }

  /**
   * Whether a tag exists on the remote. Dispatching a workflow needs a pushed ref,
   * so a local-only tag would fail deep inside `gh` with a message about the ref.
   */
  async function remoteTagExists(tag) {
    const out = await gitOut(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]);
    return out !== null && out.trim() !== '';
  }

  /** The jobs of one run, or an empty list. Same "absence is not a pass" rule. */
  async function runJobs(runId) {
    const parsed = await ghJson(['run', 'view', String(runId), '--json', 'jobs']);
    return parsed?.jobs ?? [];
  }

  /**
   * The first failure annotation on a run's first failed job, or null.
   *
   * GitHub puts the reason a job did not run where the job list does not reach: a
   * runner block ("recent account payments have failed"), a missing secret, a
   * rejected step. Without it the panel can only say "failed", which for a
   * runner-side block is exactly the fact the operator cannot act on. Two API
   * calls, made only for a run that already failed.
   */
  async function failureReason(runId) {
    const jobs = await ghJson(['api', `repos/{owner}/{repo}/actions/runs/${runId}/jobs`]);
    const failed = (jobs?.jobs ?? []).find((job) => job?.conclusion === 'failure');
    if (!failed?.id) return null;

    const annotations = await ghJson([
      'api',
      `repos/{owner}/{repo}/check-runs/${failed.id}/annotations`,
    ]);
    if (!Array.isArray(annotations)) return null;

    const failure =
      annotations.find((a) => a?.annotation_level === 'failure') ?? annotations[0] ?? null;
    return failure?.message ?? null;
  }

  /**
   * The tag CI should have a run for, from the repo's own version. Shared by the
   * status read and the rerun verb so the run the panel names and the run the
   * button reruns can never be two different runs.
   */
  async function targetReleaseTag() {
    const packageVersion = JSON.parse(
      await readFile(path.join(repoRoot, 'package.json'), 'utf-8')
    ).version;
    return packageVersion ? `v${packageVersion}` : null;
  }

  return {
    'GET /api/launcher/status': async (req, res, url) => {
      return sendRead(res, url, launcherStatus);
    },
    'POST /api/launcher/publish': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      // The tag is validated before it is passed on, so a form value can never become
      // an option (publish-launcher treats anything starting with -- as a flag).
      const tag = String(payload.tag ?? '').trim();
      if (!/^v\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(tag)) {
        res.writeHead(400).end('tag must look like v0.1.1');
        return;
      }
      const argv = ['--tag', tag];
      // --dry-run changes nothing in the bucket, so it is the default and a real
      // upload has to be asked for explicitly.
      if (payload.confirm) argv.push('--confirm');

      // The launcher manifests land under launcher/ (which the inventory reads for
      // drift) and downloads.json drives the website panel; both are stale from this
      // moment - not when the child exits.
      invalidateCache('/api/inventory');
      invalidateCache('/api/website');

      // Noted on exit, and only for a real run, because a dry run rewrites nothing
      // and a timestamp would claim the site's data moved. The response body is
      // untouched: this rides on an exit callback rather than a new field.
      runScript('publish-launcher.mjs', argv, res, {
        onExit: (code) => {
          if (code === 0 && payload.confirm) publication.lastLauncherPublishAt = Date.now();
        },
      });
    },
    'POST /api/launcher/keys': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      // keys:check only reads the key and signs a throwaway file, so it is always
      // safe to run from here.
      runScript('check-updater-keys.cjs', [], res);
    },
    'POST /api/launcher/release': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      const level = ['patch', 'minor', 'major'].includes(payload.level) ? payload.level : 'patch';
      const argv = [level];
      // A dry run is the default, as for every other publish verb here. A real
      // release commits, tags and pushes, so it has to be asked for by name rather
      // than arrive as the absence of a flag.
      if (payload.confirm) argv.push('--confirm');

      // A release bumps the version a later publish ships, so the inventory's
      // picture of the launcher is about to move.
      invalidateCache('/api/inventory');

      runScript('release.mjs', argv, res);
    },
    'POST /api/launcher/build': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      const ALLOWED = ['windows', 'macos'];
      const requested = String(payload.platforms ?? 'windows,macos')
        .split(',')
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean);
      if (!requested.length) {
        res.writeHead(400).end('select at least one platform');
        return;
      }
      const unknown = requested.filter((name) => !ALLOWED.includes(name));
      if (unknown.length) {
        res.writeHead(400).end(`unknown platform(s): ${unknown.join(', ')}`);
        return;
      }
      const tag = await targetReleaseTag();
      if (!tag) {
        res.writeHead(400).end('the repo version could not be read, so there is no tag to build');
        return;
      }
      if (!(await remoteTagExists(tag))) {
        res.writeHead(409).end(`tag ${tag} is not on the remote. Push it, then build.`);
        return;
      }
      runCommand(
        'gh',
        ['workflow', 'run', 'release.yml', '--ref', tag, '-f', `platforms=${requested.join(',')}`],
        res
      );
    },
    'POST /api/launcher/retag': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      const argv = [];
      if (payload.confirm) argv.push('--confirm');
      // A moved tag changes what a later publish ships, so the launcher's picture
      // of what is built moves with it.
      invalidateCache('/api/inventory');
      runScript('retag.mjs', argv, res);
    },
    'POST /api/launcher/build-local': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      runScript('build-signed.cjs', [], res);
    },
  };
}
