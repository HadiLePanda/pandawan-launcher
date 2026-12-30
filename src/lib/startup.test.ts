import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const html = readFileSync('index.html', 'utf8');
const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));

it('paints the same opaque canvas before the webview and splash load', () => {
  const main = config.app.windows[0];
  expect(main.transparent).toBe(false);
  expect(main.backgroundColor).toBe('#0e1013');
  expect(html).toContain('background: ' + main.backgroundColor);
  expect(html).not.toMatch(/<link[^>]+rel="stylesheet"[^>]+https?:/);
});
