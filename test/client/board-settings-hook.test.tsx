/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import * as api from '../../client/src/lib/api';
import { useBoardSettings } from '../../client/src/hooks/useBoardSettings';
import { SETTINGS_SOURCE_HEADER } from '../../shared/settings';

afterEach(() => jest.restoreAllMocks());

const headersFor = (url: string, source: string) => ({ get: (name: string) => (url === '/api/settings' && name === SETTINGS_SOURCE_HEADER ? source : null) });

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
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string, init?: { method?: string }) =>
      Promise.resolve(
        init?.method === 'PUT'
          ? { ok: true, status: 200, headers: headersFor(url, 'database'), text: () => Promise.reject(new Error('reset')) }
          : { ok: true, status: 200, headers: headersFor(url, 'database'), text: () => Promise.resolve(JSON.stringify(saved)) }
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

describe('useBoardSettings load beside a save', () => {
  const defaults = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };
  const saved = { ...defaults, staleDays: 30 };
  const answer = (url: string, body: unknown, source: string) => ({ ok: true, status: 200, headers: headersFor(url, source), text: () => Promise.resolve(JSON.stringify(body)) });
  const held = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return { promise, release };
  };

  /** A first load that answers defaults, then a `PUT` and a second `GET` (defaults again) that each answer when released. */
  async function setup() {
    const put = held();
    const get = held();
    let gets = 0;
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string, init?: { method?: string }) => {
      if (init?.method === 'PUT') return put.promise.then(() => answer(url, saved, 'database'));
      const reply = answer(url, defaults, 'defaults');
      return gets++ === 0 ? Promise.resolve(reply) : get.promise.then(() => reply);
    });
    const { result } = renderHook(() => useBoardSettings());
    await act(() => result.current.load());
    expect(result.current.source).toBe('defaults');
    return { result, put, get };
  }

  it.each([
    ['before', 'while the save is still pending'],
    ['before', 'after the save'],
    ['during', 'while the save is still pending'],
    ['during', 'after the save']
  ])('a load that started %s the save and answers %s does not replace the saved values', async (started, answers) => {
    const { result, put, get } = await setup();
    let load!: Promise<void>;
    let save!: Promise<void>;
    await act(async () => {
      if (started === 'before') load = result.current.load();
      save = result.current.save({ staleDays: 30 });
      if (started === 'during') load = result.current.load();
    });
    if (answers === 'after the save') {
      await act(async () => {
        put.release();
        await save;
      });
    }
    await act(async () => {
      get.release();
      await load;
    });
    if (answers === 'while the save is still pending') {
      expect(result.current.settings).toEqual(defaults);
      await act(async () => {
        put.release();
        await save;
      });
    }
    expect(result.current.settings).toEqual(saved);
    expect(result.current.source).toBe('database');
  });
});
