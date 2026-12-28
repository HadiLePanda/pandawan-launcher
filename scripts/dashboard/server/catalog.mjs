import { withPublishLock } from '../../lib/publish-lock.mjs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CATALOG_KEY, cdnUrl } from '../../lib/r2-keys.mjs';
import { FIELD_SPEC } from '../../lib/metadata-fields.mjs';
import { recoverSignature, signAndUploadDocument } from '../../lib/signed-upload.mjs';
import { verifySignedBytes } from '../../lib/minisign-verify.mjs';
import { publicKeyPath, secretKeyPath } from '../../lib/updater-key.mjs';
import {
  catalogDiff,
  catalogDiffIsEmpty,
  catalogEntryFrom,
  catalogGames,
  removeCatalogEntry,
} from '../../lib/catalog-edit.mjs';
import { mergeCatalog, publishPlan } from '../../lib/catalog-merge.mjs';
import { CDN_FETCH_TIMEOUT_MS, readJson, JSON_REFUSED } from './http.mjs';
export function catalogRoutes({
  cdnOrigin,
  repoRoot,
  bucket,
  endpoint,
  sendRead,
  invalidateCache,
  runScript,
}) {
  const CATALOG_URL = cdnUrl(cdnOrigin, CATALOG_KEY);

  /**
   * The published catalog, or null with the reason it could not be read. Returns a
   * status instead of throwing because the caller must show both copies whether or
   * not either exists: "there is no published catalog" and "the published catalog
   * is broken" are very different things for an operator, and collapsing them is
   * how a hand-fixed document gets overwritten. no-store because it is a mutable
   * index: a cached response would show yesterday's games as the live one.
   *
   * @returns {{catalog: object|null, status: 'ok'|'absent'|'unreadable'|'invalid', detail: string|null}}
   */
  async function readLiveCatalog(repair = false) {
    let response;
    try {
      response = await fetch(CATALOG_URL, {
        cache: 'no-store',
        signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      return { catalog: null, status: 'unreadable', detail: String(err) };
    }

    if (response.status === 404) {
      return { catalog: null, status: 'absent', detail: null };
    }
    if (!response.ok) {
      return { catalog: null, status: 'unreadable', detail: `HTTP ${response.status}` };
    }

    const text = await response.text();
    if (!text.trim()) {
      return { catalog: null, status: 'absent', detail: null };
    }

    let signature;
    try {
      const sig = await fetch(`${CATALOG_URL}.sig`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
      });
      if (!sig.ok) {
        return {
          catalog: null,
          status: 'invalid',
          detail: `it has no signature (HTTP ${sig.status}). Run publish:catalog --resign.`,
        };
      }
      signature = await sig.text();
    } catch (err) {
      return { catalog: null, status: 'unreadable', detail: String(err) };
    }

    // Rewriting an unverified document would sign whatever an R2 writer planted.
    if (
      !verifySignedBytes(
        Buffer.from(text, 'utf-8'),
        signature,
        readFileSync(publicKeyPath(repoRoot), 'utf-8')
      )
    ) {
      try {
        if (repair && recoverSignature({ bucket, endpoint, key: CATALOG_KEY }))
          return readLiveCatalog();
      } catch (error) {
        return { catalog: null, status: 'unreadable', detail: String(error) };
      }
      return { catalog: null, status: 'invalid', detail: 'the signature does not match' };
    }

    let catalog;
    try {
      catalog = JSON.parse(text);
    } catch (err) {
      // Reported rather than repaired: silently treating it as absent would invite a
      // create or delete to overwrite whatever it actually says.
      return { catalog: null, status: 'invalid', detail: `not valid JSON: ${err.message}` };
    }

    if (!Array.isArray(catalog?.games)) {
      return { catalog: null, status: 'invalid', detail: 'it has no games array' };
    }

    return { catalog, status: 'ok', detail: null };
  }

  /**
   * public/catalog.json, or null with the reason. A missing file is normal on a
   * fresh checkout; an unparseable one is named because publish-catalog.mjs refuses
   * to run against it.
   *
   * @returns {{catalog: object|null, status: string, detail: string|null, path: string}}
   */
  async function readLocalCatalog() {
    const file = path.join(repoRoot, 'public', 'catalog.json');
    let text;
    try {
      text = await readFile(file, 'utf-8');
    } catch (err) {
      return {
        catalog: null,
        status: 'absent',
        detail: err.code === 'ENOENT' ? null : String(err),
        path: file,
      };
    }

    try {
      return { catalog: JSON.parse(text), status: 'ok', detail: null, path: file };
    } catch (err) {
      return {
        catalog: null,
        status: 'invalid',
        detail: `not valid JSON: ${err.message}`,
        path: file,
      };
    }
  }

  /**
   * Upload a catalog document the way publish-catalog.mjs does: the same
   * upload(..., NO_CACHE, application/json) call, so the cache-control header - the
   * difference between a publish players see and one they do not - cannot drift.
   */
  async function uploadCatalog(catalog) {
    const staging = path.join(repoRoot, '.publish');
    const mergedPath = path.join(staging, 'catalog-dashboard.json');
    await mkdir(staging, { recursive: true });
    try {
      writeFileSync(mergedPath, `${JSON.stringify(catalog, null, 2)}\n`);
      const signed = signAndUploadDocument(mergedPath, {
        repoRoot,
        keyPath: secretKeyPath(repoRoot),
        bucket,
        key: CATALOG_KEY,
        endpoint,
        throwOnFailure: true,
      });
      if (!signed.ok) throw new Error(signed.detail);
    } finally {
      rm(mergedPath, { force: true }).catch(() => {});
      rm(`${mergedPath}.sig`, { force: true }).catch(() => {});
    }
  }
  /**
   * Upload a catalog document, streaming the outcome over SSE (output/error/done)
   * so the client's stream handling covers it without a special case. The success
   * payload is returned so the caller can add what it knows; null means the
   * response is already written and the caller must stop.
   */
  async function catalogWrite(res, catalog) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    const send = (event, data) => res.write(`event: ${event}\ndata: ${data}\n\n`);

    try {
      send('output', `Uploading launcher/catalog.json (${catalogGames(catalog).length} games)\n`);
      await uploadCatalog(catalog);
      const payload = { ok: true, code: 0 };
      send('done', JSON.stringify(payload));
      res.end();
      return payload;
    } catch (err) {
      // Reported rather than thrown: the response is half-written. `code` is
      // required - the client derives the verdict from it, so a failure frame
      // without one parses as exit 0 and renders as success.
      send('output', `${String(err)}\n`);
      send('done', JSON.stringify({ ok: false, code: 1, error: String(err) }));
      res.end();
      return null;
    }
  }

  const routes = {
    'GET /api/catalog': async (req, res, url) => {
      return sendRead(res, url, async () => {
        const [live, local] = await Promise.all([readLiveCatalog(), readLocalCatalog()]);

        // Both copies travel whole, not just the diff: the table renders the
        // fields themselves, and a diff of field names cannot say what a name is.
        return {
          live: live.catalog,
          local: local.catalog,
          // Which side is real matters more than the diff: against an absent
          // document every game reads as onlyLive/onlyLocal, which looks like the
          // two copies disagreeing when one of them could not be read at all.
          liveStatus: live.status,
          liveDetail: live.detail,
          localStatus: local.status,
          localDetail: local.detail,
          localPath: local.path,
          diff: catalogDiff(live.catalog, local.catalog),
          inSync: catalogDiffIsEmpty(catalogDiff(live.catalog, local.catalog)),
          // What pressing Publish would do, from the merge the publisher runs, so
          // the panel cannot promise something the script would not do.
          plan: publishPlan(live.catalog, local.catalog),
          // The field contract the form renders from, served rather than copied:
          // a hand-typed client list drifts silently from the publisher's.
          fieldSpec: FIELD_SPEC,
          url: CATALOG_URL,
        };
      });
    },
    'POST /api/catalog/create': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      // The entry shape is decided by the tested module; the id is validated there
      // too because it becomes a bucket path segment.
      const built = catalogEntryFrom(payload);
      if (!built.ok) {
        res.writeHead(400).end(built.error);
        return;
      }

      return withPublishLock({ bucket, endpoint }, res, async () => {
        const live = await readLiveCatalog(true);
        if (live.status !== 'ok') {
          // Refused rather than creating a document from scratch: writing a new
          // catalog because the CDN was unreachable would drop every game the local
          // file happens not to mention - the outage publish-catalog.mjs refuses to
          // cause. The messages name the status so the operator knows whether to retry
          // or to go fix the document.
          res
            .writeHead(409)
            .end(
              live.status === 'absent'
                ? 'There is no published catalog to add to yet. Run a catalog publish first.'
                : `The published catalog could not be read (${live.status}${
                    live.detail ? `: ${live.detail}` : ''
                  }). Refusing to write a new one from scratch.`
            );
          return;
        }

        if (catalogGames(live.catalog).some((entry) => entry?.id === built.entry.id)) {
          res
            .writeHead(409)
            .end(`"${built.entry.id}" is already in the published catalog. Edit it instead.`);
          return;
        }

        // The add goes through the publisher's own merge rule rather than an array
        // push, so the dashboard cannot produce a document the publisher would have
        // refused to write.
        const merged = mergeCatalog(live.catalog, { games: [built.entry] });
        if (merged.added.length === 0) {
          res
            .writeHead(409)
            .end(`"${built.entry.id}" could not be added: the merge kept the published entry.`);
          return;
        }
        // Stamped by the merge itself when it moved something, so the dashboard does
        // not have a second opinion about when the document changed.
        const catalog = merged.catalog;

        // Both create and delete have already validated this document - delete via the
        // publisher's validateCatalog, create because the entry passed
        // catalogEntryFrom - so there is nothing left to check here.
        const created = await catalogWrite(res, catalog);
        if (!created) return;
        invalidateCache('/api/catalog');
        // The metadata read resolves launcher/catalog.json too (catalog over
        // manifest), so a create makes every game's metadata stale - not just the
        // panel that shows the catalog itself.
        invalidateCache('/api/meta');
        created.entry = built.entry;
      });
    },
    'POST /api/catalog/delete': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      // Delete hides a game from every launcher with no undo, so it is refused
      // without an explicit confirmation. The message says what will happen rather
      // than only refusing.
      if (payload.confirm !== true) {
        res
          .writeHead(400)
          .end(
            'Removing a game from the published catalog hides it from every launcher and ' +
              'cannot be undone. Send confirm: true to proceed.'
          );
        return;
      }

      return withPublishLock({ bucket, endpoint }, res, async () => {
        const live = await readLiveCatalog(true);
        if (live.status !== 'ok') {
          res
            .writeHead(409)
            .end(
              live.status === 'absent'
                ? 'There is no published catalog to delete from.'
                : `The published catalog could not be read (${live.status}${
                    live.detail ? `: ${live.detail}` : ''
                  }). Nothing was deleted.`
            );
          return;
        }

        // The rules - not published, not the last entry, still valid afterwards - live
        // in the tested module, which reuses validateCatalog, so this cannot produce a
        // document publish-catalog.mjs would refuse to write.
        const removed = removeCatalogEntry(live.catalog, payload.id);
        if (!removed.ok) {
          res.writeHead(400).end(removed.error);
          return;
        }

        const deleted = await catalogWrite(res, removed.catalog);
        if (!deleted) return;
        invalidateCache('/api/catalog');
        // Same as create: the deleted game's metadata read resolves its catalog entry,
        // which now no longer exists.
        invalidateCache('/api/meta');
        deleted.removed = removed.removed;
        deleted.remaining = removed.remaining;
      });
    },
    'POST /api/catalog': async (req, res, url) => {
      // publish-catalog.mjs merges additively and supports --dry-run, forwarded so
      // the UI's "preview only" checkbox is honoured.
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;
      // Dropped on acceptance: a read taken during the publish would otherwise be
      // served for the rest of the TTL. The same script re-uploads public/news.json
      // to launcher/news.json unless SKIP_NEWS, so /api/news is stale too. /api/meta
      // IS touched: the publish merges launcher/catalog.json, which readGameMetadata
      // resolves, so it can add or change a game's catalog entry. Dropped on a dry
      // run as well - one extra read beats a panel that shows pre-publish values.
      invalidateCache('/api/catalog');
      invalidateCache('/api/meta');
      invalidateCache('/api/inventory');
      invalidateCache('/api/news');
      runScript('publish-catalog.mjs', payload.dryRun ? ['--dry-run'] : [], res);
    },
  };
  return { routes, readLiveCatalog, readLocalCatalog };
}
