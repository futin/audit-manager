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

/** A `fetch` whose requests are settled by the test, in the order they were made. */
function requests() {
  const calls: { url: string; signal: AbortSignal; reply: (r: Reply) => Promise<void> }[] = [];
  (global as unknown as { fetch: unknown }).fetch = jest.fn(
    (url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((resolve) => {
        const reply = ({ status, body }: Reply) =>
          act(async () => resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, text: () => Promise.resolve(JSON.stringify(body)) }));
        calls.push({ url, signal, reply });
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
