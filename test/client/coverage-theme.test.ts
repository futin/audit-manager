import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The read-frequency tints are theme tokens: each board theme resolves them from shared/theme.css and styles.css, and a count written on a cell stays
// readable (4.5:1) on every one, the hatched never-read cell and the plain unknown one included.

const root = join(__dirname, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
/** In cascade order: styles.css imports theme.css first. */
const sheets = [read('shared/theme.css'), read('client/src/styles.css')].join('\n').replace(/\/\*[\s\S]*?\*\//g, '');

const THEMES = ['midnight', 'graphite', 'amber', 'nightshift', 'daylight'] as const;

/** Every selector that sets tokens on <html> has the specificity of one class, so source order alone decides. */
function tokens(theme: string): Map<string, string> {
  const applies = [':root', '[data-theme]', `[data-theme="${theme}"]`];
  const found = new Map<string, string>();
  for (const [, selectors, body] of sheets.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some((s) => applies.includes(s.split(';').pop()!.trim()))) continue;
    for (const [, name, value] of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+)/g)) found.set(name, value.trim());
  }
  return found;
}

const channel = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => channel(parseInt(hex.slice(i, i + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const viewer = read('client/src/views/Coverage/LineExplorer.css');
/** The token the unknown count cell is drawn with, by the rule that outranks the strip's `.cv-bu`. */
function token(property: 'color' | 'background'): string {
  const rule = new RegExp(`\\.lx-cc\\.cv-bu \\{[^}]*(?<![-a-z])${property}: var\\((--[a-z0-9-]+)\\)`).exec(viewer);
  return rule?.[1] ?? `no ${property} on .lx-cc.cv-bu`;
}

it('draws the unknown count cell as the mock does', () => {
  expect([token('color'), token('background')]).toEqual(['--ink2', '--strip']);
});

describe.each(THEMES)('%s read-frequency tokens', (theme) => {
  const set = tokens(theme);
  const hex = (name: string) => {
    let value = set.get(name);
    for (let hops = 0; hops < 5 && value?.startsWith('var('); hops++) value = set.get(value.slice(4, -1));
    expect([name, value]).toEqual([name, expect.stringMatching(/^#[0-9a-f]{6}$/i)]);
    return value!;
  };

  it('defines the five tints and a count ink for each, readable on its cell', () => {
    for (const step of ['0', '1', '2', '4', '10']) {
      expect([step, contrast(hex(`--read-${step}-ink`), hex(`--read-${step}`)) >= 4.5]).toEqual([step, true]);
    }
  });

  it('keeps the count readable on both stripes of the hatched cell and on the unknown cell', () => {
    expect(contrast(hex('--read-0-ink'), hex('--strip'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hex(token('color')), hex(token('background')))).toBeGreaterThanOrEqual(4.5);
  });
});

it('takes every viewer colour from a token', () => {
  expect(read('client/src/views/Coverage/LineExplorer.css')).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsl\(/i);
});
