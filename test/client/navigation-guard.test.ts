import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';

// Two ways a page can move the reader wrongly. A browser takes about 200 address changes in 10 s and silently drops the rest, so a write that can come once
// per key repeat goes through `useReplaceHash`. And a click or key handler on a plain element also hears what was meant for a link inside it, so a Ctrl-click
// that opened a new tab would move this one too: a row that holds a link asks `opensRow` first.

const SRC = join(__dirname, '../../client/src');
const HOOK = 'hooks/useReplaceHash.ts';
/** The elements made to be clicked. */
const CONTROLS = new Set(['button', 'a', 'input', 'select']);
const WRITES: Record<string, string[]> = { location: ['replace'], history: ['replaceState', 'pushState'] };

type Kind = 'address write' | 'handler';
type Hit = { file: string; kind: Kind; line: number; code: string };

const calls = (node: ts.Node, name: string): boolean =>
  (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) ||
  (ts.forEachChild(node, (child) => calls(child, name) || undefined) ?? false);

/** Every hit in one file; `file` is its path under `client/src`, with forward slashes. `guarded`: how many of the handlers call `opensRow`. */
function scan(file: string, text: string): { hits: Hit[]; guarded: number } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Hit[] = [];
  let guarded = 0;
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const hit = (kind: Kind, node: ts.Node, code: string) => hits.push({ file, kind, line: lineOf(node), code });
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && file !== HOOK) {
      // `location` or `window.location`; a string's own `replace` is neither.
      const on = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ts.isIdentifier(node.expression) ? node.expression.text : '';
      if (Object.hasOwn(WRITES, on) && WRITES[on].includes(node.name.text)) hit('address write', node, `${on}.${node.name.text}`);
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      if (/^[a-z]/.test(tag) && !CONTROLS.has(tag))
        for (const attribute of node.attributes.properties) {
          const name = ts.isJsxAttribute(attribute) ? attribute.name.getText() : '';
          if (name !== 'onClick' && name !== 'onKeyDown') continue;
          hit('handler', attribute, `${tag} ${name}`);
          if (calls(attribute, 'opensRow')) guarded++;
        }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { hits, guarded };
}

type Exception = { file: string; hits: number; why: string };
/** What is allowed, counted: one more hit in a listed file fails too. */
const EXCEPTIONS: Record<Kind, Exception[]> = {
  'address write': [
    { file: 'views/Run/FindingsList.tsx', hits: 1, why: 'one hold of an arrow key writes at most once per finding, and the arrows stop at both ends' },
    { file: 'views/Coverage/CoverageView.tsx', hits: 1, why: 'the search waits 250 ms after the last letter' },
    { file: 'views/Coverage/ReadsView.tsx', hits: 2, why: 'the search waits 250 ms after the last letter; the other corrects an address once' }
  ],
  handler: [
    { file: 'components/FindingModal.tsx', hits: 1, why: 'the backdrop acts only when it was clicked itself' },
    { file: 'views/State/RunModal.tsx', hits: 1, why: 'the backdrop acts only when it was clicked itself' },
    { file: 'views/Coverage/Rail.tsx', hits: 2, why: 'a slider, with no link inside' },
    { file: 'views/Coverage/LineExplorer.tsx', hits: 1, why: "the scroll box's keys, with no link inside" },
    { file: 'components/DatePicker/DatePicker.tsx', hits: 1, why: "the popup's keys, with no link inside" },
    { file: 'views/Overview/GradeGrid.tsx', hits: 2, why: 'the row holds a link: both go through opensRow' }
  ]
};

const read = (file: string) => scan(file, readFileSync(join(SRC, file), 'utf8'));
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => f.split(sep).join('/'));

function expectOnlyListed(kind: Kind) {
  expect(files.length).toBeGreaterThan(50);
  const hits = files.flatMap((f) => read(f).hits).filter((h) => h.kind === kind);
  const listed = EXCEPTIONS[kind];
  expect(hits.filter((h) => !listed.some((e) => e.file === h.file))).toEqual([]);
  const counted = listed.map(({ file }) => ({ file, hits: hits.filter((h) => h.file === file).length }));
  expect(counted).toEqual(listed.map(({ file, hits: n }) => ({ file, hits: n })));
}

describe('address writes go through useReplaceHash', () => {
  it('finds each kind of write in a planted file, and none in the hook', () => {
    const planted = `
      window.location.replace('#/a');
      location.replace('#/a');
      window.history.replaceState(null, '', '#/a');
      history.pushState(null, '', '#/a');
      'location'.replace('a', 'b');`;
    expect(scan('views/planted.ts', planted).hits.map((h) => [h.line, h.code])).toEqual([
      [2, 'location.replace'], [3, 'location.replace'], [4, 'history.replaceState'], [5, 'history.pushState']
    ]);
    expect(scan(HOOK, planted).hits).toEqual([]);
  });

  it('finds none in client/src beyond the listed exceptions, each with its exact count', () => expectOnlyListed('address write'));
});

describe('a handler on a plain element does not take what was meant for a link inside it', () => {
  it('finds a handler on a plain element in a planted view, and whether it asks opensRow', () => {
    const planted = `
      const View = () => (
        <div onClick={() => open('a')}>
          <tr onKeyDown={(e) => opensRow(e) && open('b')} />
          <button onClick={go} /><a onClick={go} /><input onKeyDown={go} /><select onKeyDown={go} /><Row onClick={go} />
        </div>
      );`;
    const { hits, guarded } = scan('views/Planted.tsx', planted);
    expect(hits.map((h) => [h.line, h.code])).toEqual([[3, 'div onClick'], [4, 'tr onKeyDown']]);
    expect(guarded).toBe(1);
  });

  it('finds none in client/src beyond the listed exceptions, each with its exact count', () => expectOnlyListed('handler'));

  it('has both handlers of the Overview’s row ask opensRow', () => {
    expect(read('views/Overview/GradeGrid.tsx').guarded).toBe(2);
  });
});
