/** @jest-environment jsdom */
import { act, fireEvent, renderHook } from '@testing-library/react';
import { COVERAGE_REASK_MS, useCoverage, type CoverageKind } from '../../client/src/hooks/useCoverage';
import type { CoverageStatus } from '../../shared/coverage';

const BASE = '/api/rows/cad/coverage/current';
type Reply = { status: number; body: unknown };
const busy: Reply = { status: 503, body: { message: 'The database is busy.', code: 'busy' } };
const answer = (status: CoverageStatus): Reply => ({ status: 200, body: { status, code: null } });
/** One page of a files list of three. */
const files = (offset: number, ...paths: string[]): Reply => ({
  status: 200,
  body: { status: 'ok', code: null, sort: 'coverage', items: paths.map((path) => ({ path })), total: 3, offset, limit: 2 }
});

type Call = ReturnType<typeof requests>[number];

/** A `fetch` whose requests are settled by the test, in the order they were made. */
function requests() {
  const calls: { url: string; signal: AbortSignal; reply: (r: Reply) => Promise<void>; drop: () => Promise<void> }[] = [];
  (global as unknown as { fetch: unknown }).fetch = jest.fn(
    (url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const reply = ({ status, body }: Reply) =>
          act(async () => resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, text: () => Promise.resolve(JSON.stringify(body)) }));
        const drop = () => act(async () => reject(new TypeError('Failed to fetch')));
        calls.push({ url, signal, reply, drop });
      })
  );
  return calls;
}

const setTab = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => void fireEvent(document, new Event('visibilitychange')));
};
const pass = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const use = (kind: CoverageKind = 'summary') => renderHook(() => useCoverage(kind as 'files', 'cad', null)).result;

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  setTab('visible');
});

