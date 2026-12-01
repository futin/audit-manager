import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ui-kit's chip and What's new drawer fall back to light literals unless the app maps every `--uk-*` token it reads onto this app's palette, and the
// drawer overhangs the screen at Text size ≠ 100 % unless `--uk-zoom` follows `.shell`'s zoom (final review, 2026-12-01).

const root = join(__dirname, '../..');
const styles = readFileSync(join(root, 'client/src/styles.css'), 'utf8');
const kitDist = join(root, 'node_modules/ui-kit/dist');

function kitTokens(): string[] {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(css|js|cjs|mjs)$/.test(e.name)) for (const m of readFileSync(p, 'utf8').matchAll(/var\((--uk-[a-z0-9-]+)/g)) found.add(m[1]);
    }
  };
  walk(kitDist);
  return [...found].sort();
}

describe('ui-kit theming', () => {
  it('maps every --uk-* token ui-kit reads', () => {
    const tokens = kitTokens();
    expect(tokens.length).toBeGreaterThan(10);
    expect(tokens.filter((t) => !new RegExp(`${t}\\s*:`).test(styles))).toEqual([]);
  });

  it('divides the drawer by the shell zoom', () => {
    expect(styles).toMatch(/--uk-zoom:\s*var\(--font-scale, 1\)/);
  });
});
