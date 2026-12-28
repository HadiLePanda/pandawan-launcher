import { withPublishLock } from '../../lib/publish-lock.mjs';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { IMMUTABLE, S3, deleteObject, listKeysWithMeta, upload } from '../../lib/r2.mjs';
import { CHANNELS, FIELDS, IMAGE_FIELDS } from '../../lib/metadata-fields.mjs';
import { readGameMetadata } from '../../lib/game-metadata.mjs';
import { NEWS_ART_PREFIX } from '../../lib/news-fields.mjs';
import {
  artworkObjectName,
  describeArtwork,
  MAX_ARTWORK_BYTES,
  referencesObject,
  safeLocalName,
  selectArtworkObjects,
  sortArtwork,
  validateArtwork,
} from '../../lib/artwork.mjs';
import { readJson, JSON_REFUSED } from './http.mjs';
export function artworkRoutes({
  sendRead,
  bucket,
  endpoint,
  cdnOrigin,
  artStagingDir,
  invalidateCache,
  readLiveCatalog,
  readLocalCatalog,
}) {
  return {
    'GET /api/art': async (req, res, url) => {
      const scope = url.searchParams.get('scope') === 'news' ? 'news' : 'game';
      const values = Object.fromEntries(
        Object.entries(IMAGE_FIELDS).map(([metadataFlag]) => [
          metadataFlag,
          url.searchParams.get(metadataFlag) ?? '',
        ])
      );
      // Screenshots are a list field the listing must mark too: without this a
      // screenshot object reads as unused and invites a delete that breaks a page.
      values['screenshots'] = url.searchParams.get('screenshots') ?? '';

      let prefix;
      if (scope === 'news') {
        prefix = NEWS_ART_PREFIX;
        values['image-url'] = url.searchParams.get('image-url') ?? '';
      } else {
        const gameId = (url.searchParams.get('gameId') ?? '').trim();
        const channel = (url.searchParams.get('channel') ?? '').trim();
        if (!gameId || !channel) {
          res.writeHead(400).end('gameId and channel are required');
          return;
        }
        // The channel becomes a path segment, so only a known one is allowed.
        if (!CHANNELS.includes(channel)) {
          res.writeHead(400).end(`channel must be one of ${CHANNELS.join(', ')}`);
          return;
        }
        prefix = `games/${gameId}/${channel}`;
      }

      return sendRead(res, url, async () => {
        const keys = await listKeysWithMeta(S3.s3Uri(bucket, prefix), {
          endpoint,
          throwOnFailure: true,
        });
        // Keyed by the contract entry's key ("icon-url"), NOT its `flag` field
        // ("icon-file"), which names the CLI option. Keyed wrong, nothing is in use.
        const objects = sortArtwork(
          describeArtwork(selectArtworkObjects(keys, { prefix, cdnOrigin }), values)
        );
        return { scope, prefix, objects };
      });
    },
    'POST /api/art/stage': async (req, res, url) => {
      // base64 adds a third again to the file, so the body cap sits above the file
      // cap rather than at it.
      const payload = await readJson(req, res, { maxBytes: Math.ceil(MAX_ARTWORK_BYTES * 1.4) });
      if (payload === JSON_REFUSED) return;

      const fileName = String(payload.fileName ?? '');
      const check = validateArtwork({ fileName, sizeBytes: Number(payload.sizeBytes) });
      if (check.error) {
        res.writeHead(400).end(check.error);
        return;
      }

      // Only the decoded bytes are checked against the limit: the declared size is
      // operator input, and trusting it would let a small-declared request write an
      // arbitrarily large file.
      let bytes;
      try {
        bytes = Buffer.from(String(payload.data ?? ''), 'base64');
      } catch {
        res.writeHead(400).end('the file could not be decoded');
        return;
      }
      if (!bytes.length) {
        res.writeHead(400).end('the file is empty');
        return;
      }
      if (bytes.length > MAX_ARTWORK_BYTES) {
        res.writeHead(413).end('the file is larger than the upload limit');
        return;
      }

      try {
        await mkdir(artStagingDir, { recursive: true });
        const localPath = path.join(artStagingDir, safeLocalName(check.name));
        await writeFile(localPath, bytes);
        res.writeHead(200, { 'content-type': 'application/json' });
        // The absolute path is what makes the existing --icon-file flow work unchanged.
        res.end(JSON.stringify({ localPath, name: check.name, sizeBytes: bytes.length }));
      } catch (err) {
        res.writeHead(500).end(`could not stage the file: ${String(err)}`);
      }
    },
    'POST /api/art/upload': async (req, res, url) => {
      // Same body cap as /api/art/stage: the base64 payload adds a third again to
      // the file, so the request cap sits above the file cap rather than at it.
      const payload = await readJson(req, res, { maxBytes: Math.ceil(MAX_ARTWORK_BYTES * 1.4) });
      if (payload === JSON_REFUSED) return;

      const gameId = String(payload.gameId ?? '').trim();
      const channel = String(payload.channel ?? '').trim();
      // The key is built from these, so they are treated as path segments here
      // rather than trusted: a gameId carrying a slash or `..` would escape the
      // game's own prefix.
      if (!gameId || !channel) {
        res.writeHead(400).end('gameId and channel are required');
        return;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(gameId) || gameId.includes('..')) {
        res.writeHead(400).end('gameId must be a plain id');
        return;
      }
      if (!CHANNELS.includes(channel)) {
        res.writeHead(400).end(`channel must be one of ${CHANNELS.join(', ')}`);
        return;
      }

      // Decoded FIRST, and the limit checked against the DECODED length: a declared
      // sizeBytes is operator input, and trusting it would let a small-declared
      // request write an arbitrarily large object.
      let bytes;
      try {
        bytes = Buffer.from(String(payload.data ?? ''), 'base64');
      } catch {
        res.writeHead(400).end('the file could not be decoded');
        return;
      }
      if (!bytes.length) {
        res.writeHead(400).end('the file is empty');
        return;
      }
      const check = validateArtwork({
        fileName: String(payload.fileName ?? ''),
        sizeBytes: bytes.length,
      });
      if (check.error) {
        res.writeHead(400).end(check.error);
        return;
      }

      // The name is decided by the CONTENT, never chosen or sent by the client. The
      // base is a constant rather than the source filename on purpose: a
      // filename-derived base would let the same image be uploaded twice under two
      // names, which is exactly what content addressing exists to prevent. The
      // extension still comes from the source file, through artwork.mjs's rules, so
      // the object is served with the right Content-Type.
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
      const objectName = artworkObjectName({
        baseName: 'artwork',
        hash,
        fileName: check.name,
        fallbackName: 'artwork.png',
      });
      const prefix = `games/${gameId}/${channel}`;
      const key = `${prefix}/${objectName}`;
      const objectUrl = `${String(cdnOrigin).replace(/\/+$/, '')}/${key}`;

      const uploadArtwork = async () => {
        // Content addressing makes the same image the same object, so the check is by
        // HASH, not by the exact key: the same bytes already on the bucket - even
        // published as this game's icon - are a no-op rather than a second copy.
        let existing = null;
        try {
          const keys = await listKeysWithMeta(S3.s3Uri(bucket, prefix), {
            endpoint,
            throwOnFailure: true,
          });
          existing = keys.find((entry) => {
            const name = String(entry?.key ?? '').slice(prefix.length + 1);
            return !name.includes('/') && new RegExp(`-${hash}\\.[a-z0-9]+$`, 'i').test(name);
          });
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `could not read the bucket: ${String(err)}` }));
          return;
        }

        const plan = {
          key,
          objectName,
          url: objectUrl,
          sizeBytes: bytes.length,
          duplicate: Boolean(existing),
          existingName: existing ? String(existing.key).slice(prefix.length + 1) : null,
        };

        // A dry run is the default. It answers with the consequence - the name the
        // bytes will land under, derived from their hash, and whether they are
        // already on the bucket - because the name cannot be known before the bytes
        // are hashed, which is why the operator's confirm comes AFTER this call and
        // names both the file and the resulting object.
        if (payload.confirm !== true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, written: false, ...plan }));
          return;
        }

        if (existing) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, written: false, ...plan }));
          return;
        }

        const localPath = path.join(
          artStagingDir,
          `upload-${Date.now()}-${safeLocalName(check.name)}`
        );
        try {
          await mkdir(artStagingDir, { recursive: true });
          await writeFile(localPath, bytes);
          // The same r2.mjs layer the delete path uses. Immutable, because the key
          // carries a content hash: a changed image lands on a different URL.
          upload(localPath, S3.s3Uri(bucket, key), {
            endpoint,
            cacheControl: IMMUTABLE,
            throwOnFailure: true,
          });
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `could not upload ${objectName}: ${String(err)}` }));
          return;
        } finally {
          // The staged copy is only the bridge to `aws s3 cp`; its failure is not the
          // operator's problem once the object is written.
          rm(localPath, { force: true }).catch(() => {});
        }

        // The listing changed, so the cached read that feeds both the Artwork tab and
        // the picker is dropped on ACCEPTANCE, matching the delete and
        // metadata-publish handlers.
        invalidateCache('/api/art');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, written: true, ...plan }));
      };
      return payload.confirm === true
        ? withPublishLock({ bucket, endpoint }, res, uploadArtwork)
        : uploadArtwork();
    },
    'POST /api/art/delete': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      const key = String(payload.key ?? '').trim();
      // Removing an object from the bucket cannot be undone, so it is refused
      // without an explicit confirmation - the client sends confirm: true only
      // after a window.confirm that names the object.
      if (payload.confirm !== true) {
        res
          .writeHead(400)
          .end('Deleting an artwork object cannot be undone. Send confirm: true to proceed.');
        return;
      }

      // Only a plausible artwork key reaches aws: a single object directly under a
      // game's channel (or the news prefix), with an image extension and no path
      // escape. Anything else is a bug, not a delete.
      const isNews = key.startsWith(`${NEWS_ART_PREFIX}/`);
      const segments = key.split('/');
      const plausible =
        (key.startsWith('games/') || isNews) &&
        !key.includes('..') &&
        segments.length === (isNews ? 3 : 4) &&
        /\.(png|jpe?g|webp|gif)$/i.test(key);
      if (!plausible) {
        res.writeHead(400).end('That is not an artwork key.');
        return;
      }

      return withPublishLock({ bucket, endpoint }, res, async () => {
        const object = { key, url: `${String(cdnOrigin).replace(/\/+$/, '')}/${key}` };

        // CRITICAL: artwork is content-addressed and its URLs are referenced by
        // catalog.json and manifest.json, so deleting an object something still
        // points at breaks a live store page. Every published value is checked
        // FIRST; a referenced object is refused with the fields that name it.
        const referencedBy = [];
        const values = [];
        const [live, local] = await Promise.all([readLiveCatalog(), readLocalCatalog()]);
        for (const doc of [live.catalog, local.catalog]) {
          for (const game of doc?.games ?? []) {
            for (const [field, value] of Object.entries(game ?? {})) {
              for (const one of Array.isArray(value) ? value : [value]) {
                if (typeof one === 'string' && one.trim())
                  values.push([`${game?.id ?? 'a game'}.${field}`, one]);
              }
            }
          }
        }
        // games/<id>/<channel>/<name>: the channel's manifest can name the object
        // even when no catalog entry does.
        const [, gameId, channel] = segments;
        try {
          const meta = await readGameMetadata(gameId ?? '', channel ?? '', {
            cdnOrigin,
            fields: FIELDS,
          });
          for (const [flag, field] of Object.entries(meta.fields ?? {})) {
            const value = field?.value;
            for (const one of Array.isArray(value) ? value : String(value ?? '').split(',')) {
              if (String(one).trim()) values.push([flag, String(one)]);
            }
          }
        } catch {
          // A manifest that cannot be read does not excuse skipping the catalog
          // check that already ran.
        }
        for (const [field, value] of values) {
          if (referencesObject(value, object)) referencedBy.push(field);
        }

        if (referencedBy.length) {
          res
            .writeHead(409)
            .end(
              `${key} is still referenced by ${[...new Set(referencedBy)].join(', ')}; ` +
                'deleting it would break a live page, so it was not deleted.'
            );
          return;
        }

        try {
          // throwOnFailure: a plain run() calls process.exit(1) on a non-zero aws
          // exit, which would kill the dashboard instead of reporting the refusal.
          deleteObject(S3.s3Uri(bucket, key), { endpoint, throwOnFailure: true });
        } catch (err) {
          res.writeHead(500).end(`could not delete ${key}: ${String(err)}`);
          return;
        }

        // The listing changed, as did the metadata read that marks which object each
        // field points at, the inventory the rail is built from, and the catalog
        // whose entries name these URLs.
        invalidateCache('/api/art');
        invalidateCache('/api/meta');
        invalidateCache('/api/inventory');
        invalidateCache('/api/catalog');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, deleted: key }));
      });
    },
  };
}
