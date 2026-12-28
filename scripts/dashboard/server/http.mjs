export const JSON_REFUSED = Symbol('readJson refused');

/**
 * Parse a JSON request body, answering the request itself on malformed input and
 * on an oversized one. Chunks past `maxBytes` are drained but not stored, so the
 * browser sees the 413 rather than a connection reset.
 *
 * Returns JSON_REFUSED when the request has already been answered; the caller
 * must compare against the symbol, not against a falsy value.
 */
export async function readJson(req, res, { maxBytes = 1024 * 1024 } = {}) {
  const raw = await new Promise((resolve) => {
    let body = '';
    let size = 0;
    let refused = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        refused = true;
        return;
      }
      body += chunk;
    });
    req.on('end', () => resolve(refused ? JSON_REFUSED : body));
  });

  if (raw === JSON_REFUSED) {
    res.writeHead(413).end(`body too large; the limit is ${maxBytes} bytes`);
    return JSON_REFUSED;
  }

  let value;
  try {
    value = JSON.parse(raw || '{}');
  } catch {
    res.writeHead(400).end('bad json');
    return JSON_REFUSED;
  }

  // Every caller reads named fields off the payload, so a scalar or null body is
  // answered as the malformed request it is. Handing it back "successfully" threw
  // on the first property access, and this handler has no outer catch: the whole
  // server went down with the response unanswered.
  if (typeof value !== 'object' || value === null) {
    res.writeHead(400).end('a JSON object is required');
    return JSON_REFUSED;
  }

  return value;
}

export const CDN_FETCH_TIMEOUT_MS = 15_000;
