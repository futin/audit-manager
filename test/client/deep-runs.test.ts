import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Whether a run's reads can be looked up depends on its scope too, which only the server knows: it says so in `RunListItem.inCoverage`. A view that decides
// it from the tier explains missing numbers with a cause that is not the real one.

const SRC = join(__dirname, '../../client/src');
const DECIDES = /tier\s*[!=]==?\s*(['"`])deep\1|(['"`])deep\2\s*[!=]==?\s*[\w.?!]*tier\b/;

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));

describe('the client never decides from the tier that a run has reads', () => {
  it('knows the comparison when it sees one', () => {
    for (const line of ["r.tier === 'deep'", "run.tier !== 'deep'", '"deep" === r.tier', "tier=='deep'"]) expect(line).toMatch(DECIDES);
    for (const line of ["r.tier === 'quick'", "depth === 'deep'", 'r.inCoverage']) expect(line).not.toMatch(DECIDES);
  });

  it('finds none in client/src', () => {
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((f) =>
      readFileSync(join(SRC, f), 'utf8').split('\n').flatMap((line, i) => (DECIDES.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : []))
    );
    expect(hits).toEqual([]);
  });
});
