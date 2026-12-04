/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { useRowLoad } from '../../client/src/hooks/useRowLoad';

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

    expect(result.current).toEqual({ error: new Error('boom') });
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
});
