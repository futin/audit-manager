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
});
