/**
 * @jest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { type CoverageFrame, frameIds, loadFrame } from '../client/fixtures/coverage-frames';

/**
 * The Coverage mocks draw one static frame per state, and each frame has a fixture with the API answers it draws. /ui-verify serves the fixture and
 * compares the app with the frame, so a frame without a fixture, a fixture of the wrong shape or a number that differs between the two makes a correct
 * app look wrong, or a wrong one look correct.
 */
const ROOT = join(__dirname, '..', '..');
const BOARDS = ['Coverage', 'RunReads', 'CoverageFile', 'CoverageNext', 'Run'] as const;
const DARK = '-dark';

const frames = frameIds().map(loadFrame);
const drawnIds = (frame: CoverageFrame): string[] => frame.themes.map((theme) => (theme === 'midnight' ? frame.frame + DARK : frame.frame));

const pages = new Map(
  BOARDS.map((board) => [board, new DOMParser().parseFromString(readFileSync(join(ROOT, 'docs/design/mockups/html', `${board}.html`), 'utf8'), 'text/html')])
);

/** The value at a dotted path of the frame's answers, e.g. `files.0.items.3.lines`. */
const valueAt = (frame: CoverageFrame, path: string): unknown =>
  path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], frame.responses);

const compact = (n: number): string =>
  n >= 999_500 ? `${(n / 1e6).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1e3)}K` : n >= 1000 ? `${(n / 1e3).toFixed(1)}K` : String(n);
const written = (value: number, format: string | null): string =>
  format === 'pct' ? `${Math.round(value * 100)}%` : format === 'compact' ? compact(value) : value.toLocaleString('en-US');

/** The type errors of `const frames: CoverageFrame[] = [<the resolved fixtures>]`: a literal, so an unknown field is an error too. */
const typeErrors = (list: CoverageFrame[]): string[] => {
  const name = join(ROOT, 'test/client/fixtures/coverage-frames.check.ts');
  // One statement per frame, so a message names its frame. The code of a file is long and its type is only `string`.
  const lines = list.map((frame) => {
    const { source } = frame.responses;
    const short = source && 'text' in source ? { ...frame, responses: { ...frame.responses, source: { text: source.text.slice(0, 20) } } } : frame;
    return `check(${JSON.stringify(short)});`;
  });
  const text = ["import type { CoverageFrame } from './coverage-frames';", 'declare const check: (frame: CoverageFrame) => void;', ...lines].join('\n');
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10, esModuleInterop: true, types: ['node'], typeRoots: [join(ROOT, 'node_modules/@types')]
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.getSourceFile = (file, ...rest) => (file === name ? ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true) : getSourceFile(file, ...rest));
  host.fileExists = (file) => file === name || fileExists(file);
  const program = ts.createProgram([name], options, host);
  const file = program.getSourceFile(name);
  return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map((d) => {
    const line = file && d.start !== undefined ? file.getLineAndCharacterOfPosition(d.start).line - 2 : -1;
    return `${list[line]?.frame ?? '?'}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
};

describe('coverage frames', () => {
  it('stores each frame under its own id', () => {
    expect(frames.map((frame) => frame.frame)).toEqual(frameIds());
  });

  it.each(BOARDS)('draws on %s exactly the frames that have a fixture, each in the themes it names', (board) => {
    const drawn = [...pages.get(board)!.querySelectorAll('[id][data-theme]')].map((el) => `${el.id} ${el.getAttribute('data-theme')}`);
    const expected = frames
      .filter((frame) => frame.board === board)
      .flatMap((frame) => drawnIds(frame).map((id) => `${id} ${id.endsWith(DARK) ? 'midnight' : 'daylight'}`));
    expect(expected.length).toBeGreaterThan(0);
    expect(drawn.sort()).toEqual(expected.sort());
  });

  it('gives every fixture the shape of the API answers', () => {
    expect(typeErrors(frames)).toEqual([]);
  });

  // The type cannot say these, and a page built on an answer the server never sends passes its tests and fails on real data.
  it('gives only answers the server can send', () => {
    for (const { frame, responses } of frames) {
      const { files = [], file, current, summary } = responses;
      const order = current?.runs.included ?? [];
      for (const page of files) expect([frame, page.items.length]).toEqual([frame, Math.min(page.limit, page.total - page.offset)]);
      // Without the toggle every verification agent is left out, and the summary names each of them.
      if (summary) expect([frame, summary.verificationAgents.length]).toEqual([frame, summary.excluded.skepticAgents]);
      if (!file) continue;
      const runs = file.events.items.map((e) => e.runId).filter((id, i, all) => id !== all[i - 1]);
      expect([frame, runs]).toEqual([frame, [...new Set(runs)]]);
      if (!current) continue;
      expect([frame, runs]).toEqual([frame, order.filter((id) => runs.includes(id)).reverse()]);
      expect([frame, file.evidence.missingRuns.map((r) => r.runId).sort()]).toEqual([frame, current.runs.missing.map((r) => r.runId).sort()]);
    }
  });

  it('names plan reasons and modes only as the planner does (skills/audit/scope-plan.mjs)', () => {
    const REASONS = [
      'docs_freshness', 'listed', 'first_review', 'content_change', 'rubric_or_tier', 'changed_dependency', 'unknown_baseline_edge', 'sample', 'valid_skip',
    ];
    const wrong = new Set<string>();
    const reason = (frame: string, code: string | null) => code === null || REASONS.includes(code) || wrong.add(`${frame}: reason ${code}`);
    for (const { frame, responses } of frames) {
      const { files = [], file, next, summary } = responses;
      for (const item of files.flatMap((page) => page.items)) for (const row of [...item.plan, ...item.next]) reason(frame, row.reason);
      for (const row of [...(file?.events.items ?? []), ...(next?.transitions.items ?? [])]) reason(frame, row.reason);
      for (const { mode } of [...(summary?.dimensions ?? []), ...(next?.assumptions.dimensions ?? [])]) {
        if (mode !== null && !['delta', 'full'].includes(mode)) wrong.add(`${frame}: mode ${mode}`);
      }
      // An unavailable preview saves no rows at all (skills/audit/next-plan.mjs).
      if (next?.assumptions.previewStatus === 'unavailable' && next.assumptions.dimensions.length > 0) wrong.add(`${frame}: dimensions without a preview`);
    }
    expect([...wrong]).toEqual([]);
  });

  it('would report a fixture with a field missing or misspelt', () => {
    const [frame] = frames.filter((f) => f.frame === 'reads-complete');
    const { status, ...rest } = frame.responses.summary!;
    const broken = { ...frame, responses: { summary: { ...rest, state: status } } } as unknown as CoverageFrame;
    expect(typeErrors([broken])).toEqual([expect.stringMatching(/^reads-complete: .*state/)]);
  });

  it.each(frames.flatMap((frame) => drawnIds(frame).map((id) => [id, frame] as const)))('draws in %s the numbers of its fixture', (id, frame) => {
    const wrong = [...pages.get(frame.board)!.getElementById(id)!.querySelectorAll('[data-v]')].flatMap((el) => {
      const path = el.getAttribute('data-v')!;
      const value = valueAt(frame, path);
      const expected = typeof value === 'number' ? written(value, el.getAttribute('data-f')) : `no number at ${path}`;
      return el.textContent === expected ? [] : [`${path}: drawn ${el.textContent}, fixture ${expected}`];
    });
    expect(wrong).toEqual([]);
  });
});
