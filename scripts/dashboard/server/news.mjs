import { isFlagLike } from '../../lib/args.mjs';
import {
  NEWS_CATEGORY_SUGGESTIONS,
  NEWS_FIELDS,
  newsItemToFields,
  uniqueNewsId,
} from '../../lib/news-fields.mjs';
import { CDN_FETCH_TIMEOUT_MS, readJson, JSON_REFUSED } from './http.mjs';
export function newsRoutes({
  sendRead,
  cdnOrigin,
  resolveStagedArtwork,
  invalidateCache,
  runScript,
}) {
  async function readNewsFeed(cdnOrigin) {
    const res = await fetch(`${cdnOrigin}/launcher/news.json`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(CDN_FETCH_TIMEOUT_MS),
    });
    if (res.status === 404) return { items: [] };
    const text = await res.text();
    if (!text.trim()) return { items: [] };

    let feed;
    try {
      feed = JSON.parse(text);
    } catch {
      throw new Error(
        'The published news.json is not valid JSON. Fix or remove it on the bucket before editing.'
      );
    }
    if (!Array.isArray(feed.items)) {
      throw new Error('The published news.json has no items array.');
    }
    return feed;
  }

  // A blank title still has to be identifiable; a list of empty rows is when the
  // operator most needs to tell items apart.
  function newsItemLabelFor(item) {
    return String(item?.title ?? '').trim() || String(item?.id ?? '').trim() || '(untitled)';
  }

  return {
    'GET /api/news': async (req, res, url) => {
      return sendRead(res, url, async () => {
        const feed = await readNewsFeed(cdnOrigin);
        // Normalised into the contract's field names here, not in the browser, so
        // the form renders one shape whatever the document holds.
        const items = (feed.items ?? []).map((item) => ({
          id: item.id,
          label: newsItemLabelFor(item),
          fields: newsItemToFields(item),
          imageUrl: item.imageUrl ?? '',
        }));
        const categories = [
          ...new Set([
            ...NEWS_CATEGORY_SUGGESTIONS,
            ...items.map((item) => item.fields.category).filter(Boolean),
          ]),
        ];
        return {
          ...feed,
          items,
          categories,
          // The browser cannot import the contract (no bundler), so the field list
          // travels with the response rather than being hand-typed into the client.
          fields: NEWS_FIELDS,
        };
      });
    },
    'POST /api/news/publish': async (req, res, url) => {
      const payload = await readJson(req, res);
      if (payload === JSON_REFUSED) return;

      // Validated rather than forwarded: the publisher treats a bare --flag as
      // destructive, so an unrecognised value from the form must never become one.
      const ops = [];
      const op = String(payload.op ?? '').trim();
      if (op === 'update') {
        const id = String(payload.id ?? '').trim();
        if (!id) {
          res.writeHead(400).end('an update needs the id of the item to change');
          return;
        }
        const values = {};
        for (const field of NEWS_FIELDS) {
          if (payload[field.flag] !== undefined) values[field.flag] = payload[field.flag];
        }
        ops.push({ op: 'update', id, values });
      } else if (op === 'create') {
        // A chosen id from the browser could collide with a published item and merge
        // two announcements, so an absent one is derived here from the live feed.
        let id = String(payload.id ?? '').trim();
        const values = {};
        for (const field of NEWS_FIELDS) {
          if (payload[field.flag] !== undefined) values[field.flag] = payload[field.flag];
        }
        if (!id) {
          let feed;
          try {
            feed = await readNewsFeed(cdnOrigin);
          } catch (err) {
            res.writeHead(409, { 'content-type': 'text/plain' });
            res.end(String(err));
            return;
          }
          id = uniqueNewsId(
            values.title ?? 'new-item',
            (feed.items ?? []).map((i) => i.id)
          );
        }
        ops.push({ op: 'create', id, values });
      } else if (op === 'delete') {
        const id = String(payload.id ?? '').trim();
        if (!id) {
          res.writeHead(400).end('a delete needs the id of the item to remove');
          return;
        }
        ops.push({ op: 'delete', id });
      } else if (op === 'move') {
        const id = String(payload.id ?? '').trim();
        if (!id || (payload.delta !== -1 && payload.delta !== 1)) {
          res.writeHead(400).end('a move needs an id and a delta of 1 or -1');
          return;
        }
        ops.push({ op: 'move', id, delta: payload.delta });
      } else {
        res.writeHead(400).end(`unknown operation "${op}"`);
        return;
      }

      if (ops.some((one) => isFlagLike(one.id))) {
        res.writeHead(400).end('the item id must be a name, not a flag');
        return;
      }

      const argv = [];
      if (payload.dryRun) argv.push('--dry-run');
      for (const one of ops) {
        // Every flag is written with its `--` prefix here. `one.op` is a bare verb
        // ("update"), and a token without the prefix is not an argument at all:
        // parseArgs skips it silently, so the publisher reports "say what to do"
        // instead of the edit that was requested.
        if (one.op === 'move') argv.push(`--move=${one.id}`, one.delta === -1 ? '--up' : '--down');
        else if (one.op === 'delete') argv.push(`--delete=${one.id}`);
        // Create carries its id as a separate --id flag rather than as the value of
        // --create: written bare, --create has no positional value to fall back on,
        // and parseArgs would read the following flag as a boolean and lose the id.
        else if (one.op === 'create') argv.push('--create', `--id=${one.id}`);
        else argv.push(`--${one.op}=${one.id}`);
      }
      // Field flags go only with an update or create; --delete and --move take none.
      const values = ops[0].values;
      if (values) {
        for (const field of NEWS_FIELDS) {
          if (values[field.flag] === undefined) continue;
          argv.push(`--${field.flag}=${String(values[field.flag])}`);
        }
        if (typeof payload.imageFile === 'string' && payload.imageFile.trim()) {
          const localPath = resolveStagedArtwork(res, payload.imageFile);
          if (!localPath) return;
          argv.push(`--image-file=${localPath}`);
        }
      }

      // A news publish rewrites the feed the panel reads, and a news image lands in
      // the artwork listing the picker uses. Dropped even on a dry run.
      invalidateCache('/api/news');
      invalidateCache('/api/art');

      runScript('publish-news.mjs', argv, res);
    },
  };
}
