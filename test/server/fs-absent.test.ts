import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';

import { errorCode, isAbsent } from '../../server/src/fs-absent';

// "Could not read it" is not "it is not there": a catch around one of these calls that never looks at the error's code tells the reader the wrong cause.

const SRC = join(__dirname, '../../server/src');
const CALLS = new Set(['readdirSync', 'statSync', 'lstatSync', 'readFileSync']);

type Hit = { file: string; call: string; line: number };

/** Whether a catch clause looks at the error's code: `isAbsent(e)`, `errorCode(e)`, `e.code`, `(e as X).code` or `const { code } = e`. */
function asksForCode(clause: ts.CatchClause): boolean {
  let asks = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['isAbsent', 'errorCode'].includes(node.expression.text)) asks = true;
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'code') asks = true;
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'code') asks = true;
    ts.forEachChild(node, visit);
  };
  visit(clause.block);
  return asks;
}

/** Every one of `CALLS` in a file whose nearest catch never asks for the error's code; `file` is its path under `server/src`, with forward slashes. */
function scan(file: string, text: string): Hit[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: Hit[] = [];
  const visit = (node: ts.Node, caught: ts.CatchClause | null) => {
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, node.catchClause ?? caught);
      if (node.catchClause) visit(node.catchClause, caught);
      if (node.finallyBlock) visit(node.finallyBlock, caught);
      return;
    }
    if (ts.isCallExpression(node)) {
      const called = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
      if (CALLS.has(called) && caught && !asksForCode(caught)) hits.push({ file, call: called, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
    }
    ts.forEachChild(node, (child) => visit(child, caught));
  };
  visit(source, null);
  return hits;
}

/** What is allowed, counted: one more hit in a listed file fails too. */
const EXCEPTIONS: { file: string; call: string; hits: number; why: string }[] = [
  { file: 'registry/registry.service.ts', call: 'statSync', hits: 1, why: "feeds the folder pill in Settings only; the repo's own row names the cause" },
  { file: 'coverage/source.ts', call: 'statSync', hits: 1, why: 'answers not-mounted, whose next step, opening a local copy, is right for both' }
];

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => f.split(sep).join('/'));

describe('isAbsent', () => {
  it.each([
    ['ENOENT', true],
    ['ENOTDIR', true],
    ['EACCES', false],
    ['EMFILE', false],
    ['EIO', false]
  ])('%s is %s', (code, absent) => {
    expect(isAbsent(Object.assign(new Error('x'), { code }))).toBe(absent);
  });

  it('an error without a code, or a thrown non-error, is not an absence', () => {
    expect(isAbsent(new Error('x'))).toBe(false);
    expect(isAbsent(null)).toBe(false);
  });
});

describe('errorCode', () => {
  it("is the error's code, else its message", () => {
    expect(errorCode(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))).toBe('EIO');
    expect(errorCode(new Error('odd'))).toBe('odd');
  });
});

describe('a failed read is never taken for a missing file', () => {
  it('finds each pattern in a planted file', () => {
    const planted = `
      try { names = readdirSync(dir); } catch { return []; }
      try { st = fs.lstatSync(p); } catch (e) { return null; }
      try { st = statSync(p); } catch (e) { if (isAbsent(e)) return null; throw e; }
      try { text = readFileSync(p); } catch (e) { cause = errorCode(e); }
      try { text = readFileSync(p); } catch (e) { cause = (e as NodeJS.ErrnoException).code; }
      try { text = readFileSync(p); } catch (e) { const { code } = e; }
      try { try { text = readFileSync(p); } finally { done(); } } catch { return null; }
      try { text = readFileSync(p); } finally { done(); }
      const st2 = statSync(p);`;
    expect(scan('planted.ts', planted)).toEqual([
      { file: 'planted.ts', call: 'readdirSync', line: 2 },
      { file: 'planted.ts', call: 'lstatSync', line: 3 },
      { file: 'planted.ts', call: 'readFileSync', line: 8 }
    ]);
  });

  it('finds nothing in server/src beyond the listed exceptions, each with its exact count', () => {
    expect(files.length).toBeGreaterThan(30);
    const hits = files.flatMap((f) => scan(f, readFileSync(join(SRC, f), 'utf8')));
    const allowed = (h: Hit) => EXCEPTIONS.find((e) => e.file === h.file && e.call === h.call);
    expect(hits.filter((h) => !allowed(h))).toEqual([]);
    const counted = EXCEPTIONS.map(({ file, call }) => ({ file, call, hits: hits.filter((h) => h.file === file && h.call === call).length }));
    expect(counted).toEqual(EXCEPTIONS.map(({ file, call, hits: n }) => ({ file, call, hits: n })));
  });
});
