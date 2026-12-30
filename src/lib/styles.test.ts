import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import postcss from 'postcss';

/**
 * The launcher stylesheet is hand-written and compiled by Tailwind, so nothing
 * checked it. Two mistakes it has actually shipped, both silent:
 *
 * - An unclosed brace does NOT break the parse. It makes every following rule a
 *   descendant of the unclosed selector, so the rules stop matching and the page
 *   renders unstyled while looking like a content problem.
 * - A rule whose class the markup no longer uses does nothing at all, forever.
 *   This file had 74 of those, including a whole downloads popup.
 *
 * A mention in a doc or a comment does not count as usage - that is exactly how
 * the dead rules stayed alive. Only markup counts.
 *
 * Keep these assertions blunt. Softening one into a warning stops it catching the
 * bug it exists for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..');
const stylesDir = path.join(srcDir, 'styles');

/** index.css plus every chunk under src/styles/. */
function stylesheetFiles(): string[] {
  const chunkDir = path.join(stylesDir);
  const chunks = statSync(chunkDir).isDirectory()
    ? readdirSync(chunkDir)
        .filter((f) => f.endsWith('.css'))
        .map((f) => path.join(chunkDir, f))
    : [];
  return [path.join(srcDir, 'index.css'), ...chunks];
}

function parseStylesheet(): postcss.Root {
  const parts = stylesheetFiles().map((f) => readFileSync(f, 'utf8'));
  try {
    return postcss.parse(parts.join('\n'), { from: path.join(srcDir, 'index.css') });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The stylesheet does not parse, so every rule in it is inert or half-applied.\n` +
        `  ${reason}\n` +
        '  Usually an unbalanced brace. Count { and } - they must match.',
      { cause: error }
    );
  }
}

/** Every file that can actually apply a class: markup, never docs or config. */
function markupFiles(): string[] {
  const files = [path.join(srcDir, '..', 'index.html')];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(tsx?|jsx?|html)$/.test(entry)) files.push(full);
    }
  };
  walk(srcDir);
  const publicDir = path.join(srcDir, '..', 'public');
  if (statSync(publicDir).isDirectory()) {
    for (const entry of readdirSync(publicDir)) {
      if (/\.html?$/.test(entry)) files.push(path.join(publicDir, entry));
    }
  }
  return files;
}

describe('launcher stylesheet', () => {
  it('parses', () => {
    let rules = 0;
    parseStylesheet().walkRules(() => {
      rules++;
    });
    expect(rules).toBeGreaterThan(0);
  });

  it('never nests one rule inside another', () => {
    const offenders: string[] = [];
    parseStylesheet().walkRules((rule) => {
      // Rules inside @layer/@media are fine, and so are @keyframes steps. A rule
      // whose ancestor is another *rule* is either deliberate nesting (which says
      // so with `&`) or a swallowed rule.
      let parent: postcss.Node | undefined = rule.parent;
      while (parent) {
        if (parent.type === 'rule') {
          const enclosing = (parent as postcss.Rule).selector;
          if (!rule.selector.includes('&')) {
            offenders.push(
              `line ${rule.source?.start?.line}: "${rule.selector}" is inside "${enclosing}"`
            );
          }
          break;
        }
        parent = parent.parent;
      }
    });

    expect(
      offenders,
      `These rules are nested inside another rule, so they only apply to elements ` +
        `matching their parent too - in practice, never:\n  ${offenders.join('\n  ')}\n\n` +
        `Usually an unclosed brace above them. Fixing the brace is the whole fix.`
    ).toEqual([]);
  });

  it('has no empty selector in a selector list', () => {
    // A stray comma leaves an empty entry that every browser skips: it is what a deleted
    // selector leaves behind, and nothing tells you it is there.
    const offenders: string[] = [];
    parseStylesheet().walkRules((rule) => {
      if (rule.selectors.some((selector) => selector.trim() === '')) {
        offenders.push(`line ${rule.source?.start?.line}: "${rule.selector}"`);
      }
    });

    expect(
      offenders,
      `These rules have an empty selector in their list, which is a stray comma:\n  ` +
        `${offenders.join('\n  ')}`
    ).toEqual([]);
  });

  it('has no class that no markup uses', () => {
    const haystack = markupFiles()
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');

    const classes = new Set<string>();
    parseStylesheet().walkRules((rule) => {
      // Skip :not(...) - a class that never matches inside :not() makes a selector
      // match MORE, so it is not evidence of a dead rule.
      const selector = rule.selector.replace(/:not\([^)]*\)/g, '');
      for (const match of selector.matchAll(/\.(-?[_A-Za-z][\w-]*)/g)) classes.add(match[1]!);
    });

    const orphans = [...classes].filter((name) => !haystack.includes(name));

    expect(
      orphans,
      `These classes are styled but appear in no markup file, so the rules do ` +
        `nothing:\n  ${orphans.join('\n  ')}\n\n` +
        `A mention in a doc or a comment is not usage. Either the markup was ` +
        `renamed, or the rule is left over from removed code - delete it.`
    ).toEqual([]);
  });

  it('imports every chunk under src/styles/', () => {
    // An unimported chunk is dead CSS that the class check above cannot see,
    // because it parses the files directly rather than through index.css.
    const index = readFileSync(path.join(srcDir, 'index.css'), 'utf8');
    const imported = new Set(
      [...index.matchAll(/@import\s+'\.\/styles\/([^']+)'/g)].map((m) => m[1])
    );
    const present = readdirSync(stylesDir).filter((f) => f.endsWith('.css'));
    const orphans = present.filter((f) => !imported.has(f));

    expect(
      orphans,
      `These files exist under src/styles/ but index.css never imports them, so ` +
        `none of their rules are ever applied:\n  ${orphans.join('\n  ')}`
    ).toEqual([]);
  });
});

it('underlines the active section and keeps the production game strip spacing', () => {
  const css = postcss.parse(
    ['base.css', 'chrome.css', 'design-system.css']
      .map((f) => readFileSync(path.join(stylesDir, f), 'utf8'))
      .join('\n')
  );
  const values = new Map<string, string>();
  css.walkRules((rule) => {
    rule.walkDecls((d) => {
      values.set(rule.selector + '/' + d.prop, d.value);
    });
  });
  expect(values.get(".nav-tab[aria-selected='true']::after/background")).toBe(
    'var(--header-accent)'
  );
  expect(values.get(':root/--title-bar-height')).toBe('32px');
  expect(values.get(':root/--main-nav-height')).toBe('64px');
  expect(values.get('.main-nav/padding')).toBe('0 12px');
  expect(values.get('.main-nav/background')).toBe(
    'linear-gradient(var(--header-top), var(--header-bottom))'
  );
  expect(values.get('.games-bar/background')).toBe('var(--surface-default)');
  expect(values.get(':root/--header-accent')).toBe('#79baff');
  expect(values.get('.light/--header-accent')).toBe('#12654e');
  expect(values.get('.light/--header-top')).toBe('#e2e6e9');
  expect(values.get('.light/--header-bottom')).toBe('#c4cbd0');
  expect(values.get('.light .games-bar/background')).toBe('var(--game-bar)');
  expect(values.get('.light body/background-image')).toBeUndefined();
  expect(values.get('.light/--header-top')).not.toBe(values.get('.light/--header-bottom'));
  expect(values.get('.light/--surface-default')).not.toBe(values.get('.light/--canvas-default'));
  expect(values.get('.library-grid-icon/color')).toBe('#abb3be');
  expect(values.get('.library-grid-icon/fill')).toBe('currentColor');
  expect(values.get('.light .library-grid-icon/color')).toBe('var(--ink-muted)');
  for (const selector of ['.games-bar-icon', '.games-bar-add'])
    expect(values.get(selector + '/border-radius')).toBe('var(--radius-md) var(--radius-md) 0 0');
  expect(values.get('.games-bar/border-bottom')).toBe('4px solid var(--selected-tab)');
  expect(values.get('.games-bar/padding')).toBe('6px 12px 0');
  for (const selector of ['.games-bar-library', '.nav-library-column'])
    expect(values.get(selector + '/width')).toBe('var(--library-width)');
});

it('aligns the folder label with the path and keeps Browse beside it', () => {
  const css = readFileSync(path.join(stylesDir, 'modals.css'), 'utf8');
  expect(css).toContain('grid-template-columns: minmax(0, 1fr) auto');
  expect(css).toMatch(/:has\(\.install-path-row\) \.setting-header \{[^}]*align-self: flex-start/);
  const settings = readFileSync(path.join(stylesDir, '../components/Settings.tsx'), 'utf8');
  expect(settings).toMatch(
    /className="install-path-box"[^]*?<\/div>\s*<button onClick=\{handleBrowse\}/
  );
});

it('keeps white Play text readable on both green backgrounds', () => {
  const css = postcss.parse(readFileSync(path.join(stylesDir, 'game-detail.css'), 'utf8'));
  const backgrounds: string[] = [];
  css.walkRules(/^\.game-detail-play-btn\.action-green/, (rule) => {
    rule.walkDecls('background', (d) => {
      backgrounds.push(d.value);
    });
    if (rule.selector.endsWith('.action-green')) expect(rule.toString()).toContain('color: #fff;');
  });
  expect(backgrounds).toEqual(['#008738', '#007631']);
});

it('uses the Orbit artwork behind missing and failed news images', () => {
  const css = readFileSync(path.join(stylesDir, 'game-detail.css'), 'utf8');
  expect(css).toMatch(/\.news-thumb:not\(:has\(img:not\(\[hidden\]\)\)\) \{[^}]*orbit\.svg/);
  for (const selector of ['.news-thumb img', '.news-article-banner img']) {
    const stylesheet =
      selector === '.news-thumb img'
        ? css
        : readFileSync(path.join(stylesDir, 'game-views.css'), 'utf8');
    const rule = stylesheet.split(selector + ' {')[1]?.split('}')[0];
    expect(rule).toContain('object-fit: contain');
    expect(rule).not.toMatch(/mix-blend-mode|opacity|background/);
  }
  expect(css).toMatch(/\.game-detail-news-card \.news-thumb \{[^}]*aspect-ratio: 1\.9;/);
  expect(css).toMatch(/\.news-thumb img\[hidden\] \{[^}]*display: none/);
});

it('uses theme colours for the latest news text on light backgrounds', () => {
  const colors = new Map<string, string>();
  parseStylesheet().walkRules((rule) => {
    rule.walkDecls('color', (decl) => {
      for (const selector of rule.selectors) colors.set(selector, decl.value);
    });
  });
  for (const selector of ['.game-detail-news-card time', '.game-detail-news-card-excerpt'])
    expect(colors.get('.light ' + selector)).toBe(
      'color-mix(in srgb, var(--ink-muted) 70%, var(--ink-default))'
    );
  expect(colors.get('.game-detail-news-card-excerpt')).toBe('#bdc3ce');
});

it('shows a neutral keyboard focus ring without a persistent blue select border', () => {
  const css = parseStylesheet();
  const outlines: string[] = [];
  css.walkRules((rule) => {
    if (rule.selectors.includes('select:focus')) throw new Error('Use :focus-visible for controls');
    if (rule.selector.includes(':focus-visible'))
      rule.walkDecls('outline', (d) => {
        outlines.push(d.value);
      });
  });
  expect(outlines).toContain('2px solid var(--ink-muted)');
  expect(outlines).not.toContain('2px solid var(--accent)');
});

it('keeps the transfer progress image when the button colour changes', () => {
  const css = parseStylesheet();
  const backgrounds: string[] = [];
  css.walkRules(/^\.game-detail-play-btn\.action-blue/, (rule) => {
    rule.walkDecls(/^background/, (d) => {
      backgrounds.push(d.prop);
    });
  });
  expect(backgrounds).toEqual(['background-color', 'background-color']);
});

it('keeps download artwork compact and lets the graph use remaining width', () => {
  const css = parseStylesheet();
  const values = new Map<string, string>();
  css.walkRules((rule) => {
    rule.walkDecls((d) => {
      values.set(rule.selector + '/' + d.prop, d.value);
    });
  });
  expect(values.get('.light .download-row-status/color')).toBe('var(--action-hover)');
  expect(values.get('.download-row-art/width')).toBe('168px');
  expect(values.get('.download-row-graph/flex')).toBe('1 1 160px');
});

it('limits titles and reserves two summary lines in both news card layouts', () => {
  const css = readFileSync(path.join(stylesDir, 'game-detail.css'), 'utf8');
  expect(css).toMatch(
    /\.news-title,\s*\.game-detail-news-card-title \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/
  );
  expect(css).toMatch(
    /\.news-excerpt,\s*\.game-detail-news-card-excerpt \{[^}]*height: 2lh;[^}]*-webkit-line-clamp: 2;/
  );
});

it('keeps the article header unboxed and limits only the reading column', () => {
  const css = readFileSync(path.join(stylesDir, 'game-views.css'), 'utf8');
  const intro = css.split('.news-article-intro {')[1]?.split('}')[0];
  expect(intro).toContain('margin: var(--space-9) 0 28px');
  expect(intro).not.toMatch(/background|border|max-width/);
  expect(css).toMatch(/\.news-article-content \{[^}]*max-width: 53rem/);
});

it('keeps light theme text readable across canvas, cards, navigation and hover states', () => {
  const colors = new Map<string, number>();
  const styles = postcss.parse(readFileSync(path.join(stylesDir, 'base.css'), 'utf8'));
  styles.walkRules('.light', (rule) => {
    rule.walkDecls(({ prop, value }) => {
      if (!/^#[0-9a-f]{6}$/i.test(value)) return;
      const [r, g, b] = [1, 3, 5].map((offset) => {
        const c = parseInt(value.slice(offset, offset + 2), 16) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      colors.set(prop, 0.2126 * r! + 0.7152 * g! + 0.0722 * b!);
    });
  });
  const canvas = colors.get('--canvas-default')!;
  const card = colors.get('--surface-default')!;
  expect(canvas).toBeGreaterThan(colors.get('--canvas-light')!);
  expect(canvas).toBe(1);
  expect(canvas - card).toBeGreaterThan(0.1);
  expect(card).toBeGreaterThan(0.8);
  expect(card).toBeGreaterThan(colors.get('--surface-hover')!);
  expect(colors.get('--header-bottom')!).toBeGreaterThan(colors.get('--game-bar')!);
  for (const bg of [
    'canvas-default',
    'canvas-light',
    'canvas-elevated',
    'surface-default',
    'surface-light',
    'surface-hover',
    'surface-elevated',
    'header-top',
    'header-bottom',
    'game-bar',
  ]) {
    for (const fg of [
      'ink-default',
      'ink-muted',
      'ink-dim',
      'ink-subtle',
      'blue',
      'action',
      'status-ok',
      'status-warn',
      'status-bad',
    ]) {
      const contrast = (colors.get('--' + bg)! + 0.05) / (colors.get('--' + fg)! + 0.05);
      expect(contrast, fg + ' on ' + bg).toBeGreaterThanOrEqual(4.5);
    }
  }
});
