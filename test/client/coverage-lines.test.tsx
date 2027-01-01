/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { COVERAGE_REASK_MS } from '../../client/src/hooks/useCoverage';
import { useRoute } from '../../client/src/lib/route';
import { CoverageView } from '../../client/src/views/Coverage/CoverageView';
import { columns, parseGoTo, railBuckets } from '../../client/src/views/Coverage/lines';
import { ReadsView } from '../../client/src/views/Coverage/ReadsView';
import type { Band, CoverageFile, FileEvent } from '../../shared/coverage';
import type { Meta, RowSummary, RunListItem } from '../../shared/types';
import { BANDS } from '../bands';
import { inCoverage, loadFrame, type CoverageFrame, type FrameRun } from './fixtures/coverage-frames';

const ID = 'cad';
const TODAY = '2026-12-22';
const RUN = '20261217T133200-6fbdf34';
const EVIDENCE = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44';
const KEY = `${EVIDENCE}:1`;
const V = encodeURIComponent(KEY);
const meta: Meta = { projectsRoot: '/p', registryCount: 6, dimensions: ['bugs', 'security'], scriptDimensions: [], bands: BANDS };

const RUNS = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'coverage-runs.json'), 'utf8')) as { runs: FrameRun[] }).runs.slice(1);
/** As `GET …/runs` answers: oldest first. */
const listed = (runs: FrameRun[]) => [...runs].sort((a, b) => a.runId.localeCompare(b.runId)).map((r) => ({
  runId: r.runId, runDay: r.day, tier: r.tier, imported: r.imported, overall: { grade: 'B', score: 80, heldBy: null, regraded: null },
  open: { C: 0, I: 0, M: 0 }, measured: { dims: [], all: true }, inCoverage: inCoverage(r)
}) as unknown as RunListItem);
const runList = listed(RUNS);

const row: RowSummary = {
  id: ID, name: 'claude-agents-dashboard', path: '/p/cad', scope: '', state: 'ok',
  latest: { runId: RUN, open: { C: 0, I: 0, M: 2 } }, repoState: null, runCount: 12, mdOnly: 0, unreadable: []
};

type Reply = { status: number; body: unknown; type?: string };
const ok = (body: unknown): Reply => ({ status: 200, body });
const plain = (body: string): Reply => ({ status: 200, body, type: 'text/plain; charset=utf-8' });
const respond = ({ status, body, type = 'application/json' }: Reply) =>
  Promise.resolve({
    ok: status < 400, status, headers: { get: () => type },
    text: () => Promise.resolve(type === 'application/json' ? JSON.stringify(body) : (body as string))
  });

type Opts = { answer?(url: string): Reply | Promise<Reply> | undefined; runs?: RunListItem[] };

function serve(frame: CoverageFrame, opts: Opts) {
  const { current, summary, files, file, source } = frame.responses;
  const fetchMock = jest.fn((url: string, _init?: { signal?: AbortSignal }) => {
    const own = opts.answer?.(url);
    if (own) return Promise.resolve(own).then(respond);
    const [path, query = ''] = url.split('?');
    const runs = opts.runs ?? runList;
    if (path === `/api/rows/${ID}/runs`) return respond(ok(runs));
    const detail = runs.find((r) => path === `/api/rows/${ID}/runs/${r.runId}`);
    if (detail) {
      const commit = `${detail.runId.slice(-7)}0123`;
      return respond(ok({ runDay: detail.runDay, run: { runId: detail.runId, tier: detail.tier, commit } }));
    }
    const route = path.replace(new RegExp(`^/api/rows/${ID}/coverage/(current|[0-9]{8}T[0-9]{6}-[0-9a-f]+)`), '');
    if (route === '' && path.endsWith('current') && current) return respond(ok(current));
    if (route === '' && summary) return respond(ok(summary));
    if (route === '/files') {
      const page = files?.[new URLSearchParams(query).has('offset') ? 1 : 0];
      return respond(ok(page ?? { status: 'ok', code: null, sort: 'coverage', items: [], total: 0, offset: 0, limit: 100 }));
    }
    if (route === '/file' && file) return respond(ok(file));
    if (route === '/file/source' && source) return respond('text' in source ? plain(source.text) : ok(source));
    return respond({ status: 404, body: { message: 'nope' } });
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  const urls = () => fetchMock.mock.calls.map((c) => c[0]);
  return { fetchMock, urls, asked: (suffix: string) => urls().filter((u) => u.split('?')[0].endsWith(suffix)) };
}

function Page({ of = row }: { of?: RowSummary }) {
  const route = useRoute();
  const view = route.view === 'coverage' || route.view === 'coverage-file' ? (
    <CoverageView rows={[of]} rowId={ID} query={route} file={route.view === 'coverage-file' ? route : undefined} today={TODAY} />
  ) : route.view === 'reads' || route.view === 'reads-file' ? (
    <ReadsView rows={[of]} meta={meta} rowId={ID} runId={route.runId} query={route} file={route.view === 'reads-file' ? route : undefined} today={TODAY} />
  ) : null;
  return <main className="main">{view}</main>;
}

function at(hash: string, frame: CoverageFrame, opts: Opts = {}) {
  window.location.hash = hash;
  const api = serve(frame, opts);
  return { ...api, ...render(<Page />) };
}
const fromReads = (frame: CoverageFrame, query = '', opts: Opts = {}) => at(`#/r/${ID}/run/${RUN}/reads/file?v=${V}${query}`, frame, opts);
const fromCoverage = (frame: CoverageFrame, query = '', opts: Opts = {}) => at(`#/r/${ID}/coverage/file?v=${V}${query}`, frame, opts);

const band = (lo: number, hi: number, occurrences: number | null, over: Partial<Band> = {}): Band =>
  ({ lo, hi, occurrences, runs: occurrences ? 1 : 0, readers: occurrences ? [{ reader: 'bugs · 1', occurrences }] : [], inferred: false, ...over });

/** file-read's frame with another file behind it. */
function fileFrame(bands: Band[], lines: number, over: Partial<CoverageFile> = {}, text?: string): CoverageFrame {
  const frame = loadFrame('file-read');
  const file = { ...frame.responses.file!, lines, bands, ...over };
  const source = { text: text ?? Array.from({ length: lines }, (_, i) => `code ${i + 1}`).join('\n') + '\n' };
  return { ...frame, responses: { ...frame.responses, file, source } };
}
/** The counting rules' golden example: 1–100, 50–150, 1–100 over 200 lines. */
const golden = () => fileFrame([band(1, 49, 2), band(50, 100, 3), band(101, 150, 1), band(151, 200, 0)], 200);

const scroller = () => screen.getByRole('region', { name: 'Lines' });
const lineEl = (n: number) => scroller().querySelector<HTMLElement>(`[data-line="${n}"]`);
const gutter = (n: number) => lineEl(n)!.querySelector<HTMLElement>('.lx-ln')!;
const countCell = (n: number) => lineEl(n)!.querySelector<HTMLElement>('.lx-cc')!;
const code = (n: number) => lineEl(n)!.querySelector<HTMLElement>('.lx-code')!;
/** The file page once its rows are drawn. */
const drawn = async (n = 1) => waitFor(() => expect(lineEl(n)).not.toBeNull());
const withSource = async (n = 1) => waitFor(() => expect(code(n).textContent).not.toBe(''));
const page = () => document.querySelector('main')!.textContent!.replace(/\s+/g, ' ');
/** The viewer's own hover line; the page has other tooltips. */
const tips = () => document.querySelectorAll('.lx-tip[role="tooltip"]');
const tip = () => tips()[0]?.textContent;
const facts = () => document.querySelector('.lx-bar')!.textContent!.replace(/\s+/g, ' ');
const hover = (n: number) => fireEvent.mouseOver(lineEl(n)!);
const hashParams = () => Object.fromEntries(new URLSearchParams(window.location.hash.split('?')[1] ?? ''));
const goTo = (value: string) => {
  const input = screen.getByRole('textbox', { name: 'Go to line' });
  fireEvent.change(input, { target: { value } });
  fireEvent.submit(input.closest('form')!);
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const activeLine = () => scroller().querySelector('.lx-row.on')?.getAttribute('data-line');

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('lines', () => {
  it('tints each line and count by its bucket, hatching the never-read ones', async () => {
    fromReads(golden());
    await drawn();
    goTo('49');
    for (const [n, count, tint] of [[49, '2×', 'b2'], [50, '3×', 'b2'], [100, '3×', 'b2'], [101, '1×', 'b1'], [150, '1×', 'b1'], [151, '0', 'b0']] as const) {
      goTo(String(n));
      expect(countCell(n)).toHaveTextContent(count);
      expect(countCell(n)).toHaveClass(`cv-${tint}`);
      expect(lineEl(n)).toHaveClass(`lx-${tint.replace('b', 't')}`);
    }
  });

  it('buckets 4–9 and 10 or more apart', async () => {
    fromReads(fileFrame([band(1, 1, 4), band(2, 2, 9), band(3, 3, 10)], 3));
    await drawn();
    expect([1, 2, 3].map((n) => countCell(n).classList[1])).toEqual(['cv-b4', 'cv-b4', 'cv-b10']);
  });

  it('sums the lines read, never read and repeated', async () => {
    fromReads(golden());
    await drawn();
    expect(page()).toContain('200 lines');
    expect(page()).toContain('150 read · 75%');
    expect(page()).toContain('50 never read');
    // 49 × 1 + 51 × 2
    expect(page()).toContain('151 repeats');
  });

  it('draws only the rows in view, however long the file', async () => {
    fromReads(fileFrame([band(1, 40000, 1)], 40000));
    await drawn();
    expect(scroller().querySelectorAll('[data-line]').length).toBeLessThan(120);
    act(() => {
      scroller().scrollTop = 20 * 30000;
      fireEvent.scroll(scroller());
    });
    expect(lineEl(30001)).not.toBeNull();
    expect(lineEl(1)).toBeNull();
    expect(scroller().querySelectorAll('[data-line]').length).toBeLessThan(120);
  });

  it('shows “?” with no hatch and no tint, and names the shard with no transcript', async () => {
    fromReads(loadFrame('file-unknown-shard'));
    await drawn();
    expect(page()).toContain('Some reads are unknown. bugs · shard 3 was given this file and left no transcript. A line with no other read is marked “?”.');
    expect(page()).toContain('≥ 3,204 read · ≥ 80%');
    expect(page()).toContain('796 unknown');
    expect(facts()).not.toContain('never read');
    goTo('2699');
    expect(countCell(2699)).toHaveTextContent('?');
    expect(countCell(2699)).toHaveClass('cv-bu');
    expect(lineEl(2699)).toHaveClass('lx-tu');
    expect(lineEl(2699)!.className).not.toContain('lx-t0');
    hover(2699);
    expect(tip()).toBe('reads unknown');
  });

  it('names both audits without evidence, from Coverage', async () => {
    fromCoverage(loadFrame('file-unknown-run'));
    await drawn();
    await waitFor(() => expect(page()).toMatch(/The runs of Sat 12 Dec · \d\d:20 and Sat 5 Dec · \d\d:50 have no evidence\./));
  });

  it('marks an all-inferred line with “~”', async () => {
    fromReads(loadFrame('file-inferred'), '&confidence=both');
    await drawn();
    goTo('2699');
    expect(countCell(2699)).toHaveTextContent('~2×');
    hover(2699);
    expect(tip()).toBe('read ~2× · inferred · runtime · 1 ×2');
  });

  it('asks the file with the run’s filters, and never the source with them', async () => {
    const api = fromReads(loadFrame('file-inferred'), '&confidence=both');
    await withSource();
    expect(api.asked('/file')).toEqual([`/api/rows/${ID}/coverage/${RUN}/file?confidence=both&file=${V}`]);
    expect(api.asked('/file/source')).toEqual([`/api/rows/${ID}/coverage/${RUN}/file/source?file=${V}`]);
    expect(api.asked('/files')).toEqual([]);
  });
});

describe('the tooltip', () => {
  const readers = [{ reader: 'security · 1', occurrences: 3 }, { reader: 'fe-be · 1', occurrences: 1 }];
  const four = [{ reader: 'security · 1', occurrences: 4 }, { reader: 'bugs · 2', occurrences: 1 }, { reader: 'fe-be · 1', occurrences: 1 }, { reader: 'runtime · 1', occurrences: 1 }];
  const frame = () => fileFrame([band(1, 1, 4, { readers }), band(2, 2, 7, { readers: four, runs: 2 }), band(3, 3, 0)], 3);

  it('names the count and each reader, with no audit tail from Reads and no repeats', async () => {
    fromReads(frame());
    await drawn();
    hover(1);
    expect(tip()).toBe('read 4× · security · 1 ×3, fe-be · 1');
    hover(2);
    expect(tip()).toBe('read 7× · security · 1 ×4, bugs · 2, fe-be · 1 +1');
    hover(3);
    expect(tip()).toBe('never read');
    fireEvent.mouseLeave(scroller());
    expect(tips()).toHaveLength(0);
  });

  // Each string is the one the frame with that id draws.
  it.each([
    ['file-read', 2681, 'read 4× · security · 1 ×3, fe-be · 1'],
    ['file-tooltip-never', 2699, 'never read']
  ])('%s reads as its frame', async (id, line, text) => {
    fromReads(loadFrame(id), `&line=${line}`);
    await drawn(line);
    hover(line);
    expect(tip()).toBe(text);
  });

  it.each(['file-selection', 'file-tooltip-readers'])('%s reads as its frame', async (id) => {
    fromCoverage(loadFrame(id), '&line=2680');
    await drawn(2680);
    hover(2680);
    expect(tip()).toBe('read 7× · security · 1 ×4, bugs · 2, fe-be · 1 +1 · 2 audits');
  });

  it('counts the audits from Coverage', async () => {
    fromCoverage(frame());
    await drawn();
    hover(1);
    expect(tip()).toBe('read 4× · security · 1 ×3, fe-be · 1 · 1 audit');
    hover(2);
    expect(tip()).toBe('read 7× · security · 1 ×4, bugs · 2, fe-be · 1 +1 · 2 audits');
  });

  it('follows the keyboard’s line', async () => {
    fromReads(frame());
    await drawn();
    fireEvent.focus(scroller());
    fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
    fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
    expect(activeLine()).toBe('2');
    expect(tip()).toContain('read 7×');
    await waitFor(() => expect(hashParams().line).toBe('2'));
    fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '2', hi: '3' }));
    fireEvent.keyDown(scroller(), { key: 'Escape' });
    await waitFor(() => expect(hashParams().lo).toBeUndefined());
  });
});

