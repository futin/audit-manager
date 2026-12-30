/** @jest-environment jsdom */
import { act, fireEvent, renderHook } from '@testing-library/react';
import { useRowLoad } from '../../client/src/hooks/useRowLoad';
import { ApiDownError, ApiError } from '../../client/src/lib/api';

/** A load whose every call hands back its signal and a way to settle it from the test. */
function deferredLoads<T>() {
  const calls: { signal: AbortSignal; resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const load = jest.fn(
    (signal: AbortSignal) =>
      new Promise<T>((resolve, reject) => {
        calls.push({ signal, resolve, reject });
      })
  );
  return { load, calls };
}

type Props = { k: string; enabled: boolean; runSet: string };

const showTab = (state: DocumentVisibilityState = 'visible') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => void fireEvent(document, new Event('visibilitychange')));
};
const retryOf = (answer: unknown) => (answer as { retry: () => void }).retry;

describe('useRowLoad', () => {
  it('neither loads nor answers while disabled', () => {
    const { load } = deferredLoads<string>();
    const { result } = renderHook(() => useRowLoad('a', false, 'r1', load));

    expect(load).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });

  it('answers null until the load resolves, then its value', async () => {
    const { load, calls } = deferredLoads<string>();
    const { result } = renderHook(() => useRowLoad('a', true, 'r1', load));

    expect(result.current).toBeNull();
    await act(async () => calls[0].resolve('A'));

    expect(result.current).toEqual({ loaded: 'A' });
  });

  it('answers a rejection as an Error, wrapping one that is not', async () => {
    const { load, calls } = deferredLoads<string>();
    const { result } = renderHook(() => useRowLoad('a', true, 'r1', load));

    await act(async () => calls[0].reject('boom'));

    expect(result.current).toEqual({ error: new Error('boom'), retry: expect.any(Function) });
    expect((result.current as { error: Error }).error).toBeInstanceOf(Error);
  });

  it('keeps an Error rejection as it is', async () => {
    const { load, calls } = deferredLoads<string>();
    const { result } = renderHook(() => useRowLoad('a', true, 'r1', load));
    const e = new TypeError('bad');

    await act(async () => calls[0].reject(e));

    expect((result.current as { error: Error }).error).toBe(e);
  });

  it('ignores an AbortError', async () => {
    const { load, calls } = deferredLoads<string>();
    const { result } = renderHook(() => useRowLoad('a', true, 'r1', load));

    await act(async () => calls[0].reject(new DOMException('aborted', 'AbortError')));

    expect(result.current).toBeNull();
  });

  it('hides the old answer on a new key, aborts the old load and never lets its late answer land', async () => {
    const { load, calls } = deferredLoads<string>();
    const { result, rerender } = renderHook(({ k, enabled, runSet }: Props) => useRowLoad(k, enabled, runSet, load), {
      initialProps: { k: 'a', enabled: true, runSet: 'r1' }
    });
    await act(async () => calls[0].resolve('A'));

    rerender({ k: 'b', enabled: true, runSet: 'r1' });
    expect(result.current).toBeNull();

    rerender({ k: 'c', enabled: true, runSet: 'r1' });
    expect(calls[1].signal.aborted).toBe(true);
    await act(async () => calls[2].resolve('C'));
    await act(async () => calls[1].resolve('B'));

    expect(result.current).toEqual({ loaded: 'C' });
  });

  it('refetches on a new run set and keeps the old answer until the new one lands', async () => {
    const { load, calls } = deferredLoads<string>();
    const { result, rerender } = renderHook(({ k, enabled, runSet }: Props) => useRowLoad(k, enabled, runSet, load), {
      initialProps: { k: 'a', enabled: true, runSet: 'r1' }
    });
    await act(async () => calls[0].resolve('A1'));

    rerender({ k: 'a', enabled: true, runSet: 'r2' });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ loaded: 'A1' });

    await act(async () => calls[1].resolve('A2'));
    expect(result.current).toEqual({ loaded: 'A2' });
  });

  it('does not refetch when only the load function changes', () => {
    const { load } = deferredLoads<string>();
    const { rerender } = renderHook(() => useRowLoad('a', true, 'r1', (signal) => load(signal)));

    rerender();

    expect(load).toHaveBeenCalledTimes(1);
  });

  it('aborts the pending load on unmount', () => {
    const { load, calls } = deferredLoads<string>();
    const { unmount } = renderHook(() => useRowLoad('a', true, 'r1', load));

    unmount();

    expect(calls[0].signal.aborted).toBe(true);
  });

  describe('when the tab comes back', () => {
    const renderLoad = (load: (signal: AbortSignal) => Promise<string>, isFinal?: (loaded: string) => boolean, enabled = true) =>
      renderHook((p: Props) => useRowLoad(p.k, p.enabled, p.runSet, load, isFinal), { initialProps: { k: 'a', enabled, runSet: 'r1' } });

    it('loads again behind a good answer, which stays until the new one lands', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result } = renderLoad(load);
      await act(async () => calls[0].resolve('A1'));

      showTab();
      expect(load).toHaveBeenCalledTimes(2);
      expect(result.current).toEqual({ loaded: 'A1' });
      showTab();
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => calls[1].resolve('A2'));

      expect(result.current).toEqual({ loaded: 'A2' });
    });

    it('does nothing when the tab was hidden, not shown', async () => {
      const { load, calls } = deferredLoads<string>();
      renderLoad(load);
      await act(async () => calls[0].resolve('A'));

      showTab('hidden');
      expect(load).toHaveBeenCalledTimes(1);
      showTab();
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('asks nothing while disabled, though it holds an answer from before', async () => {
      const { load, calls } = deferredLoads<string>();
      const { rerender } = renderLoad(load);
      await act(async () => calls[0].resolve('A'));

      rerender({ k: 'a', enabled: false, runSet: 'r1' });
      showTab();
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('keeps the answer as stale when the repeat fails', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result } = renderLoad(load);
      await act(async () => calls[0].resolve('A1'));

      showTab();
      await act(async () => calls[1].reject(new Error('boom')));

      expect(result.current).toEqual({ loaded: 'A1', stale: { error: new Error('boom'), retry: expect.any(Function) } });
    });

    it('never repeats a load whose answer is final, and does one whose answer is not', async () => {
      const { load, calls } = deferredLoads<string>();
      renderLoad(load, (loaded) => loaded === 'last');
      await act(async () => calls[0].resolve('pending'));
      showTab();
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => calls[1].resolve('last'));

      showTab();
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('repeats a load that failed, whatever would be final', async () => {
      const { load, calls } = deferredLoads<string>();
      renderLoad(load, () => true);
      await act(async () => calls[0].reject(new Error('boom')));

      showTab();
      expect(load).toHaveBeenCalledTimes(2);
    });
  });

  describe('after a failed load', () => {
    const renderLoad = (load: (signal: AbortSignal) => Promise<string>) =>
      renderHook(({ k, enabled, runSet }: Props) => useRowLoad(k, enabled, runSet, load), { initialProps: { k: 'a', enabled: true, runSet: 'r1' } });

    it('retry loads again, answers null while it runs, then lands the answer', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result } = renderLoad(load);
      await act(async () => calls[0].reject(new Error('boom')));

      act(() => retryOf(result.current)());
      expect(load).toHaveBeenCalledTimes(2);
      expect(result.current).toBeNull();

      await act(async () => calls[1].resolve('A'));
      expect(result.current).toEqual({ loaded: 'A' });
    });

    it('a retry that fails too answers its own error, and can be retried again', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result } = renderLoad(load);
      await act(async () => calls[0].reject(new Error('one')));
      act(() => retryOf(result.current)());
      await act(async () => calls[1].reject(new Error('two')));
      expect(result.current).toEqual({ error: new Error('two'), retry: expect.any(Function) });

      act(() => retryOf(result.current)());
      expect(load).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['no answer', new ApiDownError()],
      ['a 500', new ApiError(500, 'boom')]
    ])('a refetch on a new run set that fails with %s keeps the loaded answer and says it is stale, until a retry lands', async (_, error) => {
      const { load, calls } = deferredLoads<string>();
      const { result, rerender } = renderLoad(load);
      await act(async () => calls[0].resolve('A1'));

      rerender({ k: 'a', enabled: true, runSet: 'r2' });
      await act(async () => calls[1].reject(error));

      expect(result.current).toEqual({ loaded: 'A1', stale: { error, retry: expect.any(Function) } });
      act(() => retryOf((result.current as unknown as { stale: unknown }).stale)());
      expect(result.current).toEqual({ loaded: 'A1' });
      await act(async () => calls[2].resolve('A2'));
      expect(result.current).toEqual({ loaded: 'A2' });
    });

    it('a refetch the API answers with a 404 replaces the loaded answer: what was shown is gone', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result, rerender } = renderLoad(load);
      await act(async () => calls[0].resolve('A1'));
      const gone = new ApiError(404, 'No such run.', 'no-such-run');

      rerender({ k: 'a', enabled: true, runSet: 'r2' });
      expect(result.current).toEqual({ loaded: 'A1' });
      await act(async () => calls[1].reject(gone));

      expect(result.current).toEqual({ error: gone, retry: expect.any(Function) });
    });

    it('a failed load of a new key never brings the old key’s answer back', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result, rerender } = renderLoad(load);
      await act(async () => calls[0].resolve('A'));

      rerender({ k: 'b', enabled: true, runSet: 'r1' });
      await act(async () => calls[1].reject(new Error('boom')));

      expect(result.current).toEqual({ error: new Error('boom'), retry: expect.any(Function) });
    });

    it('the tab becoming visible loads again when nothing is held, and a hidden one does not', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result } = renderLoad(load);
      await act(async () => calls[0].reject(new Error('boom')));

      showTab('hidden');
      expect(load).toHaveBeenCalledTimes(1);
      showTab();
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => calls[1].resolve('A'));

      expect(result.current).toEqual({ loaded: 'A' });
    });

    it('the tab becoming visible loads again behind a kept answer', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result, rerender } = renderLoad(load);
      await act(async () => calls[0].resolve('A1'));
      rerender({ k: 'a', enabled: true, runSet: 'r2' });
      await act(async () => calls[1].reject(new Error('boom')));

      showTab();
      expect(load).toHaveBeenCalledTimes(3);
      expect(result.current).toEqual({ loaded: 'A1' });
      await act(async () => calls[2].resolve('A2'));

      expect(result.current).toEqual({ loaded: 'A2' });
    });

    it('the tab becoming visible repeats a load that was answered, never one in flight', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result } = renderLoad(load);
      showTab();
      expect(load).toHaveBeenCalledTimes(1);

      await act(async () => calls[0].reject(new Error('boom')));
      act(() => retryOf(result.current)());
      showTab();
      expect(load).toHaveBeenCalledTimes(2);

      await act(async () => calls[1].resolve('A'));
      showTab();
      expect(load).toHaveBeenCalledTimes(3);
    });

    it('a retry superseded by a new key is aborted and never lands', async () => {
      const { load, calls } = deferredLoads<string>();
      const { result, rerender } = renderLoad(load);
      await act(async () => calls[0].reject(new Error('boom')));
      act(() => retryOf(result.current)());

      rerender({ k: 'b', enabled: true, runSet: 'r1' });
      expect(calls[1].signal.aborted).toBe(true);
      await act(async () => calls[2].resolve('B'));
      await act(async () => calls[1].resolve('A'));

      expect(result.current).toEqual({ loaded: 'B' });
    });
  });
});
