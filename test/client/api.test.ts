import {
  ApiDownError, ApiError, COVERAGE_TIMEOUT_MS, LAUNCH_TIMEOUT_MS, REQUEST_TIMEOUT_MS, SOURCE_TIMEOUT_MS, dismissLive, getCoverage, getJson, getSource, isAbort, postLaunch, sendJson, timeLimit
} from '../../client/src/lib/api';
import { SETTINGS_SOURCE_HEADER } from '../../shared/settings';

type Reply = { status: number; body: string };
function reply({ status, body }: Reply) {
  (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
    Promise.resolve({ ok: status >= 200 && status < 300, status, headers: headersFor(url), text: () => Promise.resolve(body) })
  );
}
const headersFor = (url: string) => ({ get: (name: string) => (url === '/api/settings' && name === SETTINGS_SOURCE_HEADER ? 'database' : null) });

describe('api client error mapping', () => {
  it('an empty-body 500 (the Vite proxy with the API down) is ApiDownError', async () => {
    reply({ status: 500, body: '' });
    await expect(getJson('/api/x')).rejects.toBeInstanceOf(ApiDownError);
  });
  it('a non-JSON 502 is ApiDownError', async () => {
    reply({ status: 502, body: '<html>Bad Gateway</html>' });
    await expect(getJson('/api/x')).rejects.toBeInstanceOf(ApiDownError);
  });
  it('a JSON 500 with a message stays ApiError', async () => {
    reply({ status: 500, body: JSON.stringify({ message: 'boom' }) });
    await expect(getJson('/api/x')).rejects.toMatchObject({ name: 'ApiError', status: 500, message: 'boom' });
  });
  it('a JSON 404 is ApiError with its message', async () => {
    reply({ status: 404, body: JSON.stringify({ message: 'No such repo.' }) });
    const err = await getJson('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: 'No such repo.' });
  });
  it('a rejected fetch is ApiDownError', async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(getJson('/api/x')).rejects.toBeInstanceOf(ApiDownError);
  });
  it('an ok JSON body is returned parsed', async () => {
    reply({ status: 200, body: JSON.stringify({ a: 1 }) });
    await expect(getJson('/api/x')).resolves.toEqual({ a: 1 });
  });
  it('an ok non-JSON body is ApiDownError', async () => {
    reply({ status: 200, body: '<!doctype html>' });
    await expect(getJson('/api/x')).rejects.toBeInstanceOf(ApiDownError);
  });
  it('a 404 carries its string code', async () => {
    reply({ status: 404, body: JSON.stringify({ message: 'x', code: 'no-such-run' }) });
    await expect(getJson('/api/x')).rejects.toMatchObject({ status: 404, message: 'x', code: 'no-such-run' });
  });
  it('a 404 without a code has code null', async () => {
    reply({ status: 404, body: JSON.stringify({ message: 'x' }) });
    await expect(getJson('/api/x')).rejects.toMatchObject({ status: 404, code: null });
  });
  it('a 404 whose code is not a string has code null', async () => {
    reply({ status: 404, body: JSON.stringify({ message: 'x', code: 7 }) });
    await expect(getJson('/api/x')).rejects.toMatchObject({ status: 404, code: null });
  });
  it('a 4xx with a non-JSON body is ApiError "Request failed (<status>)"', async () => {
    reply({ status: 404, body: 'Not Found' });
    const err = await getJson('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: 'Request failed (404)', code: null });
  });
  it('a JSON 4xx without a message is ApiError "Request failed (<status>)"', async () => {
    reply({ status: 422, body: '{}' });
    const err = await getJson('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, message: 'Request failed (422)', code: null });
  });
});

describe('api client request shape and unreadable bodies', () => {
  const calls = () => (global as unknown as { fetch: jest.Mock }).fetch.mock.calls as [string, RequestInit][];
  it('a POST with a body sends content-type application/json and the JSON body', async () => {
    reply({ status: 200, body: JSON.stringify({ launchId: 'L1' }) });
    await postLaunch('r1', { kind: 'measure' } as never);
    const [, init] = calls()[0];
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(init.body).toBe(JSON.stringify({ kind: 'measure' }));
  });
  it('a body-less GET sends no content-type and no body', async () => {
    reply({ status: 200, body: '{}' });
    await getJson('/api/x');
    const [, init] = calls()[0];
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  const unreadable = (status: number) => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) => Promise.resolve({ ok: status >= 200 && status < 300, status, headers: headersFor(url), text: () => Promise.reject(new Error('reset')) }));
  };
  it('a 2xx whose body read fails is ApiDownError', async () => {
    unreadable(200);
    const err = await getJson('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiDownError);
    expect(err).toMatchObject({ name: 'ApiDownError', message: 'The board API is not reachable.' });
  });
  it('a 2xx PUT whose body read fails is ApiDownError', async () => {
    unreadable(200);
    await expect(sendJson('PUT', '/api/settings', {})).rejects.toBeInstanceOf(ApiDownError);
  });
  it('an empty 204 body still resolves undefined', async () => {
    reply({ status: 204, body: '' });
    await expect(dismissLive('r1', { launchId: 'L1' })).resolves.toBeUndefined();
  });
  it('a 5xx whose body read fails is ApiDownError', async () => {
    unreadable(500);
    await expect(getJson('/api/x')).rejects.toBeInstanceOf(ApiDownError);
  });
  it('a 4xx whose body read fails is ApiError "Request failed (<status>)"', async () => {
    unreadable(404);
    const err = await getJson('/api/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: 'Request failed (404)', code: null });
  });
});

describe('timeLimit', () => {
  it.each([
    ['GET', '/api/rows/a1/coverage/r1/file/source?file=x:1', 60_000],
    ['GET', '/api/rows/a1/coverage/current/file/source', 60_000],
    ['GET', '/api/rows/a1/coverage/current', 30_000],
    ['GET', '/api/rows/a1/coverage/r1/files?limit=5', 30_000],
    ['POST', '/api/rows/a1/launches', 30_000],
    ['GET', '/api/rows/a1/live', 15_000],
    ['PUT', '/api/settings', 15_000],
    ['GET', '/api/rows/a1/state?x=/coverage/', 15_000]
  ])('%s %s is %d ms', (method, path, ms) => {
    expect(timeLimit(method, path)).toBe(ms);
  });
});

describe('api client timeout and cancellation', () => {
  /** A fetch that never answers, and rejects with an AbortError once the signal it was given aborts — what the browser's fetch does. */
  function stall() {
    const fetchMock = jest.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
    );
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    return fetchMock;
  }
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('REQUEST_TIMEOUT_MS is 15 s', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
  });

  it('a stalled request rejects with ApiDownError after 15 000 ms, and not before', async () => {
    stall();
    let settled: unknown = 'pending';
    const p = getJson('/api/x').then(
      () => 'resolved',
      (e) => e
    );
    void p.then((v) => (settled = v));
    await jest.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    const err = await p;
    expect(err).toBeInstanceOf(ApiDownError);
    expect((err as Error).message).toBe('The board API did not answer in 15 s.');
  });

  it('LAUNCH_TIMEOUT_MS is 30 s', () => {
    expect(LAUNCH_TIMEOUT_MS).toBe(30_000);
  });

  it('a stalled launch is still pending at 15 s and rejects with ApiDownError naming 30 s at LAUNCH_TIMEOUT_MS', async () => {
    stall();
    let settled: unknown = 'pending';
    const p = postLaunch('cad', { kind: 'measure', surface: 'dashboard', dims: null, depth: 'deep', serial: false, full: false }).then(
      () => 'resolved',
      (e) => e
    );
    void p.then((v) => (settled = v));
    await jest.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(settled).toBe('pending');
    await jest.advanceTimersByTimeAsync(LAUNCH_TIMEOUT_MS - REQUEST_TIMEOUT_MS - 1);
    expect(settled).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    const err = await p;
    expect(err).toBeInstanceOf(ApiDownError);
    expect((err as Error).message).toBe('The board API did not answer in 30 s.');
  });

  it.each([
    ['a coverage read', 30, COVERAGE_TIMEOUT_MS, () => getCoverage('/api/rows/cad/coverage/current')],
    ['a file’s source', 60, SOURCE_TIMEOUT_MS, () => getSource('/api/rows/cad/coverage/current/file/source')]
  ])('%s is still pending 1 ms before %d s and then rejects with ApiDownError naming them', async (_, seconds, budget, request) => {
    expect(budget).toBe(seconds * 1000);
    stall();
    let settled: unknown = 'pending';
    const p: Promise<unknown> = request().catch((e) => e);
    void p.then((v) => (settled = v));
    await jest.advanceTimersByTimeAsync(budget - 1);
    expect(settled).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toBeInstanceOf(ApiDownError);
    expect((settled as Error).message).toBe(`The board API did not answer in ${seconds} s.`);
  });

  it('a body that stalls after the headers also times out', async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) => Promise.resolve({ ok: true, status: 200, headers: headersFor(url), text: () => new Promise(() => undefined) }));
    const p = getJson('/api/x').catch((e) => e);
    await jest.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await p).toBeInstanceOf(ApiDownError);
  });

  it("aborting the caller's signal rejects with an AbortError, never ApiDownError", async () => {
    const fetchMock = stall();
    const ctl = new AbortController();
    const p = getJson('/api/x', { signal: ctl.signal }).catch((e) => e);
    ctl.abort();
    const err = await p;
    expect(err).not.toBeInstanceOf(ApiDownError);
    expect((err as Error).name).toBe('AbortError');
    expect(isAbort(err)).toBe(true);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('an already-aborted signal rejects with an AbortError without fetching', async () => {
    const fetchMock = stall();
    const ctl = new AbortController();
    ctl.abort();
    const err = await getJson('/api/x', { signal: ctl.signal }).catch((e) => e);
    expect(isAbort(err)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a request that answers in time leaves no pending timer', async () => {
    reply({ status: 200, body: JSON.stringify({ a: 1 }) });
    await expect(getJson('/api/x')).resolves.toEqual({ a: 1 });
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('getSource', () => {
  /** One reply whose body, content type and status (200 unless given) are given. */
  const answer = (body: string, contentType: string, status = 200) => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() =>
      Promise.resolve({ ok: status >= 200 && status < 300, status, headers: { get: (name: string) => (name === 'content-type' ? contentType : null) }, text: () => Promise.resolve(body) })
    );
  };
  // The same body both times, and one that would pass for a typed state: only the content type may tell them apart.
  const body = '{"state":"missing"}';

  it('a text/plain source file that is itself JSON stays text', async () => {
    answer(body, 'text/plain; charset=utf-8');
    await expect(getSource('/api/x/file/source')).resolves.toEqual({ text: body });
  });
  it('the same body sent as application/json is the typed state', async () => {
    answer(body, 'application/json; charset=utf-8');
    await expect(getSource('/api/x/file/source')).resolves.toEqual({ state: 'missing' });
  });
  // The host guard's reply (server/src/host-guard.ts): text/plain as a source file is, but a refusal and never the file's text.
  it('a text/plain 403 is an ApiError, not the file', async () => {
    answer('Blocked request: Host not allowed', 'text/plain; charset=utf-8', 403);
    const e = await getSource('/api/x/file/source').catch((err) => err);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 403, message: 'Request failed (403)' });
  });
});

describe('api client response headers', () => {
  it('onHeaders gets the headers of a 200', async () => {
    reply({ status: 200, body: '{}' });
    const onHeaders = jest.fn();
    await getJson('/api/settings', { onHeaders });
    expect(onHeaders).toHaveBeenCalledTimes(1);
    expect(onHeaders.mock.calls[0][0].get(SETTINGS_SOURCE_HEADER)).toBe('database');
  });

  it.each([
    ['a 500', 500, JSON.stringify({ message: 'boom' })],
    ['a 200 with a non-JSON body', 200, '<!doctype html>']
  ])('onHeaders is not called for %s', async (_name, status, body) => {
    reply({ status, body });
    const onHeaders = jest.fn();
    await expect(sendJson('PUT', '/api/settings', {}, { onHeaders })).rejects.toThrow();
    expect(onHeaders).not.toHaveBeenCalled();
  });
});
