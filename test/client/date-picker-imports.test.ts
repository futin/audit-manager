import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(__dirname, '../../client/src/components/DatePicker');

describe('DatePicker imports', () => {
  it('only imports react and its own files', () => {
    const files = readdirSync(dir).filter((f) => /\.(tsx?|css)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const bad: string[] = [];
    for (const f of files) {
      const src = readFileSync(join(dir, f), 'utf8');
      const specs = [...src.matchAll(/(?:from|import|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const s of specs) if (!(s === 'react' || s.startsWith('react/') || s.startsWith('./'))) bad.push(`${f}: ${s}`);
    }
    expect(bad).toEqual([]);
  });
});