describe('a viewer whose height is no multiple of a row', () => {
  let height: jest.SpyInstance;
  beforeEach(() => {
    // 25 whole rows and 7 px of the next.
    height = jest.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(507);
  });
  afterEach(() => height.mockRestore());

  const key = (name: string, times = 1, shiftKey = false) => {
    for (let i = 0; i < times; i++) fireEvent.keyDown(scroller(), { key: name, shiftKey });
  };
  const opened = async () => {
    fromReads(fileFrame([band(1, 9, 1), band(10, 10, 0), band(11, 29, 1), band(30, 30, 0), band(31, 200, 1)], 200));
    await drawn();
    fireEvent.focus(scroller());
  };

  it('moves down past the bottom edge one line at a time, and back up', async () => {
    await opened();
    const seen: string[] = [];
    for (let i = 0; i < 40; i++) {
      key('ArrowDown');
      seen.push(activeLine()!);
    }
    expect(seen).toEqual(Array.from({ length: 40 }, (_, i) => String(i + 1)));
    key('End');
    key('ArrowUp');
    expect(activeLine()).toBe('199');
  });

  it('pages down twice', async () => {
    await opened();
    key('ArrowDown');
    key('PageDown');
    expect(activeLine()).toBe('26');
    key('PageDown');
    expect(activeLine()).toBe('51');
  });

  it('extends a selection from the line at the bottom edge', async () => {
    await opened();
    key('ArrowDown', 26);
    key('ArrowDown', 1, true);
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '26', hi: '27' }));
  });

  it('goes on from a line clicked while only part of it shows, at either edge', async () => {
    await opened();
    const click = (n: number) => {
      fireEvent.mouseDown(gutter(n));
      fireEvent.mouseUp(window);
    };
    click(26);
    expect(scroller().scrollTop).toBe(13);
    key('ArrowDown');
    expect(activeLine()).toBe('27');
    act(() => {
      scroller().scrollTop = 33;
      fireEvent.scroll(scroller());
    });
    click(2);
    expect(scroller().scrollTop).toBe(20);
    key('ArrowDown');
    expect(activeLine()).toBe('3');
  });

  it('jumps from the line at the bottom edge', async () => {
    await opened();
    key('ArrowDown', 26);
    press('↓ unread');
    expect(activeLine()).toBe('30');
  });
});

