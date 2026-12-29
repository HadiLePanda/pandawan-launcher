import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect, vi } from 'vitest';
import '@/lib/i18n';
import { Settings } from './Settings';
it('labels general preferences and disables saving an untouched draft', () => {
  const html = renderToStaticMarkup(<Settings onClose={vi.fn()} />);
  expect(html.match(/<select aria-label=/g)).toHaveLength(2);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Save/i);
});

it('links switch help to an overlay without expanding the row', () => {
  const html = renderToStaticMarkup(<Settings onClose={vi.fn()} />);
  expect(html).not.toContain('<details');
  expect(html).toContain('role="tooltip"');
  expect(html).toContain('aria-describedby=');
});
