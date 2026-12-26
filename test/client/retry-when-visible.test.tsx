/** @jest-environment jsdom */
import { act, fireEvent, renderHook } from '@testing-library/react';
import { useRetryWhenVisible } from '../../client/src/hooks/useRetryWhenVisible';

const setTab = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => void fireEvent(document, new Event('visibilitychange')));
};
afterEach(() => setTab('visible'));

const use = (failed: boolean, retry: () => void) =>
  renderHook((p: { failed: boolean; retry: () => void }) => useRetryWhenVisible(p.failed, p.retry), { initialProps: { failed, retry } });

describe('useRetryWhenVisible', () => {
  it('calls the newest retry once when the tab becomes visible after a failure', () => {
    const [old, newest] = [jest.fn(), jest.fn()];
    const { rerender } = use(true, old);
    rerender({ failed: true, retry: newest });
    setTab('visible');
    expect(old).not.toHaveBeenCalled();
    expect(newest).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the tab is hidden, or when nothing failed', () => {
    const retry = jest.fn();
    const { rerender } = use(true, retry);
    setTab('hidden');
    rerender({ failed: false, retry });
    setTab('visible');
    expect(retry).not.toHaveBeenCalled();
  });

  it('stops listening once unmounted', () => {
    const retry = jest.fn();
    use(true, retry).unmount();
    setTab('visible');
    expect(retry).not.toHaveBeenCalled();
  });
});
