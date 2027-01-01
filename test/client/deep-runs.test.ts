import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Whether a run's reads can be looked up depends on its scope too, which only the server knows: it says so in `inCoverage` (`RunListItem`, `RunDetail`). A view
// that decides it from the tier, or from the evidence the run kept, explains missing numbers with a cause that is not the real one.

const SRC = join(__dirname, '../../client/src');
const DECIDES = /tier\s*[!=]==?\s*(['"`])deep\1|(['"`])deep\2\s*[!=]==?\s*[\w.?!]*tier\b/;

/** A line that reads the run's evidence id and not, beside it, whether the run is in coverage. */
const KEPT = /^(?!.*\binCoverage\b).*\bevidenceId\b/;

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));

describe('the client never decides from the tier or the evidence id that a run has reads', () => {
  it('knows the comparison when it sees one', () => {
    for (const line of ["r.tier === 'deep'", "run.tier !== 'deep'", '"deep" === r.tier', "tier=='deep'"]) expect(line).toMatch(DECIDES);
    for (const line of ["r.tier === 'quick'", "depth === 'deep'", 'r.inCoverage']) expect(line).not.toMatch(DECIDES);
    for (const line of ['{run.evidenceId && <ReadsTile />}', 'if (!detail.run.evidenceId) return', 'const { evidenceId } = run;']) expect(line).toMatch(KEPT);
    for (const line of ['{detail.inCoverage && run.evidenceId && <ReadsTile />}', 'run.evidenceId && detail.inCoverage', 'evidence.state']) expect(line).not.toMatch(KEPT);
  });

  it('finds none in client/src', () => {
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((f) =>
      readFileSync(join(SRC, f), 'utf8').split('\n').flatMap((line, i) => (DECIDES.test(line) || KEPT.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : []))
    );
    expect(hits).toEqual([]);
  });
});
