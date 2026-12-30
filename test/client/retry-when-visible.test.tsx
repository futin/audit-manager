/** @jest-environment jsdom */
import { act, fireEvent, renderHook } from '@testing-library/react';
import { useRetryWhenVisible } from '../../client/src/hooks/useRetryWhenVisible';

const setTab = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => void fireEvent(document, new Event('visibilitychange')));
};
afterEach(() => setTab('visible'));

const use = (answered: boolean, retry: () => void) =>
  renderHook((p: { answered: boolean; retry: () => void }) => useRetryWhenVisible(p.answered, p.retry), { initialProps: { answered, retry } });

describe('useRetryWhenVisible', () => {
  it('calls the newest retry once when the tab becomes visible after an answer', () => {
    const [old, newest] = [jest.fn(), jest.fn()];
    const { rerender } = use(true, old);
    rerender({ answered: true, retry: newest });
    setTab('visible');
    expect(old).not.toHaveBeenCalled();
    expect(newest).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the tab is hidden, or when there is no answer yet', () => {
    const retry = jest.fn();
    const { rerender } = use(true, retry);
    setTab('hidden');
    rerender({ answered: false, retry });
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
