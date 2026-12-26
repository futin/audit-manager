import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';

// A failed load goes through one place: `useRowLoad` or a loader that carries the same rule asks again, and `LoadError` draws the message with its Retry.
// A view that draws an error's message itself, imports `ApiDown`, or sends its own request is a view that can lose its content or its Retry again.

const SRC = join(__dirname, '../../client/src');
const LOADERS = new Set(['getJson', 'getState', 'getLive', 'getCoverage', 'getSource', 'getAgentsHealth']);

type Kind = 'ApiDown import' | 'message read' | 'own request';
type Hit = { file: string; kind: Kind; line: number };

/** Every hit in one file; `file` is its path under `client/src`, with forward slashes. */
function scan(file: string, text: string): Hit[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Hit[] = [];
  const hit = (kind: Kind, node: ts.Node) => hits.push({ file, kind, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
  const visit = (node: ts.Node, inRowLoad: boolean) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /(^|\/)ApiDown$/.test(node.moduleSpecifier.text) && file !== 'components/LoadError.tsx')
      hit('ApiDown import', node);
    if (file.startsWith('views/')) {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'message') hit('message read', node);
      if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'message') hit('message read', node);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const called = node.expression.text;
      if (LOADERS.has(called) && !inRowLoad) hit('own request', node);
      if (called === 'useRowLoad') inRowLoad = true;
    }
    ts.forEachChild(node, (child) => visit(child, inRowLoad));
  };
  visit(source, false);
  return hits;
}

/** What is allowed, counted: one more hit in a listed file fails too. */
const EXCEPTIONS: { file: string; kind: Kind; hits: number; why: string }[] = [
  { file: 'views/Settings/ReposPane.tsx', kind: 'message read', hits: 2, why: 'Remove is an action: its refusal is kept and drawn in its row' },
  { file: 'views/State/RunModal.tsx', kind: 'message read', hits: 1, why: 'a launch is an action: its refusal belongs to the dialog' },
  { file: 'views/State/RunBox.tsx', kind: 'message read', hits: 2, why: 'Dismiss is an action: its refusal is kept and drawn in its box' },
  { file: 'views/Run/RunTiles.tsx', kind: 'message read', hits: 1, why: 'the reads tile says why in its tooltip and asks again by itself' },
  { file: 'views/Coverage/Notice.tsx', kind: 'message read', hits: 1, why: 'CoverageLoadError draws a 503 as the waiting notice, with its Retry' },
  { file: 'App.tsx', kind: 'own request', hits: 2, why: 'the shell loads the board: Retry, navigation and the tab coming back ask again' },
  { file: 'hooks/useCoverage.ts', kind: 'own request', hits: 2, why: 'a loader with the same rule: first page and further page' },
  { file: 'hooks/useLiveRun.ts', kind: 'own request', hits: 1, why: 'polls again every 5 s after a failure' },
  { file: 'hooks/useBoardSettings.tsx', kind: 'own request', hits: 1, why: "asked again by the shell's refresh" },
  { file: 'views/State/RunModal.tsx', kind: 'own request', hits: 3, why: 'a failed read means nothing is known, and the launch route decides' },
  { file: 'views/Coverage/useLocalSource.ts', kind: 'own request', hits: 2, why: "runs on the reader's own pick of a file" }
];

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => f.split(sep).join('/'));

describe('every failed load goes through LoadError and asks again', () => {
  it('finds each pattern in a planted view', () => {
    const planted = `
      import { ApiDown } from '../../components/ApiDown';
      import { getJson } from '../../lib/api';
      export function Planted({ error }: { error: Error }) {
        useEffect(() => void getJson('/api/x'), []);
        useRowLoad('k', true, '', (signal) => getJson('/api/y', { signal }));
        return <p>{error.message}</p>;
      }`;
    expect(scan('views/Planted.tsx', planted)).toEqual([
      { file: 'views/Planted.tsx', kind: 'ApiDown import', line: 2 },
      { file: 'views/Planted.tsx', kind: 'own request', line: 5 },
      { file: 'views/Planted.tsx', kind: 'message read', line: 7 }
    ]);
  });

  it('finds nothing in client/src beyond the listed exceptions, each with its exact count', () => {
    expect(files.length).toBeGreaterThan(50);
    const hits = files.filter((f) => f !== 'lib/api.ts').flatMap((f) => scan(f, readFileSync(join(SRC, f), 'utf8')));
    const allowed = (h: Hit) => EXCEPTIONS.find((e) => e.file === h.file && e.kind === h.kind);
    expect(hits.filter((h) => !allowed(h))).toEqual([]);
    const counted = EXCEPTIONS.map(({ file, kind }) => ({ file, kind, hits: hits.filter((h) => h.file === file && h.kind === kind).length }));
    expect(counted).toEqual(EXCEPTIONS.map(({ file, kind, hits: n }) => ({ file, kind, hits: n })));
  });
});