describe('the page’s own upkeep', () => {
  it('does not measure without end when the rectangle keeps changing', async () => {
    let calls = 0;
    const rect = jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: ++calls, height: 0 }) as DOMRect);
    try {
      fromReads(golden());
      await withSource();
      expect(calls).toBeGreaterThan(0);
      expect(calls).toBeLessThan(10);
    } finally {
      rect.mockRestore();
    }
  });

  it('keeps the code and the scroll while another filter’s counts load, showing none of the old counts', async () => {
    let release!: (reply: Reply) => void;
    const late = new Promise<Reply>((resolve) => (release = resolve));
    const frame = fileFrame([band(1, 4000, 3)], 4000);
    const api = fromReads(frame, '', { answer: (url) => (url.includes('/file?') && url.includes('confidence=both') ? late : undefined) });
    await withSource();
    const box = scroller();
    act(() => {
      box.scrollTop = 20 * 3000;
      fireEvent.scroll(box);
    });
    await act(async () => {
      window.location.hash = `#/r/${ID}/run/${RUN}/reads/file?v=${V}&confidence=both`;
    });
    await waitFor(() => expect(api.asked('/file')).toHaveLength(2));
    expect(scroller()).toBe(box);
    expect(box.scrollTop).toBe(60000);
    expect(code(3001)).toHaveTextContent('code 3001');
    expect(countCell(3001).textContent).toBe('…');
    expect(lineEl(3001)!.className).not.toMatch(/lx-t[0-9u]/);
    expect(facts()).toContain('Loading counts');
    expect(facts()).not.toMatch(/repeats|never read|%/);
    // The rail still knows the file’s length, and draws no count of it.
    const rail = screen.getByRole('slider', { name: 'The whole file' });
    expect(rail).toHaveAttribute('aria-valuetext', 'Line 3,001 of 4,000');
    expect(rail.querySelectorAll('i')).toHaveLength(0);
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(box.scrollTop).toBe(60020);
    await act(async () => release(ok({ ...frame.responses.file!, bands: [band(1, 4000, 5)] })));
    expect(countCell(3001).textContent).toBe('5×');
    expect(api.asked('/file/source')).toHaveLength(1);
  });

  it('measures the viewer again when what stands above it changes height', async () => {
    const watched: { target: Element; changed: () => void }[] = [];
    const real = window.ResizeObserver;
    window.ResizeObserver = class {
      constructor(private changed: () => void) {}
      observe(target: Element) {
        watched.push({ target, changed: this.changed });
      }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    let above = 100;
    const rect = jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: above, height: 0 }) as DOMRect);
    try {
      fromReads(golden());
      await withSource();
      const view = () => document.querySelector<HTMLElement>('.lx-view')!;
      expect(view().style.height).toBe(`${window.innerHeight - 100 - 90}px`);
      above = 150;
      const last = watched[watched.length - 1];
      expect(last.target).toContainElement(document.querySelector<HTMLElement>('.cv-pane'));
      expect(last.target).not.toBe(view().closest('.cv-pane'));
      act(() => last.changed());
      expect(view().style.height).toBe(`${window.innerHeight - 150 - 90}px`);
    } finally {
      rect.mockRestore();
      window.ResizeObserver = real;
    }
  });

  it('counts a wide character as two columns and a tab as four', () => {
    expect(columns('ab')).toBe(2);
    expect(columns('\tab')).toBe(6);
    expect(columns('漢字ａ')).toBe(6);
    expect(columns('𠀋')).toBe(2);
  });

  it('keeps the keyboard on the line clicked', async () => {
    fromReads(golden());
    await drawn();
    fireEvent.mouseDown(gutter(5));
    fireEvent.mouseUp(window);
    expect(document.activeElement).toBe(scroller());
    fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
    expect(activeLine()).toBe('6');
    fireEvent.mouseDown(gutter(9), { shiftKey: true });
    fireEvent.mouseUp(window);
    expect(activeLine()).toBe('9');
  });

  it('keeps “Go to line” in step with the selection', async () => {
    fromReads(golden());
    await drawn();
    const input = () => screen.getByRole('textbox', { name: 'Go to line' });
    fireEvent.mouseDown(gutter(3));
    fireEvent.mouseOver(gutter(6));
    fireEvent.mouseUp(window);
    await waitFor(() => expect(input()).toHaveValue('3-6'));
    fireEvent.mouseDown(gutter(8));
    fireEvent.mouseUp(window);
    await waitFor(() => expect(input()).toHaveValue('8'));
    fireEvent.click(await screen.findByRole('button', { name: 'Clear selection' }));
    await waitFor(() => expect(input()).toHaveValue(''));
  });

  it('takes a line past the end as the last one', async () => {
    fromReads(golden(), '&line=99999');
    await drawn(200);
    expect(activeLine()).toBe('200');
    fireEvent.focus(scroller());
    expect(page()).toContain('Line 200, never read');
  });

  it('claims no “no read” of the selected lines while the filter’s own evidence is still asked for', async () => {
    const frame = golden();
    const none = { ...frame.responses.file!, events: { items: [], total: 0, offset: 0, limit: 100 } };
    let release!: (reply: Reply) => void;
    const late = new Promise<Reply>((resolve) => (release = resolve));
    fromReads(frame, '&lo=2&hi=4', { answer: (url) => (url.includes('lo=2') ? ok(none) : url.includes('/file?') && url.includes('confidence=both') ? late : undefined) });
    const list = await screen.findByRole('region', { name: 'Reads of the selected lines' });
    await waitFor(() => expect(list).toHaveTextContent('No read of these lines.'));
    await act(async () => {
      window.location.hash = `#/r/${ID}/run/${RUN}/reads/file?v=${V}&confidence=both&lo=2&hi=4`;
    });
    await waitFor(() => expect(list).toHaveTextContent('No read of these lines is known.'));
    await act(async () => release(ok(none)));
    await waitFor(() => expect(list).toHaveTextContent('No read of these lines.'));
  });

  /** A file page whose counts are asked for again after a new audit, with `failure` as the answer until `heal`. */
  async function refreshed(failure: () => Reply | Promise<Reply>) {
    let failing = false;
    window.location.hash = `#/r/${ID}/coverage/file?v=${V}`;
    const api = serve(golden(), { answer: (url) => (failing && url.includes('/file?') ? failure() : undefined) });
    const { rerender } = render(<Page />);
    await drawn();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    failing = true;
    rerender(<Page of={{ ...row, runCount: 13 }} />);
    const alert = await screen.findByRole('alert');
    return { api, alert, heal: () => void (failing = false) };
  }

  it.each([
    ['a JSON 500', () => ({ status: 500, body: { message: 'The counts broke.' } }), 'The counts broke.'],
    ['a rejected fetch', () => Promise.reject(new TypeError('Failed to fetch')), 'The board API is not reachable.']
  ] as [string, () => Reply | Promise<Reply>, string][])('says when a refresh meets %s that the counts are from before, until Retry answers', async (_, failure, message) => {
    const { api, alert, heal } = await refreshed(failure);
    expect(alert.closest('.lx-note')!.textContent!.replace(/\s+/g, ' ')).toContain(`These counts may be out of date. ${message}`);
    expect(countCell(1).textContent).toBe('2×');
    heal();
    const before = api.asked('/file').length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(page()).not.toContain('These counts may be out of date.');
    expect(api.asked('/file')).toHaveLength(before + 1);
  });

  it('says the same of a refused refresh, with no Retry', async () => {
    const { alert } = await refreshed(() => ({ status: 404, body: { message: 'No such file.' } }));
    expect(alert).toHaveTextContent('No such file.');
    expect(page()).toContain('These counts may be out of date.');
    expect(countCell(1).textContent).toBe('2×');
    expect(within(alert).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  /** A file of the audit in `reads-complete`, whose unfiltered summary meets a failure until `heal`. */
  async function withoutCards(query: string, failure: () => Reply | Promise<Reply>) {
    let failing = true;
    const cards = `/api/rows/${ID}/coverage/${RUN}`;
    const frame = golden();
    const api = fromReads({ ...frame, responses: { ...frame.responses, summary: loadFrame('reads-complete').responses.summary } }, query, {
      answer: (url) => (failing && url === cards ? failure() : undefined)
    });
    const alert = await screen.findByRole('alert');
    await drawn();
    return { api, alert, cards, heal: () => void (failing = false) };
  }
  const choices = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name }).options.length;

  it.each([
    ['a JSON 500', () => ({ status: 500, body: { message: 'The cards broke.' } }), 'The cards broke.'],
    ['a rejected fetch', () => Promise.reject(new TypeError('Failed to fetch')), 'The board API is not reachable.']
  ] as [string, () => Reply | Promise<Reply>, string][])('says when the run’s agents meet %s, and Retry turns on the toggle the named one needs', async (_, failure, message) => {
    const { alert, heal } = await withoutCards('&agent=a-check-3', failure);
    expect(alert).toHaveTextContent(message);
    expect(hashParams()).not.toHaveProperty('verification');
    heal();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(hashParams()).toMatchObject({ agent: 'a-check-3', verification: '1' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('says why the filter boxes hold no other choice, and Retry, which asks for the unfiltered summary alone, brings them back', async () => {
    const { api, alert, cards, heal } = await withoutCards('&dim=security', () => Promise.reject(new TypeError('Failed to fetch')));
    expect(alert).toHaveTextContent('The board API is not reachable.');
    const few = [choices('Dimension'), choices('Shard / agent')];
    heal();
    const before = api.urls().length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    await waitFor(() => expect(choices('Dimension')).toBeGreaterThan(few[0]));
    expect(choices('Shard / agent')).toBeGreaterThan(few[1]);
    expect(api.urls().slice(before)).toEqual([cards]);
  });

  it('says when the selection’s reads cannot be read, not that there are none', async () => {
    const frame = golden();
    const pending = { ...frame.responses.file!, status: 'pending', code: 'ingest-pending', events: { items: [], total: 0, offset: 0, limit: 100 } };
    fromReads(frame, '&lo=2&hi=4', { answer: (url) => (url.includes('lo=2') ? ok(pending) : undefined) });
    const list = await screen.findByRole('region', { name: 'Reads of the selected lines' });
    await waitFor(() => expect(list).toHaveTextContent('These reads could not be read (ingest-pending).'));
    expect(list).not.toHaveTextContent('No read of these lines');
    expect(list).not.toHaveTextContent('0 reads');
    expect(within(list).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('source', () => {
  it('renders the code as text, under the commit of the run', async () => {
    fromReads(fileFrame([band(1, 2, 1)], 2, {}, '<script>window.pwned = 1</script>\n<img src=x onerror=alert(1)>\n'));
    await withSource();
    expect(code(1).textContent).toBe('<script>window.pwned = 1</script>');
    expect(scroller().querySelector('script, img')).toBeNull();
    expect(page()).toContain('code at commit 6fbdf34');
  });

  it.each([['Coverage', fromCoverage], ['Reads', fromReads]] as const)('names the commit the file’s answer carries, from %s', async (_, from) => {
    from(fileFrame([band(1, 2, 1)], 2, { commit: 'abcdef0123456789' }));
    await waitFor(() => expect(page()).toContain('code at commit abcdef0'));
  });

  it('says “the audited commit” when the answer names none', async () => {
    fromCoverage(fileFrame([band(1, 2, 1)], 2, { commit: null }));
    await waitFor(() => expect(page()).toContain('code at the audited commit'));
  });

  it('asks for no run’s detail to open a file from Coverage', async () => {
    const api = fromCoverage(loadFrame('file-selection'));
    await waitFor(() => expect(page()).toContain('code at commit 6fbdf34'));
    await withSource();
    expect(api.urls().filter((url) => /\/runs\//.test(url))).toEqual([]);
  });

  it.each([
    ['file-not-mounted', 'This repo is not mounted where the board runs, so its code cannot be shown.'],
    ['file-commit-missing', 'Commit 6fbdf34 is not in this repo any more, so its code cannot be shown.'],
    ['file-mismatch', 'The code at this commit is not what the auditors read, so it is not shown.'],
    ['file-too-large', 'This file is over 2 MB, so its code is not shown.'],
    ['file-binary', 'This file is not text, so its code is not shown.']
  ])('%s keeps counts and tints and says why', async (id, message) => {
    fromReads(loadFrame(id));
    await drawn();
    await waitFor(() => expect(page()).toContain(message));
    expect(countCell(1)).toHaveTextContent('3×');
    expect(countCell(1)).toHaveClass('cv-b2');
    expect(code(1).textContent).toBe('');
  });

  it('never asks for an unconfirmed version’s source', async () => {
    const api = fromReads(loadFrame('file-uncertain'));
    await drawn();
    expect(page()).toContain('No code for this file.');
    expect(page()).toContain('version not confirmed');
    expect(api.asked('/file/source')).toEqual([]);
  });

  it('drops the answer that arrives after leaving the file', async () => {
    let release!: (reply: Reply) => void;
    const late = new Promise<Reply>((resolve) => (release = resolve));
    const api = fromReads(golden(), '', { answer: (url) => (url.includes('/file/source') ? late : undefined) });
    await drawn();
    await waitFor(() => expect(api.asked('/file/source')).toHaveLength(1));
    const signal = api.fetchMock.mock.calls.find((c) => c[0].includes('/file/source'))![1]!.signal!;
    fireEvent.click(screen.getByRole('link', { name: '‹ Files' }));
    await screen.findByRole('region', { name: 'Files' });
    expect(signal.aborted).toBe(true);
    await act(async () => release(plain('late code\n')));
    expect(page()).not.toContain('late code');
  });

  it('asks again for code that failed to load when the tab becomes visible', async () => {
    let broken = true;
    const api = fromReads(golden(), '', { answer: (url) => (broken && url.includes('/file/source') ? { status: 500, body: { message: 'The code broke.' } } : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('The code broke.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(countCell(1).textContent).toBe('2×');
    broken = false;
    act(() => void fireEvent(document, new Event('visibilitychange')));
    await withSource();
    expect(api.asked('/file/source')).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('asks for the counts again when the tab comes back, and not for the code it already shows', async () => {
    const api = fromReads(golden());
    await withSource();
    act(() => void fireEvent(document, new Event('visibilitychange')));
    await waitFor(() => expect(api.asked('/file')).toHaveLength(2));
    expect(api.asked('/file/source')).toHaveLength(1);
    expect(code(1).textContent).toBe('code 1');
  });

  it('asks again for code that was not there yet when the tab comes back', async () => {
    let pending = true;
    const state = { ...loadFrame('file-not-mounted').responses.source, state: 'pending' };
    const api = fromReads(golden(), '', { answer: (url) => (pending && url.includes('/file/source') ? ok(state) : undefined) });
    await drawn();
    await waitFor(() => expect(api.asked('/file/source')).toHaveLength(1));
    pending = false;
    act(() => void fireEvent(document, new Event('visibilitychange')));
    await withSource();
    expect(api.asked('/file/source')).toHaveLength(2);
  });

  it('shows the server’s message with Retry when the database cannot answer', async () => {
    fromReads(golden(), '', { answer: (url) => (url.includes('/file?') ? { status: 503, body: { message: 'The database is busy.', code: 'busy' } } : undefined) });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(page()).toContain('The database is busy.');
  });
});

describe('while an audit waits to be ingested', () => {
  afterEach(() => jest.useRealTimers());

  it.each([['Coverage', fromCoverage], ['Reads', fromReads]] as const)('the file’s counts and the selected lines’ reads follow the summary’s evidence, from %s', async (_, from) => {
    jest.useFakeTimers();
    const frame = loadFrame('file-selection');
    const waiting = { runId: RUN, round: null, file: null, state: 'pending', code: null };
    let done = false;
    const api = from(frame, '&lo=2679&hi=2688', {
      answer: (url) => {
        const snapshot = done ? 's2' : 's1';
        const path = url.split('?')[0];
        if (path.endsWith('/file')) return ok({ ...frame.responses.file, snapshot });
        if (!path.endsWith('/current') && !path.endsWith(`/coverage/${RUN}`)) return undefined;
        const summary = path.endsWith('/current') ? frame.responses.current! : loadFrame('file-read').responses.summary!;
        return ok({ ...summary, snapshot, runs: { ...summary.runs, missing: done ? [] : [waiting] } });
      }
    });
    const asked = (selected: boolean) => api.asked('/file').filter((url) => url.includes('lo=') === selected);
    await act(() => jest.advanceTimersByTimeAsync(1000));
    expect([asked(false).length, asked(true).length]).toEqual([1, 1]);
    done = true;
    await act(() => jest.advanceTimersByTimeAsync(COVERAGE_REASK_MS * 20));
    expect([asked(false).length, asked(true).length]).toEqual([2, 2]);
  });
});

describe('the reader’s own copy', () => {
  const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
  const MINE = 'const a = 1;\n<b>not markup</b>\n';
  const PATH = 'server/src/coverage/ledger.ts';
  const NOT_MOUNTED = 'This repo is not mounted where the board runs, so its code cannot be shown.';
  const DIFFERS = 'Your copy differs from every confirmed version that was read, so it is not shown.';

  /** file-not-mounted with `read` as the bytes the auditors read. */
  function copyFrame(read: string | Uint8Array = MINE, id = 'file-not-mounted'): CoverageFrame {
    const frame = loadFrame(id);
    const file = { ...frame.responses.file!, path: PATH, version: sha(read), lines: 2 };
    return { ...frame, responses: { ...frame.responses, file } };
  }
  type Item = { path: string; version: string; fileKey: string };
  const answerOf = (items: Item[], over: object = {}) => ok({ status: 'ok', code: null, sort: 'path', items, total: items.length, offset: 0, limit: 250, ...over });
  const listing = (items: Item[], over: object = {}) => (url: string) => (url.split('?')[0].endsWith('/files') ? answerOf(items, over) : undefined);
  const lookups = (api: { asked(suffix: string): string[] }) =>
    api.asked('/files').map((url) => ({ run: url.split('/')[5], ...Object.fromEntries(new URLSearchParams(url.split('?')[1])) }) as Record<string, string>);
  const UNCHECKED = 'Your copy differs from the version shown here, so it is not shown.';
  const OTHER = '11111111-2222-3333-4444-555555555555:7';
  /** Every deep audit of the fixture: one more than current coverage adds up, and one newer than the page's own. */
  const ELEVEN = listed((JSON.parse(readFileSync(join(__dirname, 'fixtures', 'coverage-runs.json'), 'utf8')) as { runs: FrameRun[] }).runs);
  const deep = (runs: RunListItem[]) => runs.filter((r) => r.inCoverage);
  /** The files route as the server answers it: the versions of the audits in the `last` deep ones up to the run asked. */
  const audited = (runs: RunListItem[], held: Record<string, Item>) => (url: string) => {
    const [path, query = ''] = url.split('?');
    if (!path.endsWith('/files')) return undefined;
    const all = deep(runs).map((r) => r.runId);
    const upTo = all.slice(0, all.indexOf(path.split('/')[5]) + 1);
    return answerOf(upTo.slice(-Number(new URLSearchParams(query).get('last'))).flatMap((id) => (held[id] ? [held[id]] : [])));
  };
  const pickOther = async (content = 'older\n') => {
    await offered();
    give(fileOf(content));
  };
  const says = (words: string) => waitFor(() => expect(panel()).toContain(words));
  /** jsdom's File has no `arrayBuffer`. */
  const fileOf = (content: string | Uint8Array, name = 'secret-name.ts') => {
    const bytes = Buffer.from(content);
    return { name, size: bytes.length, arrayBuffer: jest.fn(async () => new Uint8Array(bytes).buffer) };
  };
  const give = (file: ReturnType<typeof fileOf>) => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  const panel = () => document.querySelector('.lx-nocode')?.textContent ?? null;
  const picker = () => screen.queryAllByRole('button', { name: /choose|pick/i })[0] ?? null;
  const offered = async () => {
    await drawn();
    await waitFor(() => expect(picker()).not.toBeNull());
  };
  const win = window as unknown as { isSecureContext?: boolean; showDirectoryPicker?: unknown };

  /** A folder whose every file is `file`, recording the walk. */
  function folderOf(file: ReturnType<typeof fileOf>) {
    const walk: string[] = [];
    const dir = (): object => ({
      getDirectoryHandle: async (name: string) => (walk.push(name), dir()),
      getFileHandle: async (name: string) => (walk.push(name), { getFile: async () => file })
    });
    return { walk, dir: dir() };
  }

  beforeEach(() => {
    win.isSecureContext = true;
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    Object.assign(globalThis, { TextDecoder });
  });
  afterEach(() => {
    delete win.isSecureContext;
    delete win.showDirectoryPicker;
  });

  it.each(['file-not-mounted', 'file-commit-missing', 'file-mismatch', 'file-too-large', 'file-binary'])('%s offers both pickers', async (id) => {
    win.showDirectoryPicker = jest.fn();
    fromReads(loadFrame(id));
    await offered();
    expect(screen.getByRole('button', { name: 'Choose the repo folder' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'pick the file' })).toBeInTheDocument();
    expect(panel()).toContain('or pick the file. It is read in this browser and compared with what the auditors read. Nothing is uploaded.');
  });

  it('says that the evidence of a removed version is gone, and why', async () => {
    const frame = copyFrame();
    fromReads({ ...frame, responses: { ...frame.responses, source: { state: 'removed' } } });
    await waitFor(() => expect(panel()).toBe('The evidence of this version was removed to save space, so its code is not shown.'));
  });

  it.each(['missing', 'pending', 'rejected', 'removed', 'unsupported-schema'] as const)('offers none for a %s version', async (state) => {
    const frame = copyFrame();
    fromReads({ ...frame, responses: { ...frame.responses, source: { state } } });
    await waitFor(() => expect(panel()).not.toBeNull());
    expect(picker()).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('offers none for an unconfirmed version', async () => {
    fromReads(loadFrame('file-uncertain'));
    await drawn();
    expect(panel()).toContain('No code for this file.');
    expect(picker()).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('offers none outside a secure context, only the line', async () => {
    win.isSecureContext = false;
    win.showDirectoryPicker = jest.fn();
    fromReads(loadFrame('file-insecure'));
    await drawn();
    await waitFor(() => expect(panel()).toBe(`${NOT_MOUNTED}Source preview needs localhost or HTTPS.`));
    expect(picker()).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('draws a matching file as text, and sends, stores and logs nothing of it', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => jest.spyOn(console, level));
    const stored = jest.spyOn(Storage.prototype, 'setItem');
    const api = fromReads(copyFrame());
    await offered();
    const hash = window.location.hash;
    const asked = api.urls().length;
    give(fileOf(MINE));
    await withSource();
    expect(code(2).textContent).toBe('<b>not markup</b>');
    expect(scroller().querySelector('b')).toBeNull();
    expect(panel()).toBeNull();
    expect(page()).toContain('code from your copy');
    expect(api.urls()).toHaveLength(asked);
    expect(window.location.hash).toBe(hash);
    expect(stored).not.toHaveBeenCalled();
    expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
    jest.restoreAllMocks();
  });

  describe('while the other versions are looked through', () => {
    const LOOKING = 'Your copy differs from this version. Looking for it among the other versions that were read…';
    /** The page with the lookup's answers in the test's hands. */
    const lookedUp = async (query = '') => {
      const answers: ((reply: Reply) => void)[] = [];
      const answer = (url: string) => (url.split('?')[0].endsWith('/files') ? new Promise<Reply>((resolve) => answers.push(resolve)) : undefined);
      const api = fromReads(copyFrame(), query, { answer });
      await pickOther();
      await says(LOOKING);
      /** Answers the plain list, then the one of reads outside every assignment. */
      const finish = async () => {
        for (let n = 0; n < 2; n++) {
          await waitFor(() => expect(answers.length).toBeGreaterThan(0));
          await act(async () => answers.shift()!(answerOf([])));
        }
      };
      return { api, answers, finish };
    };

    it('says so in the pickers’ place, then what came of it', async () => {
      const { finish } = await lookedUp();
      expect(picker()).toBeNull();
      expect(panel()).not.toContain(DIFFERS);
      await finish();
      await says(DIFFERS);
      expect(panel()).not.toContain(LOOKING);
      expect(screen.getByRole('button', { name: 'Choose another file' })).toHaveFocus();
    });

    it('says so ahead of what came of the last pick', async () => {
      const { answers, finish } = await lookedUp();
      await finish();
      await says(DIFFERS);
      give(fileOf('older still\n'));
      await says(LOOKING);
      expect(panel()).not.toContain(DIFFERS);
      expect(answers).toHaveLength(1);
    });

    it('stops saying so for a copy picked meanwhile', async () => {
      await lookedUp();
      give(fileOf(MINE));
      await withSource();
      expect(panel()).toBeNull();
      expect(page()).toContain('code from your copy');
    });

    it('stops saying so on another version of the file', async () => {
      const { answers } = await lookedUp();
      const next = copyFrame('const a = 2;\n');
      const served = global.fetch as unknown as jest.Mock;
      const before = served.getMockImplementation()!;
      served.mockImplementation((url: string, init: unknown) =>
        url.split('?')[0].endsWith('/file') ? respond(ok(next.responses.file)) : before(url, init));
      await act(async () => void (window.location.hash = `${window.location.hash}&attempts=1`));
      await waitFor(() => expect(picker()).not.toBeNull());
      expect(panel()).not.toContain(LOOKING);
      await act(async () => answers.shift()!(answerOf([])));
      expect(panel()).not.toContain('Your copy');
    });
  });

  it('asks for the path’s versions only after a mismatch, by the server’s path alone', async () => {
    const api = fromReads(copyFrame(), '', { answer: listing([]) });
    await offered();
    expect(api.asked('/files')).toEqual([]);
    give(fileOf('other bytes\n'));
    await waitFor(() => expect(panel()).toContain(DIFFERS));
    const [url, outside] = api.asked('/files');
    expect(url.split('?')[0]).toBe(`/api/rows/${ID}/coverage/${RUN}/files`);
    expect(api.asked('/files')).toHaveLength(2);
    const query = { q: PATH, versions: 'all', last: '10', sort: 'path', limit: '250' };
    expect(Object.fromEntries(new URLSearchParams(url.split('?')[1]))).toEqual(query);
    expect(Object.fromEntries(new URLSearchParams(outside.split('?')[1]))).toEqual({ ...query, signal: 'outside_assignment' });
    expect(api.urls().join()).not.toContain(sha('other bytes\n'));
    expect(api.urls().join()).not.toContain('secret-name');
    expect(code(1).textContent).toBe('');
    expect(screen.getByRole('button', { name: 'Choose another file' })).toBeInTheDocument();
  });

  it('looks from the newest audit, and finds a version of one in the middle', async () => {
    const middle = deep(ELEVEN)[5].runId;
    const api = fromReads(copyFrame(), '', { runs: ELEVEN, answer: audited(ELEVEN, { [middle]: { path: PATH, version: sha('older\n'), fileKey: OTHER } }) });
    await pickOther();
    expect(await screen.findByRole('link', { name: /Open version/ })).toHaveAttribute('href', `#/r/${ID}/coverage/file?v=${encodeURIComponent(OTHER)}`);
    expect(lookups(api)).toEqual([expect.objectContaining({ run: deep(ELEVEN)[10].runId, last: '10' })]);
    expect(deep(ELEVEN)[10].runId > RUN).toBe(true);
  });

  it('looks from the newest audit coverage joins, not from a newer deep one of another scope, which does not count as one left unseen', async () => {
    const newest = deep(ELEVEN)[10].runId;
    const runs = ELEVEN.map((r) => (r.runId === newest ? { ...r, inCoverage: false } : r));
    const api = fromReads(copyFrame(), '', { runs, answer: audited(runs, {}) });
    await pickOther();
    await says(DIFFERS);
    expect(new Set(lookups(api).map((q) => q.run))).toEqual(new Set([RUN]));
  });

  it('finds a version no dimension was given, which only its signal lists', async () => {
    const held = { path: PATH, version: sha('older\n'), fileKey: OTHER };
    fromReads(copyFrame(), '', { answer: (url) => (url.includes('/files?') ? answerOf(url.includes('signal=outside_assignment') ? [held] : []) : undefined) });
    await pickOther();
    expect(await screen.findByRole('link', { name: /Open version/ })).toHaveAttribute('href', `#/r/${ID}/coverage/file?v=${encodeURIComponent(OTHER)}`);
  });

  it('never offers a version that only an audit outside Coverage’s window holds, nor says it differs from all', async () => {
    fromReads(copyFrame(), '', { runs: ELEVEN, answer: audited(ELEVEN, { [deep(ELEVEN)[0].runId]: { path: PATH, version: sha('older\n'), fileKey: OTHER } }) });
    await pickOther();
    await says(UNCHECKED);
    expect(screen.queryByRole('link', { name: /Open version/ })).toBeNull();
  });

  it('reads the list on to the path, past a first page of other paths', async () => {
    const nested = { path: `a/${PATH}`, version: sha('older\n'), fileKey: `${EVIDENCE}:9` };
    const mine = { path: PATH, version: sha('older\n'), fileKey: OTHER };
    const api = fromReads(copyFrame(), '', {
      answer: (url) => (url.includes('/files?') ? answerOf([url.includes('offset=1') ? mine : nested], { total: 2 }) : undefined)
    });
    await pickOther();
    await screen.findByRole('link', { name: /Open version/ });
    expect(lookups(api).map((q) => q.offset)).toEqual([undefined, '1']);
  });

  it.each([
    ['the whole list holds no such version', [{ path: `a/${PATH}` }], 1, DIFFERS, 2],
    ['the list has passed the path', [{ path: `vendor/${PATH}` }], 900, DIFFERS, 2],
    ['the list stops short of its total', [], 900, UNCHECKED, 1]
  ])('says what it knows when %s', async (_, items, total, words, asked) => {
    const api = fromReads(copyFrame(), '', { answer: listing(items.map((i) => ({ ...i, version: sha('x'), fileKey: OTHER })), { total }) });
    await pickOther();
    await says(words);
    expect(api.asked('/files')).toHaveLength(asked);
  });

  it.each(['missing', 'pending', 'rejected', 'removed', 'unsupported-schema'])('claims nothing about versions from a %s answer', async (status) => {
    fromReads(copyFrame(), '', { answer: listing([], { status }) });
    await pickOther();
    await says(UNCHECKED);
  });

  /** A files answer that is `partial`, and the summary of the range asked, which names the audits without evidence. */
  const partly = (items: Item[], missing: object[]) => (url: string) => {
    if (url.includes('/files?')) return answerOf(items, { status: 'partial' });
    return url.includes('?versions=all&last=') ? ok({ status: 'partial', code: null, runs: { included: [RUN], missing } }) : undefined;
  };
  const LOST = { runId: '20261216T081000-b81c2e0', round: null, file: null, state: 'missing', code: null };

  it.each([
    ['an audit of the range has no evidence', [LOST], UNCHECKED],
    ['only a shard of one has no transcript', [], DIFFERS]
  ])('says what it knows when %s', async (_, missing, words) => {
    const api = fromReads(copyFrame(), '', { answer: partly([], missing) });
    await pickOther();
    await says(words);
    expect(api.urls()).toContain(`/api/rows/${ID}/coverage/${RUN}?versions=all&last=10`);
  });

  it('offers a version the audits with evidence hold, whatever the others lack', async () => {
    fromReads(copyFrame(), '', { answer: partly([{ path: PATH, version: sha('older\n'), fileKey: OTHER }], [LOST]) });
    await pickOther();
    expect(await screen.findByRole('link', { name: /Open version/ })).toBeInTheDocument();
  });

  it('gives the source 60 s, each other coverage request of the page and of the version lookup 30 s, and every other request 15 s', async () => {
    const timers = jest.spyOn(globalThis, 'setTimeout');
    const api = fromReads(copyFrame(), '', { answer: partly([], []) });
    await pickOther();
    await says(DIFFERS);
    const budgets = (ms: number) => timers.mock.calls.filter(([, delay]) => delay === ms).length;
    const coverage = api.urls().filter((url) => url.includes('/coverage/'));
    expect(coverage.map((url) => url.split('?')[0].split('/').pop())).toEqual(expect.arrayContaining(['file', 'source', 'files', RUN]));
    const sources = api.asked('/source').length;
    expect(sources).toBeGreaterThan(0);
    expect([budgets(60_000), budgets(30_000), budgets(15_000)]).toEqual([sources, coverage.length - sources, api.urls().length - coverage.length]);
    timers.mockRestore();
  });

  it('asks once more for the audits that fit the row limit, and does not claim to have seen all', async () => {
    const tooLarge = { rows: 3, limit: 2, runs: 10, fit: 3 };
    const answer = (items: Item[]) => (url: string) =>
      !url.includes('/files?') ? undefined : url.includes('last=10') ? answerOf([], { status: 'range-too-large', tooLarge }) : answerOf(items);
    const found = fromReads(copyFrame(), '', { answer: answer([{ path: PATH, version: sha('older\n'), fileKey: OTHER }]) });
    await pickOther();
    await screen.findByRole('link', { name: /Open version/ });
    expect(lookups(found).map((q) => q.last)).toEqual(['10', '3']);
    cleanup();
    const none = fromReads(copyFrame(), '', { answer: answer([]) });
    await pickOther();
    await says(UNCHECKED);
    expect(lookups(none).map((q) => [q.last, q.signal])).toEqual([['10', undefined], ['3', undefined], ['3', 'outside_assignment']]);
  });

  it('asks no more when no audit fits the row limit', async () => {
    const tooLarge = { rows: 3, limit: 2, runs: 10, fit: 0 };
    const api = fromReads(copyFrame(), '', { answer: listing([], { status: 'range-too-large', tooLarge }) });
    await pickOther();
    await says(UNCHECKED);
    expect(api.asked('/files')).toHaveLength(1);
  });

  it('asks no further page and changes nothing when the reader has moved on', async () => {
    let release!: (reply: Reply) => void;
    const late = new Promise<Reply>((resolve) => (release = resolve));
    const api = fromReads(copyFrame(), '', { answer: (url) => (url.includes('/files?') ? late : undefined) });
    await pickOther();
    await waitFor(() => expect(api.asked('/files')).toHaveLength(1));
    await act(async () => {
      window.location.hash = `#/r/${ID}/run/${RUN}/reads/file?v=${encodeURIComponent(`${EVIDENCE}:2`)}`;
    });
    await offered();
    const before = panel();
    await act(async () => release(answerOf([{ path: `a/${PATH}`, version: sha('x'), fileKey: OTHER }], { total: 2 })));
    expect(api.asked('/files')).toHaveLength(1);
    expect(panel()).toBe(before);
  });

  it('keeps the newer pick when an older one’s lookup answers late', async () => {
    let release!: (reply: Reply) => void;
    const late = new Promise<Reply>((resolve) => (release = resolve));
    const api = fromReads(copyFrame(), '', { answer: (url) => (url.includes('/files?') ? late : undefined) });
    await pickOther();
    await waitFor(() => expect(api.asked('/files')).toHaveLength(1));
    give(fileOf(MINE));
    await withSource();
    await act(async () => release(answerOf([{ path: PATH, version: sha('older\n'), fileKey: OTHER }])));
    expect(panel()).toBeNull();
    expect(code(1).textContent).toBe('const a = 1;');
  });

  it('opens the other version from Coverage', async () => {
    const api = fromCoverage(copyFrame(), '', { answer: listing([{ path: PATH, version: sha('older\n'), fileKey: OTHER }]) });
    await pickOther();
    fireEvent.click(await screen.findByRole('link', { name: `Open version ${sha('older\n').slice(0, 7)}` }));
    const asked = `/api/rows/${ID}/coverage/current/file/source?file=${encodeURIComponent(OTHER)}`;
    await waitFor(() => expect(api.urls()).toContain(asked));
    expect(window.location.hash).toBe(`#/r/${ID}/coverage/file?v=${encodeURIComponent(OTHER)}`);
  });

  it('keeps the earlier result when a later picker is cancelled', async () => {
    const open = jest.fn().mockResolvedValueOnce(folderOf(fileOf('older\n')).dir).mockRejectedValue(new DOMException('cancelled', 'AbortError'));
    win.showDirectoryPicker = open;
    fromReads(copyFrame(), '', { answer: listing([]) });
    await offered();
    press('Choose the repo folder');
    await says(DIFFERS);
    const before = panel();
    await act(async () => press('Choose another folder'));
    expect(open).toHaveBeenCalledTimes(2);
    expect(panel()).toBe(before);
  });

  it('ignores a click while the folder dialog is open', async () => {
    let cancel!: (e: Error) => void;
    const open = jest.fn(() => new Promise((_, reject) => (cancel = reject)));
    win.showDirectoryPicker = open;
    fromReads(copyFrame());
    await offered();
    const before = panel();
    press('Choose the repo folder');
    press('Choose the repo folder');
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => cancel(new DOMException('cancelled', 'AbortError')));
    expect(panel()).toBe(before);
    press('Choose the repo folder');
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('moves the focus to what a result offers, and to the lines after a match', async () => {
    fromReads(copyFrame(), '', { answer: listing([{ path: PATH, version: sha('older\n'), fileKey: OTHER }]) });
    await pickOther('nothing\n');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose another file' })).toHaveFocus());
    give(fileOf('older\n'));
    await waitFor(() => expect(screen.getByRole('link', { name: /Open version/ })).toHaveFocus());
    give(fileOf(MINE));
    await waitFor(() => expect(scroller()).toHaveFocus());
  });

  it('offers the other version that holds the bytes, on Coverage for one of another audit', async () => {
    const theirs = 'older\n';
    const other = OTHER;
    fromReads(copyFrame(), '', {
      answer: listing([{ path: `vendor/${PATH}`, version: sha(theirs), fileKey: `${EVIDENCE}:9` }, { path: PATH, version: sha(theirs), fileKey: other }])
    });
    await offered();
    give(fileOf(theirs));
    const link = await screen.findByRole('link', { name: `Open version ${sha(theirs).slice(0, 7)}` });
    expect(link).toHaveAttribute('href', `#/r/${ID}/coverage/file?v=${encodeURIComponent(other)}`);
    expect(panel()).toBe(`${NOT_MOUNTED}Your copy is another version of this file that was also read.Open version ${sha(theirs).slice(0, 7)}`);
    expect(code(1).textContent).toBe('');
  });

  it('does not take the same bytes at another path for a version of this one', async () => {
    fromReads(copyFrame(), '', { answer: listing([{ path: `vendor/${PATH}`, version: sha('older\n'), fileKey: `${EVIDENCE}:9` }]) });
    await offered();
    give(fileOf('older\n'));
    await waitFor(() => expect(panel()).toContain(DIFFERS));
    expect(screen.queryByRole('link', { name: /Open version/ })).toBeNull();
  });

  it('claims no more than it knows when the versions cannot be asked', async () => {
    fromReads(copyFrame(), '', { answer: (url) => (url.includes('/files?') ? { status: 503, body: { message: 'busy', code: 'busy' } } : undefined) });
    await offered();
    give(fileOf('older\n'));
    await waitFor(() => expect(panel()).toContain('Your copy differs from the version shown here, so it is not shown.'));
  });

  it('refuses a file over the limit without reading it', async () => {
    fromReads(copyFrame());
    await offered();
    const big = { ...fileOf(MINE), size: 2 * 1024 * 1024 + 1 };
    give(big);
    await waitFor(() => expect(panel()).toContain('Your copy is over 2 MB, so it is not shown.'));
    expect(big.arrayBuffer).not.toHaveBeenCalled();
  });

  it('refuses a matching file that is not text', async () => {
    const bytes = new Uint8Array([0x61, 0x00]);
    fromReads(copyFrame(bytes));
    await offered();
    give(fileOf(bytes));
    await waitFor(() => expect(panel()).toContain('Your copy is not text, so it is not shown.'));
    expect(code(1).textContent).toBe('');
  });

  it('walks the picked folder, asked for read access only', async () => {
    const { walk, dir } = folderOf(fileOf(MINE));
    const open = jest.fn().mockResolvedValue(dir);
    win.showDirectoryPicker = open;
    fromReads(copyFrame());
    await offered();
    press('Choose the repo folder');
    await withSource();
    expect(open).toHaveBeenCalledWith({ mode: 'read' });
    expect(walk).toEqual(['server', 'src', 'coverage', 'ledger.ts']);
  });

  it('says when the folder does not hold the file', async () => {
    const dir = { getDirectoryHandle: async () => Promise.reject(new DOMException('no', 'NotFoundError')) };
    win.showDirectoryPicker = jest.fn().mockResolvedValue(dir);
    fromReads(copyFrame());
    await offered();
    press('Choose the repo folder');
    await waitFor(() => expect(panel()).toContain('That folder does not hold this file.'));
    expect(screen.getByRole('button', { name: 'Choose another folder' })).toBeInTheDocument();
  });

  it('changes nothing when the folder picker is cancelled', async () => {
    const open = jest.fn().mockRejectedValue(new DOMException('cancelled', 'AbortError'));
    win.showDirectoryPicker = open;
    fromReads(copyFrame());
    await offered();
    const before = panel();
    await act(async () => press('Choose the repo folder'));
    expect(open).toHaveBeenCalled();
    expect(panel()).toBe(before);
  });

  it('has only the file picker where there is no folder picker', async () => {
    fromReads(copyFrame());
    await offered();
    expect(screen.queryByRole('button', { name: 'Choose the repo folder' })).toBeNull();
    const click = jest.spyOn(document.querySelector<HTMLInputElement>('input[type="file"]')!, 'click');
    press('Pick the file');
    expect(click).toHaveBeenCalled();
  });

  it('reads nothing from a folder picked after the reader left the file', async () => {
    let choose!: (dir: object) => void;
    win.showDirectoryPicker = jest.fn(() => new Promise<object>((resolve) => (choose = resolve)));
    fromReads(copyFrame());
    await offered();
    press('Choose the repo folder');
    fireEvent.click(screen.getByRole('link', { name: '‹ Files' }));
    await screen.findByRole('region', { name: 'Files' });
    const { walk, dir } = folderOf(fileOf(MINE));
    await act(async () => choose(dir));
    expect(walk).toEqual([]);
  });

  it('draws nothing from a pick that finishes after the reader moved to another version', async () => {
    let release!: (bytes: ArrayBuffer) => void;
    const slow = { ...fileOf(MINE), arrayBuffer: jest.fn(() => new Promise<ArrayBuffer>((resolve) => (release = resolve))) };
    const api = fromReads(copyFrame());
    await offered();
    give(slow);
    await act(async () => {
      window.location.hash = `#/r/${ID}/run/${RUN}/reads/file?v=${encodeURIComponent(`${EVIDENCE}:2`)}`;
    });
    await offered();
    await act(async () => release(new Uint8Array(Buffer.from(MINE)).buffer));
    expect(code(1).textContent).toBe('');
    expect(panel()).toContain(NOT_MOUNTED);
    expect(api.asked('/files')).toEqual([]);
  });
});

describe('the rail and the jumps', () => {
  it('takes never-read over any count, else the highest, and unknown only when nothing is known', () => {
    const rows = railBuckets([band(1, 1, 4), band(2, 2, 0), band(3, 3, 1), band(4, 4, 4), band(5, 5, null), band(6, 6, 1), band(7, 8, null)], 8, 4);
    expect(rows).toEqual([{ bucket: '0', rows: 1 }, { bucket: '4-9', rows: 1 }, { bucket: '1', rows: 1 }, { bucket: 'unknown', rows: 1 }]);
  });

  it('scrolls to the line clicked on the rail', async () => {
    fromReads(fileFrame([band(1, 4000, 1)], 4000));
    await drawn();
    const rail = screen.getByRole('slider', { name: 'The whole file' });
    rail.getBoundingClientRect = () => ({ top: 100, height: 400 }) as DOMRect;
    fireEvent.click(rail, { clientY: 300 });
    expect(lineEl(2001)).not.toBeNull();
    fireEvent.keyDown(rail, { key: 'End' });
    expect(lineEl(4000)).not.toBeNull();
  });

  it('moves by the keys from the first line in view, a line or a whole view at a time', async () => {
    fromReads(fileFrame([band(1, 4000, 1)], 4000));
    await drawn();
    const rail = screen.getByRole('slider', { name: 'The whole file' });
    const at = (key: string) => {
      fireEvent.keyDown(rail, { key });
      return [scroller().scrollTop / 20 + 1, Number(rail.getAttribute('aria-valuenow'))];
    };
    // 600 px hold 30 lines.
    expect(['ArrowUp', 'ArrowDown', 'ArrowDown', 'PageDown', 'PageDown', 'PageUp', 'ArrowUp', 'Home'].map((key) => at(key)[0])).toEqual([1, 2, 3, 33, 63, 33, 32, 1]);
    expect(at('End')).toEqual([3971, 3971]);
    expect(at('ArrowDown')).toEqual([3971, 3971]);
    expect(at('PageUp')).toEqual([3941, 3941]);
  });

  it('jumps between unread stretches, skipping unknown lines, and to the next re-read one', async () => {
    fromReads(fileFrame([band(1, 10, 1), band(11, 20, null), band(21, 25, 0), band(26, 30, 2), band(31, 40, 0), band(41, 60, 1)], 60, {
      evidence: { state: 'partial', missingShards: [{ runId: RUN, dim: 'bugs', shard: 3 }], missingRuns: [] }
    }));
    await drawn();
    press('↓ unread');
    expect(activeLine()).toBe('21');
    press('↓ unread');
    expect(activeLine()).toBe('31');
    press('↑ unread');
    expect(activeLine()).toBe('21');
    press('↓ re-read');
    expect(activeLine()).toBe('26');
    await waitFor(() => expect(hashParams().line).toBe('26'));
  });

  const jump = (name: string) => screen.getByRole('button', { name });

  it('greys a jump the whole file has nowhere to go to: unknown lines are not unread', async () => {
    fromReads(fileFrame([band(1, 10, 2), band(11, 20, null), band(21, 40, 3)], 40, {
      evidence: { state: 'partial', missingShards: [{ runId: RUN, dim: 'bugs', shard: 3 }], missingRuns: [] }
    }));
    await drawn();
    expect(jump('↑ unread')).toBeDisabled();
    expect(jump('↓ unread')).toBeDisabled();
    expect(jump('↓ re-read')).toBeEnabled();
  });

  it('greys “↓ re-read” when no line was read again, and keeps a jump with a target behind the cursor', async () => {
    fromReads(fileFrame([band(1, 10, 0), band(11, 40, 1)], 40));
    await drawn();
    expect(jump('↓ re-read')).toBeDisabled();
    // The one unread stretch starts at line 1, so “↓” has nothing ahead from there: the whole file decides, not the place.
    expect(jump('↓ unread')).toBeEnabled();
    expect(jump('↑ unread')).toBeEnabled();
  });

  it('reads “Go to line”', () => {
    expect(parseGoTo('500', 4000)).toEqual({ lo: 500, hi: 500 });
    expect(parseGoTo(' 500 - 620 ', 4000)).toEqual({ lo: 500, hi: 620 });
    expect(parseGoTo('620-500', 4000)).toEqual({ lo: 500, hi: 620 });
    expect(parseGoTo('9000', 4000)).toEqual({ lo: 4000, hi: 4000 });
    for (const bad of ['', 'abc', '0', '-5', '5-', '5-6-7', '1.5']) expect(parseGoTo(bad, 4000)).toBeNull();
  });
});

describe('selection', () => {
  const events: FileEvent[] = [
    { runId: '20261216T081000-b81c2e0', agentId: 'a-security-1', toolId: 't1', reader: 'security · 1', role: 'auditor', dim: 'security', shard: 1, attempt: 1, toolKind: 'read', outcome: 'ok', confidence: 'observed', lo: 2400, hi: 2698, reason: 'listed', timestamp: null },
    { runId: RUN, agentId: 'a-bugs-2', toolId: 't2', reader: 'bugs · 2', role: 'skeptic', dim: 'bugs', shard: 2, attempt: 1, toolKind: 'read', outcome: 'ok', confidence: 'inferred', lo: 2679, hi: 2684, reason: null, timestamp: null }
  ];
  const listed = () => screen.findByRole('region', { name: 'Reads of the selected lines' });
  const selected = () => [...scroller().querySelectorAll('.lx-row.sel')].map((el) => Number(el.getAttribute('data-line')));

  it('asks for events on a selection only, and lists them in the server’s order', async () => {
    const frame = fileFrame([band(1, 4000, 1)], 4000);
    frame.responses.file!.events = { items: events, total: 2, offset: 0, limit: 100 };
    const api = fromReads(frame);
    await drawn();
    expect(screen.queryByRole('region', { name: 'Reads of the selected lines' })).not.toBeInTheDocument();
    goTo('2688-2679');
    const list = await listed();
    await waitFor(() => expect(within(list).getAllByRole('row')).toHaveLength(3));
    expect(api.asked('/file').at(-1)).toBe(`/api/rows/${ID}/coverage/${RUN}/file?file=${V}&lo=2679&hi=2688`);
    expect(list).toHaveTextContent('Reads of lines 2,679–2,688');
    expect(list).toHaveTextContent('2 reads');
    const cells = within(list).getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell').map((c) => c.textContent));
    expect(cells[0]).toEqual(['security · 1', 'auditor', '2,400–2,698', 'observed', expect.stringMatching(/^Wed 16 Dec · \d\d:10$/), 'assigned · never credited: under half read']);
    expect(cells[1].slice(0, 4)).toEqual(['bugs · 2', 'skeptic', '2,679–2,684', 'inferred']);
    expect(cells[1][5]).toBe('–');
    // The bands on screen stay while the selection's reads are asked for.
    expect(countCell(2679)).toHaveTextContent('1×');
    press('Clear selection');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Reads of the selected lines' })).not.toBeInTheDocument());
    // The panel closes ahead of the address, which is written a few times a second at most.
    await waitFor(() => expect(hashParams().lo).toBeUndefined());
  });

  it('counts one read in the singular, and says an auditor was not assigned the file', async () => {
    const frame = fileFrame([band(1, 10, 1)], 10);
    frame.responses.file!.events = { items: [{ ...events[0], reason: null }], total: 1, offset: 0, limit: 100 };
    fromReads(frame);
    await drawn();
    goTo('5');
    const list = await listed();
    await waitFor(() => expect(within(list).getAllByRole('row')).toHaveLength(2));
    expect(list).toHaveTextContent(/1 read(?!s)/);
    expect(within(list).getAllByRole('cell')[5]).toHaveTextContent('not assigned to this shard');
  });

  it('“Go to line” scrolls and selects, and ignores what it cannot read', async () => {
    fromReads(fileFrame([band(1, 4000, 1)], 4000));
    await drawn();
    goTo('500');
    await waitFor(() => expect(hashParams()).toMatchObject({ line: '500', lo: '500', hi: '500' }));
    expect(selected()).toEqual([500]);
    goTo('nonsense');
    expect(selected()).toEqual([500]);
    goTo('9999');
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '4000', hi: '4000' }));
    expect(lineEl(4000)).not.toBeNull();
  });

  it('selects by dragging over line numbers and by Shift-click', async () => {
    fromReads(golden());
    await drawn();
    fireEvent.mouseDown(gutter(3));
    fireEvent.mouseOver(gutter(6));
    fireEvent.mouseUp(window);
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '3', hi: '6' }));
    expect(selected()).toEqual([3, 4, 5, 6]);
    fireEvent.mouseDown(gutter(9));
    fireEvent.mouseUp(window);
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '9', hi: '9' }));
    fireEvent.mouseDown(gutter(7), { shiftKey: true });
    fireEvent.mouseUp(window);
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '7', hi: '9' }));
  });

  it('starts anew after Escape, as after “Clear selection”', async () => {
    fromReads(golden());
    await drawn();
    fireEvent.mouseDown(gutter(10));
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(gutter(20), { shiftKey: true });
    fireEvent.mouseUp(window);
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '10', hi: '20' }));
    fireEvent.keyDown(scroller(), { key: 'Escape' });
    await waitFor(() => expect(hashParams().lo).toBeUndefined());
    fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    await waitFor(() => expect(hashParams()).toMatchObject({ lo: '20', hi: '21' }));
  });

  describe('where Shift starts from', () => {
    const shiftDown = () => fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    const shiftClick = (n: number) => {
      fireEvent.mouseDown(gutter(n), { shiftKey: true });
      fireEvent.mouseUp(window);
    };
    const selects = (lo: number, hi: number) => waitFor(() => expect(hashParams()).toMatchObject({ lo: `${lo}`, hi: `${hi}` }));
    /** 200 lines, all read but line 100. */
    const oneUnread = async (query = '') => {
      fromReads(fileFrame([band(1, 99, 1), band(100, 100, 0), band(101, 200, 1)], 200), query);
      await drawn();
    };

    it.each<[string, () => void, number]>([['Shift+ArrowDown', shiftDown, 101], ['a Shift-click', () => shiftClick(105), 105]])(
      'is the line a jump went to, for %s',
      async (_, extend, hi) => {
        await oneUnread();
        fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
        press('↓ unread');
        expect(activeLine()).toBe('100');
        extend();
        await selects(100, hi);
      }
    );

    it('is the first line shown when the active one was scrolled away', async () => {
      await oneUnread();
      fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
      scroller().scrollTop = 2000;
      fireEvent.scroll(scroller());
      shiftDown();
      await selects(101, 101);
      shiftDown();
      await selects(101, 102);
    });

    it('is still the selection’s own after a jump, a plain arrow and a scroll', async () => {
      await oneUnread();
      goTo('10-12');
      press('↓ unread');
      expect(selected()).toEqual([]);
      shiftDown();
      await selects(10, 101);
      fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
      shiftClick(110);
      await selects(10, 110);
    });

    it('is the clicked line itself after Escape, and the active one after a key', async () => {
      await oneUnread();
      goTo('10-12');
      fireEvent.keyDown(scroller(), { key: 'Escape' });
      shiftClick(20);
      await selects(20, 20);
      fireEvent.keyDown(scroller(), { key: 'Escape' });
      fireEvent.keyDown(scroller(), { key: 'ArrowDown' });
      shiftClick(25);
      await selects(21, 25);
    });

    it('is still the clicked line itself when a filter changes after Escape', async () => {
      await oneUnread();
      goTo('10-12');
      fireEvent.keyDown(scroller(), { key: 'Escape' });
      await waitFor(() => expect(hashParams().lo).toBeUndefined());
      fireEvent.click(screen.getByRole('checkbox', { name: '+ retries' }));
      await waitFor(() => expect(hashParams()).toMatchObject({ attempts: '1', line: '10' }));
      await waitFor(() => expect(screen.getByRole('checkbox', { name: '+ retries' })).toBeChecked());
      shiftClick(20);
      await selects(20, 20);
    });

    it('is the active line again once the address moved it after Escape', async () => {
      await oneUnread();
      goTo('10-12');
      fireEvent.keyDown(scroller(), { key: 'Escape' });
      await waitFor(() => expect(hashParams().lo).toBeUndefined());
      act(() => void (window.location.hash = window.location.hash.replace('line=10', 'line=15')));
      await waitFor(() => expect(activeLine()).toBe('15'));
      shiftClick(20);
      await selects(15, 20);
    });

    it('is not the start of a cleared selection when the address names one that ends there', async () => {
      await oneUnread();
      goTo('10-20');
      fireEvent.keyDown(scroller(), { key: 'Escape' });
      await waitFor(() => expect(hashParams().lo).toBeUndefined());
      act(() => void (window.location.hash = `${window.location.hash}&lo=5&hi=10`));
      await waitFor(() => expect(selected()).toEqual([5, 6, 7, 8, 9, 10]));
      shiftClick(30);
      await selects(5, 30);
    });

    it('stays a drag’s own when Escape clears the selection before it', async () => {
      await oneUnread();
      goTo('3-4');
      fireEvent.mouseDown(gutter(10));
      fireEvent.keyDown(scroller(), { key: 'Escape' });
      fireEvent.mouseOver(gutter(14));
      fireEvent.mouseUp(window);
      await selects(10, 14);
    });

    it('is the start of a selection the address was given from outside', async () => {
      await oneUnread('&line=3');
      act(() => void (window.location.hash = `${window.location.hash.replace('line=3', 'line=20')}&lo=18&hi=20`));
      await waitFor(() => expect(selected()).toEqual([18, 19, 20]));
      shiftDown();
      await selects(18, 21);
    });
  });

  it('opens on the address’s selection, scrolled to it', async () => {
    fromCoverage(loadFrame('file-selection'), '&lo=2679&hi=2688');
    await drawn(2679);
    expect(selected()).toEqual([2679, 2680, 2681, 2682, 2683, 2684, 2685, 2686, 2687, 2688]);
    expect(await listed()).toHaveTextContent('7 reads');
  });

  it('pages the events', async () => {
    const frame = fileFrame([band(1, 10, 1)], 10);
    const one = { ...frame.responses.file!, events: { items: events.slice(0, 1), total: 2, offset: 0, limit: 1 } };
    const two = { ...frame.responses.file!, events: { items: events.slice(1), total: 2, offset: 1, limit: 1 } };
    fromReads(frame, '&lo=2&hi=4', { answer: (url) => (url.includes('lo=2') && url.includes('/file?') ? ok(url.includes('offset=1') ? two : one) : undefined) });
    const list = await listed();
    fireEvent.click(await within(list).findByRole('button', { name: 'Show 1 more' }));
    await waitFor(() => expect(within(list).getAllByRole('row')).toHaveLength(3));
    expect(within(list).queryByRole('button', { name: /Show/ })).not.toBeInTheDocument();
  });
});

describe('a held arrow key', () => {
  const REPEAT_MS = 33;
  const box = () => (screen.getByRole('textbox', { name: 'Go to line' }) as HTMLInputElement).value;
  // jsdom queues `hashchange` on Node's own timers, which the fake clock does not move: each step gives it a real task to arrive in.
  const realTimeout = setTimeout;
  const pass = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
      await new Promise((resolve) => realTimeout(resolve, 0));
    });

  /** The page on line 1 of a long file, with the clock in the test's hands. */
  async function onLineOne() {
    const api = fromReads(fileFrame([band(1, 4000, 1)], 4000), '&line=1');
    await withSource();
    jest.useFakeTimers();
    return api;
  }
  /** Sends `times` repeats, and gives the active line and the address after each repeat and after each wait between two. */
  async function hold(times: number, init: { key: string; shiftKey?: boolean }) {
    const lines: number[] = [];
    const addresses = new Set<string>();
    const look = () => {
      lines.push(Number(activeLine()));
      addresses.add(window.location.hash);
    };
    for (let n = 0; n < times; n++) {
      if (n > 0) {
        await pass(REPEAT_MS);
        look();
      }
      fireEvent.keyDown(scroller(), init);
      look();
    }
    return { lines, addresses };
  }
  const neverBack = (lines: number[]) => expect(lines).toEqual([...lines].sort((a, b) => a - b));

  afterEach(() => jest.useRealTimers());

  it('moves the active line by every repeat of ArrowDown, and the address a few times a second', async () => {
    await onLineOne();
    const { lines, addresses } = await hold(60, { key: 'ArrowDown' });
    expect(activeLine()).toBe('61');
    neverBack(lines);
    // 59 waits of 33 ms are just under 2 s, at 5 a second.
    expect(addresses.size).toBeLessThanOrEqual(11);
    await pass(200);
    expect(hashParams().line).toBe('61');
    expect(activeLine()).toBe('61');
  });

  it('grows the selection by every repeat of Shift+ArrowDown, before the address has caught up', async () => {
    await onLineOne();
    const { lines } = await hold(60, { key: 'ArrowDown', shiftKey: true });
    expect(box()).toBe('1-61');
    const rows = [...scroller().querySelectorAll('[data-line]')];
    expect(rows.filter((r) => r.classList.contains('sel')).map((r) => r.getAttribute('data-line')))
      .toEqual(rows.map((r) => r.getAttribute('data-line')).filter((n) => Number(n) <= 61));
    expect(Number(hashParams().hi)).toBeLessThan(61);
    neverBack(lines);
    await pass(200);
    expect(hashParams()).toMatchObject({ line: '61', lo: '1', hi: '61' });
    expect(box()).toBe('1-61');
    expect(activeLine()).toBe('61');
  });

  it('does not step back when the address tells of an earlier repeat', async () => {
    await onLineOne();
    // The first is written at once; the second is pressed before the page hears of it.
    fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    await pass(0);
    expect(hashParams()).toMatchObject({ line: '2', lo: '1', hi: '2' });
    expect(activeLine()).toBe('3');
    expect(box()).toBe('1-3');
  });

  const readsAsked = (api: { asked(suffix: string): string[] }) => api.asked('/file').filter((u) => u.includes('&lo='));
  const readsPane = () => screen.queryByRole('region', { name: 'Reads of the selected lines' });

  it('asks for the selection’s reads once it has stopped moving, keeping the panel of the first until then', async () => {
    const api = await onLineOne();
    await hold(60, { key: 'ArrowDown', shiftKey: true });
    expect(readsPane()).toHaveTextContent('Reads of lines 1–2');
    // In small steps: the page hears of a write only at the end of one.
    for (let ms = 0; ms < 200; ms += REPEAT_MS) await pass(REPEAT_MS);
    expect(hashParams().hi).toBe('61');
    expect(readsPane()).toHaveTextContent('Reads of lines 1–2');
    await pass(400);
    expect(readsPane()).toHaveTextContent('Reads of lines 1–61');
    const asked = readsAsked(api);
    expect(asked.length).toBeLessThanOrEqual(3);
    expect(asked.at(-1)).toContain('&lo=1&hi=61');
  });

  it('asks for the reads of a selection made in one step without a wait', async () => {
    const api = await onLineOne();
    fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    await pass(0);
    expect(readsAsked(api).map((u) => u.split('&lo=')[1])).toEqual(['1&hi=2']);
    await pass(1000);
    fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
    await pass(0);
    expect(readsAsked(api).map((u) => u.split('&lo=')[1])).toEqual(['1&hi=2', '1&hi=3']);
  });

  it('closes the reads at once on Escape, and asks for none after it', async () => {
    const api = await onLineOne();
    await hold(20, { key: 'ArrowDown', shiftKey: true });
    const asked = readsAsked(api).length;
    fireEvent.keyDown(scroller(), { key: 'Escape' });
    expect(readsPane()).toBeNull();
    await pass(1000);
    expect(readsPane()).toBeNull();
    expect(readsAsked(api)).toHaveLength(asked);
  });

  it('goes to the line and selection of an address set from outside', async () => {
    await onLineOne();
    await hold(3, { key: 'ArrowDown' });
    const outside = async (at: string) => {
      window.location.hash = `#/r/${ID}/run/${RUN}/reads/file?v=${V}${at}`;
      await pass(400);
    };
    await outside('&line=20&lo=18&hi=20');
    expect(activeLine()).toBe('20');
    expect(box()).toBe('18-20');
    expect(hashParams().line).toBe('20');
    await outside('&line=5');
    expect(activeLine()).toBe('5');
    expect(box()).toBe('');
  });

  it('stays on the files list when left within 200 ms of a key press', async () => {
    await onLineOne();
    await hold(3, { key: 'ArrowDown' });
    const files = screen.getByRole('link', { name: '‹ Files' }).getAttribute('href')!;
    act(() => {
      window.location.hash = files;
    });
    await pass(400);
    expect(window.location.hash).toBe(files);
  });

  describe('scrolls to an address set from outside', () => {
    const LONG = 3000;
    const long = () => fileFrame([band(1, LONG, 1)], LONG);
    /** What a pasted link does to the open page. */
    const goOutside = async (query: string) => {
      act(() => void (window.location.hash = `#/r/${ID}/run/${RUN}/reads/file?v=${V}${query}`));
      await act(() => new Promise<void>((resolve) => realTimeout(resolve, 0)));
    };
    const scrollLines = (line: number) =>
      act(() => {
        scroller().scrollTop = (line - 1) * 20;
        fireEvent.scroll(scroller());
      });
    /** Where the link puts the lines when it is opened fresh. */
    const fresh = async (query: string, line: number) => {
      fromReads(long(), query);
      await drawn(line);
      const { scrollTop } = scroller();
      cleanup();
      return scrollTop;
    };

    it.each([
      ['a line and a selection', '&line=2000&lo=2000&hi=2010', '2000'],
      ['a selection alone', '&lo=2000&hi=2010', undefined]
    ])('%s: as the same link opened fresh', async (_name, query, active) => {
      const top = await fresh(query, 2000);
      expect(top).toBeGreaterThan(0);
      fromReads(long());
      await drawn();
      await goOutside(query);
      expect(lineEl(2000)).not.toBeNull();
      expect(activeLine()).toBe(active);
      expect(scroller().scrollTop).toBe(top);
    });

    it('not for a filter that names the same line, though the reader has scrolled away', async () => {
      fromReads(long(), '&line=3');
      await drawn(3);
      scrollLines(1000);
      fireEvent.click(screen.getByRole('checkbox', { name: '+ retries' }));
      await waitFor(() => expect(hashParams()).toMatchObject({ line: '3', attempts: '1' }));
      await goOutside('&line=3&attempts=1');
      expect(scroller().scrollTop).toBe(999 * 20);
    });

    it('not for a line that is whole in view', async () => {
      fromReads(long(), '&line=1000');
      await drawn(1000);
      const { scrollTop } = scroller();
      await goOutside('&line=1003');
      expect(activeLine()).toBe('1003');
      expect(scroller().scrollTop).toBe(scrollTop);
    });

    it('not for an address with no line', async () => {
      fromReads(long(), '&line=3');
      await drawn(3);
      scrollLines(1000);
      await goOutside('');
      expect(hashParams().line).toBeUndefined();
      expect(scroller().scrollTop).toBe(999 * 20);
    });

    it('not during a drag, whose rows would move under the pointer', async () => {
      fromReads(long());
      await drawn();
      fireEvent.mouseDown(gutter(4));
      await goOutside('&line=2000');
      expect(scroller().scrollTop).toBe(0);
      fireEvent.mouseOver(lineEl(6)!);
      fireEvent.mouseUp(window);
      await waitFor(() => expect(hashParams()).toMatchObject({ line: '6', lo: '4', hi: '6' }));
      expect(scroller().scrollTop).toBe(0);
    });
  });

  describe('while something else rewrites the address of the same file', () => {
    /** The highlighted line, the box, the selected rows and the reads pane say what the address says. */
    const agree = (line: number, lo?: number, hi?: number) => {
      const { line: l, lo: from, hi: to } = hashParams();
      expect([l, from, to]).toEqual([line, lo, hi].map((n) => n?.toString()));
      expect(activeLine()).toBe(`${line}`);
      expect(box()).toBe(lo === undefined ? '' : `${lo}-${hi}`);
      const sel = [...scroller().querySelectorAll('.lx-row.sel')].map((r) => Number(r.getAttribute('data-line')));
      expect(sel).toEqual(lo === undefined ? [] : Array.from({ length: hi! - lo + 1 }, (_, i) => lo + i));
      const pane = screen.queryByRole('region', { name: 'Reads of the selected lines' });
      if (lo === undefined) expect(pane).toBeNull();
      else expect(pane).toHaveTextContent(`Reads of lines ${lo}–${hi}`);
    };
    const choose = (name: string, value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
    const tick = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name }));
    /** What a link or the address bar does. */
    const visit = (change: (hash: string) => string) => act(() => void (window.location.hash = change(window.location.hash)));

    it.each<[string, () => void, Record<string, string>]>([
      ['“+ retries”', () => tick('+ retries'), { attempts: '1' }],
      ['“+ verification”', () => tick('+ verification'), { verification: '1' }],
      ['“Dimension”', () => choose('Dimension', 'bugs'), { dim: 'bugs' }],
      ['“Shard / agent”', () => choose('Shard / agent', 'shard:bugs:2'), { dim: 'bugs', shard: '2' }],
      ['“Reads”', () => choose('Reads', 'both'), { confidence: 'both' }],
      ['a link', () => visit((h) => `${h}&confidence=both`), { confidence: 'both' }]
    ])('agrees with it after %s during a held Shift+ArrowDown', async (_, change, filter) => {
      await onLineOne();
      // The first repeat is written at once and the seventh 198 ms later, so all but the first are held.
      await hold(7, { key: 'ArrowDown', shiftKey: true });
      expect(hashParams()).toMatchObject({ line: '2', lo: '1', hi: '2' });
      expect(box()).toBe('1-8');
      change();
      await pass(0);
      expect(hashParams()).toMatchObject(filter);
      agree(2, 1, 2);
      await pass(400);
      expect(hashParams()).toMatchObject(filter);
      agree(2, 1, 2);
      // The keys go on from there.
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
      await pass(0);
      expect(hashParams()).toMatchObject(filter);
      agree(3, 1, 3);
    });

    it('agrees with it after a filter during a held ArrowDown, and a selection starts from the line it says', async () => {
      await onLineOne();
      await hold(4, { key: 'ArrowDown' });
      expect(activeLine()).toBe('5');
      tick('+ retries');
      await pass(400);
      agree(2);
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
      await pass(0);
      agree(3, 2, 3);
    });

    it('agrees with it after a filter in the same task as a written key press', async () => {
      await onLineOne();
      // Nothing is held: the write is out, but the page, and so the filter's address, does not know of it yet.
      fireEvent.keyDown(scroller(), { key: 'ArrowDown', shiftKey: true });
      expect(hashParams().line).toBe('2');
      tick('+ retries');
      await pass(400);
      expect(hashParams()).toMatchObject({ line: '1', attempts: '1' });
      agree(1);
    });

    it('agrees with it after a move away and back', async () => {
      await onLineOne();
      await hold(4, { key: 'ArrowDown', shiftKey: true });
      const before = window.location.hash;
      visit((h) => `${h}&confidence=both`);
      await pass(0);
      visit(() => before);
      await pass(400);
      expect(window.location.hash).toBe(before);
      agree(2, 1, 2);
    });

    it('leaves a drag under way its own start', async () => {
      await onLineOne();
      fireEvent.mouseDown(gutter(4));
      tick('+ retries');
      await pass(0);
      fireEvent.mouseOver(lineEl(6)!);
      fireEvent.mouseUp(window);
      await pass(0);
      expect(hashParams().attempts).toBe('1');
      agree(6, 4, 6);
    });

    it('agrees with it from Coverage too', async () => {
      const frame = fileFrame([band(1, 4000, 1)], 4000);
      fromCoverage({ ...frame, responses: { ...frame.responses, current: loadFrame('file-selection').responses.current } }, '&line=1');
      await withSource();
      jest.useFakeTimers();
      await hold(4, { key: 'ArrowDown', shiftKey: true });
      expect(box()).toBe('1-5');
      visit((h) => `${h}&dim=bugs`);
      await pass(400);
      expect(hashParams().dim).toBe('bugs');
      agree(2, 1, 2);
    });
  });
});

describe('“‹ Files” returns to the list as it was', () => {
  const main = () => document.querySelector<HTMLElement>('main')!;
  const scrollMain = (top: number) => {
    main().scrollTop = top;
    fireEvent.scroll(main());
  };

  it.each([
    ['Coverage, by the link', 'coverage', 'coverage-files-search', 'sort=path&q=server%2F', (): void => void fireEvent.click(screen.getByRole('link', { name: '‹ Files' }))],
    ['Coverage, by Back', 'coverage', 'coverage-files-search', 'sort=path&q=server%2F', (): void => window.history.back()],
    ['Reads, by the link', 'reads', 'reads-files-paged', 'sort=lines', (): void => void fireEvent.click(screen.getByRole('link', { name: '‹ Files' }))],
    ['Reads, by Back', 'reads', 'reads-files-paged', 'sort=lines', (): void => window.history.back()]
  ])('from %s: filters, sort, loaded pages and scroll', async (_name, view, id, query, leave) => {
    const list = loadFrame(id).responses;
    const file = loadFrame('file-read').responses;
    const first = list.files![0];
    const more = { ...first, offset: first.items.length, items: [{ ...first.items[0], fileKey: `${EVIDENCE}:999`, path: 'server/rest/last.ts' }] };
    const frame = { ...loadFrame(id), responses: { ...list, files: [{ ...first, total: first.items.length + 1 }, { ...more, total: first.items.length + 1 }], file: file.file, source: file.source } };
    const base = view === 'coverage' ? `#/r/${ID}/coverage` : `#/r/${ID}/run/${RUN}/reads`;
    const api = at(`${base}?${query}`, frame);
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 more' }));
    await screen.findByRole('link', { name: 'server/rest/last.ts' });
    scrollMain(640);
    const link = screen.getByRole('link', { name: 'server/rest/last.ts' });
    expect(link.getAttribute('href')).toContain(`${base}/file?`);
    expect(link.getAttribute('href')).toContain(query);
    const asked = api.asked('/files').length;
    fireEvent.click(link);
    await screen.findByRole('region', { name: 'File' });
    expect(main().scrollTop).toBe(0);
    expect(screen.getByRole('link', { name: '‹ Files' })).toHaveAttribute('href', `${base}?${query}`);
    await act(async () => leave());
    await screen.findByRole('link', { name: 'server/rest/last.ts' });
    expect(window.location.hash).toBe(`${base}?${query}`);
    expect(main().scrollTop).toBe(640);
    expect(api.asked('/files')).toHaveLength(asked);
  });
});

describe('a files list whose next page is of newer evidence', () => {
  it.each([
    ['Coverage', 'coverage-files-search', `#/r/${ID}/coverage`, ['/current']],
    // Under a dimension the cards have a summary of their own.
    ['Reads', 'reads-files-paged', `#/r/${ID}/run/${RUN}/reads?dim=bugs`, [`/${RUN}?dim=bugs`, `/${RUN}`]]
  ])('starts again on %s, and the numbers above it are asked for again', async (_name, id, hash, summaries) => {
    const frame = loadFrame(id);
    const first = frame.responses.files![0];
    const total = first.items.length + 1;
    const page = (snapshot: string, offset: number, path: string) =>
      ok({ ...first, snapshot, offset, total, items: [{ ...first.items[0], path }, ...(offset ? [] : first.items.slice(1))] });
    let lists = 0;
    const api = at(hash, frame, {
      answer: (url) => {
        if (!url.split('?')[0].endsWith('/files')) return undefined;
        if (url.includes('offset=')) return page('s2', first.items.length, 'server/mixed.ts');
        return lists++ === 0 ? page('s1', 0, 'server/old.ts') : page('s2', 0, 'server/new.ts');
      }
    });
    const of = (end: string) => api.urls().filter((u) => u.endsWith(`/coverage${end}`)).length;
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 more' }));
    expect(summaries.map(of)).toEqual(summaries.map(() => 1));
    await screen.findByRole('link', { name: 'server/new.ts' });
    expect(screen.queryByRole('link', { name: 'server/mixed.ts' })).toBeNull();
    expect(summaries.map(of)).toEqual(summaries.map(() => 2));
    expect(api.asked('/files')).toHaveLength(3);
  });
});

describe('the files list behind an open file', () => {
  it('is not asked for again by a filter, only on the way back to it', async () => {
    const list = loadFrame('reads-files-paged');
    const { file, source } = loadFrame('file-read').responses;
    const api = at(`#/r/${ID}/run/${RUN}/reads?sort=lines`, { ...list, responses: { ...list.responses, file, source } });
    fireEvent.click((await screen.findAllByRole('link', { name: /\.[a-z]+$/ }))[0]);
    await screen.findByRole('region', { name: 'File' });
    const asked = api.asked('/files').length;
    fireEvent.click(screen.getByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(api.asked('/file').at(-1)).toContain('attempts=1'));
    await act(async () => {});
    expect(api.asked('/files')).toHaveLength(asked);
    fireEvent.click(screen.getByRole('link', { name: '‹ Files' }));
    await screen.findAllByRole('link', { name: /\.[a-z]+$/ });
    expect(api.asked('/files')).toHaveLength(asked + 1);
    expect(api.asked('/files').at(-1)).toContain('attempts=1');
    expect(api.asked('/files').at(-1)).toContain('sort=lines');
  });

  it('is not asked for by a link straight to the file, nor by a filter there', async () => {
    const api = fromReads(loadFrame('file-read'));
    await drawn();
    fireEvent.click(screen.getByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(api.asked('/file').at(-1)).toContain('attempts=1'));
    expect(api.asked('/files')).toEqual([]);
  });
});

describe('a list’s scroll position is that list’s alone', () => {
  afterEach(() => jest.restoreAllMocks());

  const main = () => document.querySelector<HTMLElement>('main')!;
  const OTHER = RUNS.find((r) => r.runId !== RUN && inCoverage(r))!.runId;
  const list = (run: string, query = '') => `#/r/${ID}/run/${run}/reads${query}`;
  const go = async (hash: string) => {
    await act(async () => {
      window.location.hash = hash;
    });
  };
  const fileLink = () => screen.findAllByRole('link', { name: /\.[a-z]+$/ }).then((links) => links[0]);
  const openFromScrolled = async () => {
    const frame = loadFrame('reads-files-paged');
    const { file, source } = loadFrame('file-read').responses;
    at(list(RUN), { ...frame, responses: { ...frame.responses, file, source } });
    const link = await fileLink();
    main().scrollTop = 640;
    fireEvent.scroll(main());
    fireEvent.click(link);
    await screen.findByRole('region', { name: 'File' });
  };

  const back = async () => {
    fireEvent.click(screen.getByRole('link', { name: '‹ Files' }));
    await fileLink();
  };
  const open = async () => {
    fireEvent.click(await fileLink());
    await screen.findByRole('region', { name: 'File' });
  };

  it('is kept for a list changed in place and not scrolled since', async () => {
    await openFromScrolled();
    await back();
    main().scrollTop = 900;
    fireEvent.scroll(main());
    await go(list(RUN, '?confidence=both'));
    await waitFor(() => expect(screen.getAllByRole('link', { name: /\.[a-z]+$/ })[0].getAttribute('href')).toContain('confidence=both'));
    await open();
    await back();
    expect(window.location.hash).toBe(list(RUN, '?confidence=both'));
    expect(main().scrollTop).toBe(900);
  });

  it('is taken as the list is left, though no scroll event has told of it', async () => {
    // Chromium runs the window's listeners in the order they were added, capturing or not; jsdom would run a capturing one first.
    const add = window.addEventListener.bind(window) as (type: string, on: EventListener, options?: unknown) => void;
    jest
      .spyOn(window, 'addEventListener')
      .mockImplementation((type: string, on: unknown, options?: unknown) => add(type, on as EventListener, type === 'hashchange' ? undefined : options));
    await openFromScrolled();
    await back();
    main().scrollTop = 820;
    await open();
    expect(main().scrollTop).toBe(0);
    await back();
    expect(main().scrollTop).toBe(820);
  });

  it('is not another filter’s', async () => {
    await openFromScrolled();
    await go(`#/r/${ID}/run/${RUN}/reads/file?v=${V}&confidence=both`);
    await screen.findByRole('region', { name: 'File' });
    main().scrollTop = 300;
    fireEvent.click(screen.getByRole('link', { name: '‹ Files' }));
    await fileLink();
    expect(window.location.hash).toBe(list(RUN, '?confidence=both'));
    expect(main().scrollTop).toBe(0);
  });

  it('is not another run’s, from that run’s list or a file of it', async () => {
    await openFromScrolled();
    await go(list(OTHER));
    await fileLink();
    expect(main().scrollTop).toBe(0);
    fireEvent.click(await fileLink());
    await screen.findByRole('region', { name: 'File' });
    await act(async () => window.history.back());
    await fileLink();
    expect(window.location.hash).toBe(list(OTHER));
    expect(main().scrollTop).toBe(0);
  });
});
