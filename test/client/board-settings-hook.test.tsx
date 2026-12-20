/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import * as api from '../../client/src/lib/api';
import { useBoardSettings } from '../../client/src/hooks/useBoardSettings';

afterEach(() => jest.restoreAllMocks());

describe('useBoardSettings save', () => {
  it('falls back to a generic message when the save throws something that is not an Error', async () => {
    jest.spyOn(api, 'sendJson').mockRejectedValue('boom');
    const { result } = renderHook(() => useBoardSettings());

    await act(() => result.current.save({ staleDays: 30 }));

    expect(result.current.error).toBe('Could not save settings.');
    expect(result.current.settings).toBeNull();
  });

  it('a PUT reply cut off after its 2xx headers keeps the last saved settings and reports the API as unreachable', async () => {
    const saved = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };
    (global as unknown as { fetch: unknown }).fetch = jest.fn((_url: string, init?: { method?: string }) =>
      Promise.resolve(
        init?.method === 'PUT'
          ? { ok: true, status: 200, text: () => Promise.reject(new Error('reset')) }
          : { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(saved)) }
      )
    );
    const { result } = renderHook(() => useBoardSettings());
    await act(() => result.current.load());
    expect(result.current.settings).toEqual(saved);

    await act(() => result.current.save({ staleDays: 30 }));

    expect(result.current.settings).toEqual(saved);
    expect(result.current.error).toBe('The board API is not reachable.');
  });
});