describe('useCoverage asks again by itself', () => {
  it('5 s after an answer that is waiting to be ingested, showing it until the next one lands', async () => {
    const calls = requests();
    const load = use();
    await calls[0].reply(answer('pending'));
    await pass(COVERAGE_REASK_MS - 1);
    expect(calls).toHaveLength(1);
    await pass(1);
    expect(calls.map((c) => c.url)).toEqual([BASE, BASE]);
    expect(load.current.data).toMatchObject({ status: 'pending' });
    await calls[1].reply(answer('ok'));
    expect(load.current.data).toMatchObject({ status: 'ok' });
    await pass(60_000);
    expect(calls).toHaveLength(2);
  });

  it('5 s after each 503, keeping its error on screen meanwhile', async () => {
    const calls = requests();
    const load = use();
    await calls[0].reply(busy);
    await pass(COVERAGE_REASK_MS);
    expect(calls).toHaveLength(2);
    expect(load.current.error?.message).toBe('The database is busy.');
    await calls[1].reply(busy);
    await pass(COVERAGE_REASK_MS);
    expect(calls).toHaveLength(3);
    await calls[2].reply(answer('ok'));
    expect(load.current).toMatchObject({ data: { status: 'ok' }, error: null });
    await pass(60_000);
    expect(calls).toHaveLength(3);
  });

  it('for a further page that met a 503: the same page, its error on screen until it lands', async () => {
    const calls = requests();
    const load = use('files');
    await calls[0].reply(files(0, 'a', 'b'));
    act(() => load.current.loadMore());
    await calls[1].reply(busy);
    await pass(COVERAGE_REASK_MS);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/files`, `${BASE}/files?offset=2`, `${BASE}/files?offset=2`]);
    expect(load.current).toMatchObject({ error: { message: 'The database is busy.' }, loadingMore: false });
    expect(load.current.data!.items).toHaveLength(2);
    await calls[2].reply(files(2, 'c'));
    expect(load.current.error).toBeNull();
    expect(load.current.data!.items.map((f) => f.path)).toEqual(['a', 'b', 'c']);
    await pass(60_000);
    expect(calls).toHaveLength(3);
  });

  it('never while a request is still in flight, however slow it is', async () => {
    const calls = requests();
    use();
    await calls[0].reply(answer('pending'));
    await pass(COVERAGE_REASK_MS);
    expect(calls).toHaveLength(2);
    await pass(COVERAGE_REASK_MS * 4);
    setTab('visible');
    expect(calls).toHaveLength(2);
    await calls[1].reply(answer('pending'));
    await pass(COVERAGE_REASK_MS - 1);
    expect(calls).toHaveLength(2);
    await pass(1);
    expect(calls).toHaveLength(3);
  });

  it('not in a hidden tab, and at once when it is shown again', async () => {
    const calls = requests();
    const load = use();
    await calls[0].reply(answer('pending'));
    setTab('hidden');
    await pass(60_000);
    expect(calls).toHaveLength(1);
    setTab('visible');
    expect(calls).toHaveLength(2);
    expect(load.current.data).toMatchObject({ status: 'pending' });
  });

  it.each(['missing', 'rejected', 'unsupported-schema', 'range-too-large', 'ok', 'partial'] as CoverageStatus[])('never after “%s”', async (status) => {
    const calls = requests();
    use();
    await calls[0].reply(answer(status));
    await pass(60_000);
    setTab('visible');
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['is rejected', (call: Call) => call.drop(), 'The board API is not reachable.'],
    ['answers a JSON 500', (call: Call) => call.reply({ status: 500, body: { message: 'It broke.' } }), 'It broke.']
  ])('5 s after a re-ask that %s, while the answer it holds is still waiting to be ingested', async (_, fail, message) => {
    const calls = requests();
    const load = use();
    await calls[0].reply(answer('pending'));
    for (const asked of [2, 3]) {
      await pass(COVERAGE_REASK_MS);
      expect(calls).toHaveLength(asked);
      await fail(calls[asked - 1]);
      expect(load.current).toMatchObject({ data: { status: 'pending' }, error: { message } });
    }
    await pass(COVERAGE_REASK_MS);
    expect(calls).toHaveLength(4);
    await calls[3].reply(answer('ok'));
    expect(load.current).toMatchObject({ data: { status: 'ok' }, error: null });
    await pass(60_000);
    expect(calls).toHaveLength(4);
  });

  it('not by the clock once a re-ask is refused, whatever it holds', async () => {
    const calls = requests();
    const load = use();
    await calls[0].reply(answer('pending'));
    await pass(COVERAGE_REASK_MS);
    await calls[1].reply({ status: 404, body: { message: 'No such run.' } });
    expect(load.current).toMatchObject({ data: { status: 'pending' }, error: { message: 'No such run.' } });
    await pass(60_000);
    expect(calls).toHaveLength(2);
    setTab('visible');
    expect(calls).toHaveLength(3);
  });

  it('not by the clock after any other failure, but when the tab is shown, keeping the error until the answer lands', async () => {
    const calls = requests();
    const load = use();
    await calls[0].reply({ status: 500, body: { message: 'It broke.' } });
    await pass(60_000);
    expect(calls).toHaveLength(1);
    setTab('visible');
    expect(calls).toHaveLength(2);
    expect(load.current.error?.message).toBe('It broke.');
    await calls[1].reply(answer('ok'));
    expect(load.current).toMatchObject({ data: { status: 'ok' }, error: null });
  });
});

describe('useCoverage under the reader’s hand', () => {
  it('Retry takes the place of a request made by the clock, and clears what is shown', async () => {
    const calls = requests();
    const load = use();
    await calls[0].reply(busy);
    await pass(COVERAGE_REASK_MS);
    act(() => load.current.retry());
    expect(calls).toHaveLength(3);
    expect(calls[1].signal.aborted).toBe(true);
    expect(load.current).toMatchObject({ data: null, error: null });
    await calls[2].reply(answer('ok'));
    expect(load.current.data).toMatchObject({ status: 'ok' });
  });

  it('Retry of a further page takes the place of the one asked for by the clock, so the page joins once', async () => {
    const calls = requests();
    const load = use('files');
    await calls[0].reply(files(0, 'a', 'b'));
    act(() => load.current.loadMore());
    await calls[1].reply(busy);
    await pass(COVERAGE_REASK_MS);
    act(() => load.current.retry());
    expect(calls).toHaveLength(4);
    expect(calls[2].signal.aborted).toBe(true);
    expect(load.current).toMatchObject({ error: null, loadingMore: true });
    await calls[3].reply(files(2, 'c'));
    expect(load.current.data!.items.map((f) => f.path)).toEqual(['a', 'b', 'c']);
  });

  /** Page 1 is held and a new audit's re-read of it is in flight, as `calls[1]`. */
  const refreshing = async () => {
    const calls = requests();
    const { result: load, rerender } = renderHook(({ refresh }) => useCoverage('files', 'cad', null, {}, { refresh }), { initialProps: { refresh: '1' } });
    await calls[0].reply(files(0, 'a', 'b'));
    rerender({ refresh: '2' });
    return { calls, load, refresh: (to: string) => rerender({ refresh: to }) };
  };
  const paths = (load: { current: { data: { items: { path: string }[] } | null } }) => load.current.data!.items.map((f) => f.path);
  const broke: Reply = { status: 500, body: { message: 'It broke.' } };
  const FIRST = `${BASE}/files`;
  const FURTHER = `${BASE}/files?offset=2`;

  it.each([
    ['a 503', busy],
    ['a 500', broke],
    ['a 404', { status: 404, body: { message: 'No such repo.' } }]
  ] as [string, Reply][])('“Show more” after a refresh that met %s asks for the list again, and joins no page to the old one', async (_, failure) => {
    const { calls, load } = await refreshing();
    await calls[1].reply(failure);
    act(() => load.current.loadMore());
    expect(calls.map((c) => c.url)).toEqual([FIRST, FIRST, FIRST]);
    expect(load.current).toMatchObject({ error: null, loadingMore: true });
    expect(paths(load)).toEqual(['a', 'b']);
    await calls[2].reply(files(0, 'x', 'y'));
    expect(load.current).toMatchObject({ error: null, loadingMore: false });
    expect(paths(load)).toEqual(['x', 'y']);
    act(() => load.current.loadMore());
    expect(calls[3].url).toBe(FURTHER);
    await calls[3].reply(files(2, 'z'));
    expect(paths(load)).toEqual(['x', 'y', 'z']);
    await pass(60_000);
    setTab('visible');
    expect(calls).toHaveLength(4);
  });

  it('“Show more” after a failed refresh that fails again keeps the rows, the error and what asks again', async () => {
    const { calls, load } = await refreshing();
    await calls[1].reply(broke);
    act(() => load.current.loadMore());
    await calls[2].reply(broke);
    expect(load.current).toMatchObject({ error: { message: 'It broke.' }, loadingMore: false });
    expect(paths(load)).toEqual(['a', 'b']);
    setTab('visible');
    expect(calls[3].url).toBe(FIRST);
    await calls[3].reply(broke);
    act(() => load.current.retry());
    expect(calls[4].url).toBe(FIRST);
    await calls[4].reply(files(0, 'x', 'y'));
    expect(load.current.error).toBeNull();
    expect(paths(load)).toEqual(['x', 'y']);
  });

  it.each([
    ['by the clock after a 503, its answer first', busy, () => pass(COVERAGE_REASK_MS), true],
    ['by the clock after a 503, its answer last', busy, () => pass(COVERAGE_REASK_MS), false],
    ['by a tab return after a 500, its answer first', broke, async () => setTab('visible'), true],
    ['by a tab return after a 500, its answer last', broke, async () => setTab('visible'), false]
  ] as [string, Reply, () => Promise<void>, boolean][])('“Show more” takes the place of a list asked for again %s', async (_, failure, reask, quietFirst) => {
    const { calls, load } = await refreshing();
    await calls[1].reply(failure);
    await reask();
    expect(calls).toHaveLength(3);
    act(() => load.current.loadMore());
    expect(calls[2].signal.aborted).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(Array(4).fill(FIRST));
    expect(load.current).toMatchObject({ error: null, loadingMore: true });
    const quiet = () => calls[2].reply(files(0, 'late', 'later'));
    if (quietFirst) await quiet();
    await calls[3].reply(files(0, 'x', 'y'));
    if (!quietFirst) await quiet();
    expect(load.current).toMatchObject({ error: null, loadingMore: false });
    expect(paths(load)).toEqual(['x', 'y']);
    await pass(60_000);
    expect(calls).toHaveLength(4);
  });

  it('“Show more” during a refresh waits for it, and its answer starts the list again', async () => {
    const { calls, load } = await refreshing();
    act(() => load.current.loadMore());
    expect(calls[1].signal.aborted).toBe(false);
    expect(calls).toHaveLength(2);
    expect(load.current.loadingMore).toBe(true);
    await calls[1].reply(files(0, 'x', 'y'));
    expect(load.current.loadingMore).toBe(false);
    expect(paths(load)).toEqual(['x', 'y']);
  });

  it('“Show more” during a refresh that then fails keeps the refresh’s error, and Retry and the tab ask for the list', async () => {
    const { calls, load } = await refreshing();
    act(() => load.current.loadMore());
    await calls[1].reply(broke);
    expect(load.current).toMatchObject({ error: { message: 'It broke.' }, loadingMore: false });
    expect(paths(load)).toEqual(['a', 'b']);
    setTab('visible');
    expect(calls.map((c) => c.url)).toEqual([FIRST, FIRST, FIRST]);
    act(() => load.current.retry());
    expect(calls.map((c) => c.url)).toEqual(Array(4).fill(FIRST));
  });

  it.each([
    ['in flight', null],
    ['that failed', broke]
  ] as [string, Reply | null][])('a refresh over a further page %s that fails too is what Retry, the clock and “Show more” ask for', async (_, page) => {
    const { calls, load, refresh } = await refreshing();
    await calls[1].reply(files(0, 'a', 'b'));
    act(() => load.current.loadMore());
    if (page) await calls[2].reply(page);
    refresh('3');
    expect(calls[2].signal.aborted).toBe(page === null);
    expect(load.current).toMatchObject({ error: null, loadingMore: false });
    await calls[3].reply(busy);
    if (!page) await calls[2].reply(files(2, 'c'));
    expect(load.current).toMatchObject({ error: { message: 'The database is busy.' }, loadingMore: false });
    expect(paths(load)).toEqual(['a', 'b']);
    await pass(COVERAGE_REASK_MS);
    act(() => load.current.retry());
    await calls[5].reply(busy);
    act(() => load.current.loadMore());
    expect(calls.slice(3).map((c) => c.url)).toEqual(Array(4).fill(FIRST));
  });

  it('a further page that failed is asked for again by the tab, Retry and “Show more”, over a list that stays', async () => {
    const calls = requests();
    const load = use('files');
    await calls[0].reply(files(0, 'a', 'b'));
    act(() => load.current.loadMore());
    await calls[1].reply(broke);
    setTab('visible');
    await calls[2].reply(broke);
    act(() => load.current.retry());
    await calls[3].reply(broke);
    act(() => load.current.loadMore());
    expect(calls.map((c) => c.url)).toEqual([FIRST, ...Array(4).fill(FURTHER)]);
    await calls[4].reply(files(2, 'c'));
    expect(load.current).toMatchObject({ error: null, loadingMore: false });
    expect(paths(load)).toEqual(['a', 'b', 'c']);
  });

  it('a new request takes the place of a quiet one, and its answer alone lands', async () => {
    const calls = requests();
    const { result, rerender } = renderHook(({ dim }: { dim?: string }) => useCoverage('summary', 'cad', null, { dim }), { initialProps: {} });
    await calls[0].reply(answer('pending'));
    await pass(COVERAGE_REASK_MS);
    rerender({ dim: 'bugs' });
    expect(calls[1].signal.aborted).toBe(true);
    expect(calls[2].url).toBe(`${BASE}?dim=bugs`);
    expect(result.current.data).toBeNull();
    await calls[2].reply(answer('ok'));
    expect(result.current.data).toMatchObject({ status: 'ok' });
  });
});
