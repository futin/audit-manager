import { ApiDownError, ApiError, getJson } from '../../client/src/lib/api';

type Reply = { status: number; body: string };
function reply({ status, body }: Reply) {
  (global as unknown as { fetch: unknown }).fetch = jest.fn(() => Promise.resolve({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(body) }));
}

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
