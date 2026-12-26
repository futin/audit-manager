/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { ADDRESS_EVERY_MS, useReplaceHash } from '../../client/src/hooks/useReplaceHash';

const hash = () => window.location.hash;
const pass = (ms: number) => jest.advanceTimersByTime(ms);
// jsdom queues `hashchange` on Node's own timers, which the fake clock does not move.
const realTimeout = setTimeout;
const told = () => new Promise((resolve) => realTimeout(resolve, 0));

/** The hook on a page at `#/start`. */
function mounted() {
  window.location.hash = '#/start';
  jest.useFakeTimers();
  return renderHook(() => useReplaceHash());
}

afterEach(() => {
  jest.useRealTimers();
  window.location.hash = '';
});

describe('useReplaceHash', () => {
  it('300 calls at 33 ms give at most 51 different addresses, and the last one stands 200 ms after the last call', () => {
    const { result } = mounted();
    const seen = new Set<string>();
    for (let n = 1; n <= 300; n++) {
      if (n > 1) pass(33);
      seen.add(hash());
      result.current.replace(`#/line/${n}`);
      seen.add(hash());
    }
    seen.delete('#/start');
    expect(seen.size).toBeGreaterThan(40);
    expect(seen.size).toBeLessThanOrEqual(51);
    pass(ADDRESS_EVERY_MS);
    expect(hash()).toBe('#/line/300');
  });

  it('writes one call at once', () => {
    const { result } = mounted();
    result.current.replace('#/a');
    expect(hash()).toBe('#/a');
    expect(result.current.isOwn()).toBe(true);
  });

  it('writes the second of two quick calls 200 ms after the first, forgetting the ones between', () => {
    const { result } = mounted();
    result.current.replace('#/a');
    pass(50);
    result.current.replace('#/b');
    result.current.replace('#/c');
    pass(ADDRESS_EVERY_MS - 51);
    expect(hash()).toBe('#/a');
    pass(1);
    expect(hash()).toBe('#/c');
    expect(result.current.isOwn()).toBe(true);
  });

  it('writes at once again when the last write is 200 ms old', () => {
    const { result } = mounted();
    result.current.replace('#/a');
    pass(ADDRESS_EVERY_MS);
    result.current.replace('#/b');
    expect(hash()).toBe('#/b');
  });

  it('leaves the address alone after unmounting with a held write', () => {
    const { result, unmount } = mounted();
    result.current.replace('#/a');
    result.current.replace('#/b');
    unmount();
    pass(ADDRESS_EVERY_MS * 2);
    expect(hash()).toBe('#/a');
  });

  it('drops the held write when the address changes from outside, and no longer calls it its own', () => {
    const { result } = mounted();
    result.current.replace('#/a');
    result.current.replace('#/b');
    window.location.hash = '#/elsewhere';
    expect(result.current.isOwn()).toBe(false);
    pass(ADDRESS_EVERY_MS * 2);
    expect(hash()).toBe('#/elsewhere');
    expect(result.current.isOwn()).toBe(false);
  });

  it('drops the held write even when the address changes just before it is due', () => {
    const { result } = mounted();
    result.current.replace('#/a');
    result.current.replace('#/b');
    pass(ADDRESS_EVERY_MS - 1);
    // The held write comes due before the browser has told anyone of this change.
    window.location.hash = '#/elsewhere';
    pass(ADDRESS_EVERY_MS);
    expect(hash()).toBe('#/elsewhere');
  });

  it('does not take its own address for its own again once someone else has moved away and back', async () => {
    const { result } = mounted();
    result.current.replace('#/a');
    window.location.hash = '#/elsewhere';
    await act(told);
    window.location.hash = '#/a';
    await act(told);
    expect(result.current.isOwn()).toBe(false);
  });

  it('drops the held write when someone else has moved away and back before it is due', async () => {
    const { result } = mounted();
    result.current.replace('#/a');
    result.current.replace('#/b');
    window.location.hash = '#/elsewhere';
    await act(told);
    window.location.hash = '#/a';
    await act(told);
    pass(ADDRESS_EVERY_MS);
    expect(hash()).toBe('#/a');
  });

  it('counts the moves of others, whether or not a write was held, and none of its own', async () => {
    const { result } = mounted();
    await act(told);
    const before = result.current.moves;
    result.current.replace('#/a');
    await act(told);
    pass(ADDRESS_EVERY_MS);
    expect(result.current.moves).toBe(before);
    window.location.hash = '#/elsewhere';
    await act(told);
    expect(result.current.moves).toBe(before + 1);
    result.current.replace('#/b');
    result.current.replace('#/c');
    await act(told);
    window.location.hash = '#/elsewhere';
    await act(told);
    expect(result.current.moves).toBe(before + 2);
  });

  it('knows its own address when the browser encodes it differently', () => {
    const { result } = mounted();
    result.current.replace('#/a b');
    expect(hash()).toBe('#/a%20b');
    expect(result.current.isOwn()).toBe(true);
  });
});
