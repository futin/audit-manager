import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';

// A transaction that rejects may still be stored: the answer to COMMIT can be lost (`Sql.tx` in server/src/db/sql.ts). A caller that takes the rejection for
// "nothing changed" goes on serving what it held before, so every file that opens a transaction says here why a lost answer is safe there.

const SRC = join(__dirname, '../../server/src');

/** How many times a file calls `.tx(…)`, with type arguments or without. */
function txCalls(file: string, text: string): number {
  let calls = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'tx') calls += 1;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return calls;
}

/** Counted, so that one more transaction in a listed file is looked at too. */
const CALLERS: { file: string; calls: number; why: string }[] = [
  { file: 'coverage/gate.ts', calls: 2, why: 'read only: it wraps the coverage reads, so there is nothing to store' },
  {
    file: 'coverage/ingest.ts',
    calls: 4,
    why: 'the package stays in pending/, and the next scan, finding its facts stored, evicts the summary too; the fourth, in `scan`, wraps the other three'
  },
  { file: 'coverage/reader.ts', calls: 1, why: 'read only: the transaction is one snapshot' },
  { file: 'coverage/retention.ts', calls: 1, why: '`retain` reports a removal that threw as well, and the ingester evicts the summary on both' },
  { file: 'db/subsystem.ts', calls: 1, why: 'the status becomes `unavailable`, and the next pass reads the stored version and shape again' },
  { file: 'settings/board-db.ts', calls: 1, why: 'the settings service reads the row again after a failed COMMIT, or has the next pass load it' }
];

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => f.split(sep).join('/'));

describe('every transaction is safe when the answer to its COMMIT is lost', () => {
  it('finds each spelling of the call in a planted file, and neither a comment nor a passed-on method', () => {
    const planted = `
      await sql.tx(async (t) => t.query('SELECT 1'));
      return this.sql.tx<Map<string, number>>((t) => read(t));
      // sql.tx(fn) is only named here
      const passedOn = { tx: t.tx };`;
    expect(txCalls('planted.ts', planted)).toBe(2);
  });

  it('is made only in the listed files, each with its exact count', () => {
    expect(files.length).toBeGreaterThan(30);
    const found = files.map((file) => ({ file, calls: txCalls(file, readFileSync(join(SRC, file), 'utf8')) })).filter(({ calls }) => calls > 0);
    const byFile = (a: { file: string }, b: { file: string }) => (a.file < b.file ? -1 : 1);
    expect(found.sort(byFile)).toEqual(CALLERS.map(({ file, calls }) => ({ file, calls })).sort(byFile));
  });
});
