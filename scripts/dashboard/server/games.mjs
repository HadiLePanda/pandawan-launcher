import { S3, listKeysWithMeta } from '../../lib/r2.mjs';
import { FIELDS, FIELD_SPEC } from '../../lib/metadata-fields.mjs';
import { isFlagLike } from '../../lib/args.mjs';
import { buildPublishArgv } from '../../lib/publish-argv.mjs';
import { readGameMetadata } from '../../lib/game-metadata.mjs';
import { CDN_FETCH_TIMEOUT_MS, readJson, JSON_REFUSED } from './http.mjs';
export function gamesRoutes({
  bucket,
  endpoint,
  cdnOrigin,
  sendRead,
  invalidateCache,
  runScript,
  resolveStagedArtwork,
}) {
  const PLATFORMS = ['windows', 'macos'];
  /**
   * Every game, channel, version and platform currently on the bucket, built from
   * one recursive listing plus latest.json per channel.
   */
  async function buildInventory() {
    const keys = await listKeysWithMeta(S3.s3Uri(bucket, 'games/'), {
      endpoint,
      throwOnFailure: true,
    });
    const games = new Map();

    const channelOf = (key) => {
      const parts = key.replace(/^games\//, '').split('/');
      return parts.length >= 2 ? { id: parts[0], channel: parts[1], parts } : null;
    };

    const bucketFor = (id) => {
      if (!games.has(id)) games.set(id, new Map());
      return games.get(id);
    };

    // A version is identified by the manifest sitting directly beneath it: inferring
    // from path shape alone misreads a flat publish, where a game's files sit in the
    // channel directory and its first folder is not a version. Each version carries
    // the newest timestamp among its objects (the real ship time); reading it from
    // the versioned manifest's HTTP header would report a backfilled build as
    // shipped today.
    const stamp = (record, iso) => {
      if (iso && (!record.lastModified || iso > record.lastModified)) {
        record.lastModified = iso;
      }
    };

    // A flat channel's ship time lives on the channel itself, since there is no
    // version directory to hang it off.
    const flatStamps = new Map();

    for (const entry of keys) {
      const loc = channelOf(entry.key);
      if (!loc) continue;
      const rest = loc.parts.slice(2);
      if (rest.length === 1 && rest[0] === 'manifest.json') {
        // A flat, pre-version-stamped channel: registered here or it never appears.
        const channels = bucketFor(loc.id);
        if (!channels.has(loc.channel)) channels.set(loc.channel, new Map());
        const key = `${loc.id}/${loc.channel}`;
        const current = flatStamps.get(key);
        if (entry.lastModified && (!current || entry.lastModified > current)) {
          flatStamps.set(key, entry.lastModified);
        }
        continue;
      }
      if (rest.length !== 2 || rest[1] !== 'manifest.json') continue;
      const channels = bucketFor(loc.id);
      if (!channels.has(loc.channel)) channels.set(loc.channel, new Map());
      const versions = channels.get(loc.channel);
      if (!versions.has(rest[0]))
        versions.set(rest[0], { platforms: new Set(), lastModified: null });
      continue;
    }

    // Everything inside a known version directory belongs to that build: this pass
    // records platform subdirectories and stamps the build's ship time.
    for (const entry of keys) {
      const loc = channelOf(entry.key);
      if (!loc) continue;
      const channels = bucketFor(loc.id);
      const versions = channels.get(loc.channel);
      const record = versions?.get(loc.parts[2]);
      if (!record) continue;
      if (PLATFORMS.includes(loc.parts[3])) record.platforms.add(loc.parts[3]);
      // Manifests are excluded: they are metadata that can be rewritten long after
      // the build shipped, and including them would report when the manifest was
      // last touched rather than when the build was published.
      if (!loc.parts.includes('manifest.json')) stamp(record, entry.lastModified);
    }

    const result = [];
    for (const [id, channels] of games) {
      const channelList = [];
      for (const [channel, versions] of channels) {
        const published = [...versions.entries()]
          .map(([version, record]) => ({
            version,
            platforms: record.platforms.size > 0 ? [...record.platforms].sort() : ['windows'],
          }))
          .sort((a, b) => (a.version < b.version ? 1 : -1));

        let latest = null;
        try {
          const res = await fetch(`${cdnOrigin}/games/${id}/${channel}/latest.json`, {
            signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
          });
          if (res.ok) latest = await res.json();
        } catch {
          latest = null;
        }

        // A channel with no index still serves its flat manifest, so the launcher
        // installs it; reporting every platform as empty would say the opposite.
        if (!latest) {
          try {
            const res = await fetch(`${cdnOrigin}/games/${id}/${channel}/manifest.json`, {
              signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
            });
            if (res.ok) {
              const manifest = await res.json();
              latest = { windows: { version: manifest.version, build: manifest.build_number } };
            }
          } catch {
            latest = null;
          }
        }

        channelList.push({
          channel,
          latest,
          published,
          // Ship time per platform from the bucket listing rather than a header: a
          // backfilled build's manifest was written today, its files are older.
          updated: shipTimes(versions, flatStamps.get(`${id}/${channel}`), latest),
          // Driven by latest.json, since a flat publish has no platform directories.
          platforms:
            Object.keys(latest ?? {}).length > 0
              ? Object.keys(latest)
              : PLATFORMS.filter((p) => published.some((v) => v.platforms.includes(p))),
        });
      }
      result.push({ id, channels: channelList });
    }

    return result.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Ship time per platform, taken from the version each one is pinned to. A flat
   * channel has no version directory, so it falls back to the channel's own time.
   */
  function shipTimes(versions, flatStamp, latest) {
    const stamps = {};
    for (const platform of Object.keys(latest ?? {})) {
      const record = versions.get(latest[platform].version);
      stamps[platform] = record?.lastModified ?? flatStamp ?? null;
    }
    return stamps;
  }

  /** Channels where the platforms disagree on the current version. */
  function findDrift(inventory) {
    const drift = [];
    for (const game of inventory) {
      for (const channel of game.channels) {
        const versions = Object.values(channel.latest ?? {}).map((entry) => entry.version);
        if (new Set(versions).size > 1) {
          drift.push({ gameId: game.id, channel: channel.channel, versions: channel.latest });
        }
      }
    }
    return drift;
  }

  return {
    'GET /api/inventory': async (req, res, url) => {
      return sendRead(res, url, async () => {
        const inventory = await buildInventory();
        return { inventory, drift: findDrift(inventory) };
      });
    },
    'POST /api/publish': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      // Assembled from named fields rather than forwarded, so the form cannot pass
      // through a flag the UI never offers.
      const plan = buildPublishArgv(payload);
      if (plan.error) {
        res.writeHead(400).end(plan.error);
        return;
      }

      // A build publish changes the inventory, rewrites manifest.json and
      // latest.json (which readGameMetadata fetches), and can ship artwork - so
      // inventory + meta + art all go stale on acceptance, not on child exit.
      // Dropped after the request is accepted: a refused one changes nothing.
      invalidateCache('/api/inventory');
      invalidateCache('/api/meta');
      invalidateCache('/api/art');

      runScript('publish-game.mjs', plan.argv, res);
    },
    'POST /api/prune': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      // prune-builds deletes build directories, so its argv is assembled from named
      // fields rather than forwarded: the form cannot smuggle in flags like
      // --clean-flat or --older-than that the UI never offers.
      const gameId = String(payload.gameId ?? '').trim();
      const channel = String(payload.channel ?? '').trim();
      // A bare `--token` is a flag to prune-builds, so a value starting with one
      // would silently become a different option.
      if (!gameId || isFlagLike(gameId) || isFlagLike(channel)) {
        res.writeHead(400).end('game and channel must be names, not flags');
        return;
      }

      const argv = ['--game-id', gameId, '--channel', channel || 'stable'];
      argv.push('--keep', String(Number(payload.keep) | 0));
      // The script's own prompt reads a keystroke from a console this stream has no
      // access to, so --dry-run is the default and a real run needs confirm: true.
      argv.push(payload.confirm ? '--yes' : '--dry-run');

      // Pruning removes build directories, so the listing the inventory is built
      // from is now wrong. Dropped even for a dry run: one extra bucket read is
      // cheaper than a panel that lies.
      invalidateCache('/api/inventory');

      runScript('prune-builds.mjs', argv, res);
    },
    'GET /api/meta': async (req, res, url) => {
      const gameId = url.searchParams.get('gameId') ?? '';
      const channel = url.searchParams.get('channel') ?? '';
      if (!gameId || !channel) {
        res.writeHead(400).end('gameId and channel are required');
        return;
      }
      return sendRead(res, url, async () => ({
        // The field contract travels with the read, the way /api/news serves its
        // own: the client cannot import the .mjs module, so it renders from this
        // and cannot drift into offering a field the publisher ignores.
        ...(await readGameMetadata(gameId, channel, { cdnOrigin, fields: FIELDS })),
        fieldSpec: FIELD_SPEC,
      }));
    },
    'POST /api/meta/publish': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      // Assembled from named fields rather than forwarded: parseArgs reads a value
      // that starts with `--` as an option, not as the value of one.
      const gameId = String(payload.gameId ?? '').trim();
      const channel = String(payload.channel ?? '').trim();
      if (!gameId || isFlagLike(gameId) || isFlagLike(channel)) {
        res.writeHead(400).end('game and channel must be names, not flags');
        return;
      }

      const argv = [`--game-id=${gameId}`, `--channel=${channel}`];
      if (payload.dryRun) argv.push('--dry-run');

      for (const field of FIELDS) {
        const value = payload[field.flag];
        // Absent means "leave whatever is published", which is what makes a partial
        // edit safe, so the distinction between absent and empty has to survive to
        // here.
        if (value === undefined || value === null) continue;
        const text = String(value).trim();
        // An emptied text field clears the value; an emptied list field does not,
        // since a comma list cannot express "no genres" and [] would erase the field.
        if (text === '' && field.list) continue;
        argv.push(`--${field.flag}=${text}`);
      }

      for (const [flag, key] of [
        ['icon-file', 'iconFile'],
        ['banner-file', 'bannerFile'],
      ]) {
        const file = payload[key];
        if (typeof file !== 'string' || !file.trim()) continue;
        const localPath = resolveStagedArtwork(res, file);
        if (!localPath) return;
        argv.push(`--${flag}=${localPath}`);
      }

      // A metadata publish rewrites the catalog entry on the CDN, so the metadata
      // read, the catalog read and the artwork listing are all stale on acceptance.
      // Dropped even on a dry run: one extra read is cheaper than a form that shows
      // pre-edit values.
      invalidateCache('/api/meta');
      invalidateCache('/api/art');
      invalidateCache('/api/catalog');

      runScript('publish-metadata.mjs', argv, res);
    },
  };
}
