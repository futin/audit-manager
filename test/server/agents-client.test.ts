import { AgentsClient } from '../../server/src/agents/agents.client';
import { deadUrl, startStub as startRawStub } from './agents-stub';

const OFF = { reachable: false, spawnAvailable: false, desktopAvailable: false, spawnMaxPermission: null };
const saved = { ...process.env };
// Every stub a test opens is closed after it, pass or fail (close is idempotent), so a failing assert leaves no server or socket behind.
const opened: Awaited<ReturnType<typeof startRawStub>>[] = [];
const startStub: typeof startRawStub = async (routes) => {
  const stub = await startRawStub(routes);
  opened.push(stub);
  return stub;
};
afterEach(async () => {
  await Promise.all(opened.splice(0).map((s) => s.close()));
  for (const k of ['AM_AGENTS_URL', 'AM_AGENTS_PUBLIC_URL', 'AM_AGENTS_TOKEN']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('AgentsClient', () => {
  const client = new AgentsClient();

  it('reads its three variables per call, with defaults', () => {
    delete process.env.AM_AGENTS_URL;
    delete process.env.AM_AGENTS_PUBLIC_URL;
    delete process.env.AM_AGENTS_TOKEN;
    expect(client.config()).toEqual({ url: 'http://host.docker.internal:4173', publicUrl: 'http://localhost:4173', token: '' });
    process.env.AM_AGENTS_URL = 'http://x:1/';
    process.env.AM_AGENTS_PUBLIC_URL = 'http://pub:2/';
    process.env.AM_AGENTS_TOKEN = 't';
    expect(client.config()).toEqual({ url: 'http://x:1', publicUrl: 'http://pub:2', token: 't' });
  });

  it('health reads the three booleans and the permission ceiling, with the bearer token', async () => {
    const stub = await startStub({ 'GET /api/health': { body: { spawnAvailable: true, spawnMaxPermission: 'auto', desktopAvailable: false } } });
    process.env.AM_AGENTS_URL = stub.url;
    process.env.AM_AGENTS_TOKEN = 'secret';
    expect(await client.health()).toEqual({ reachable: true, spawnAvailable: true, desktopAvailable: false, spawnMaxPermission: 'auto' });
    expect(stub.seen[0].auth).toBe('Bearer secret');
    await stub.close();
  });

  it('health is strict: only literal true counts and an unknown ceiling is null', async () => {
    const stub = await startStub({ 'GET /api/health': { body: { spawnAvailable: 'yes', desktopAvailable: 1, spawnMaxPermission: 'root' } } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.health()).toEqual({ reachable: true, spawnAvailable: false, desktopAvailable: false, spawnMaxPermission: null });
    await stub.close();
  });

  it('connection refused is all false', async () => {
    process.env.AM_AGENTS_URL = await deadUrl();
    expect(await client.health()).toEqual(OFF);
  });

  it('a non-2xx health is all false', async () => {
    const stub = await startStub({ 'GET /api/health': { status: 401 } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.health()).toEqual(OFF);
    await stub.close();
  });

  it('a hang past 3 s is all false', async () => {
    const stub = await startStub({ 'GET /api/health': { hang: true } });
    process.env.AM_AGENTS_URL = stub.url;
    const t0 = Date.now();
    expect(await client.health()).toEqual(OFF);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
    expect(Date.now() - t0).toBeLessThan(5000);
    await stub.close();
  });

  it('a body that stalls after the headers is all false within the timeout', async () => {
    const stub = await startStub({ 'GET /api/health': { stall: true } });
    process.env.AM_AGENTS_URL = stub.url;
    const c = new AgentsClient();
    c.timeoutMs = 300;
    const t0 = Date.now();
    expect(await c.health()).toEqual(OFF);
    expect(Date.now() - t0).toBeLessThan(2000);
    await stub.close();
  });

  it('spawn has its own budget, and a timeout is unknown: the dashboard took the request and a session may exist', async () => {
    const stub = await startStub({ 'POST /api/spawn': { hang: true } });
    process.env.AM_AGENTS_URL = stub.url;
    const c = new AgentsClient();
    c.spawnTimeoutMs = 300;
    expect(await c.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({ unknown: 'the dashboard did not answer in time' });
    await stub.close();
  });

  it('a spawn whose body stalls past the budget is unknown too', async () => {
    const stub = await startStub({ 'POST /api/spawn': { stall: true } });
    process.env.AM_AGENTS_URL = stub.url;
    const c = new AgentsClient();
    c.spawnTimeoutMs = 300;
    expect(await c.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({ unknown: 'the dashboard did not answer in time' });
    await stub.close();
  });

  it('a spawn whose 403 headers arrived is a refusal although its body stalls past the budget', async () => {
    const stub = await startStub({ 'POST /api/spawn': { stall: true, status: 403 } });
    process.env.AM_AGENTS_URL = stub.url;
    const c = new AgentsClient();
    c.spawnTimeoutMs = 300;
    expect(await c.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({ refused: 'the dashboard answered 403' });
    await stub.close();
  });

  it('projectFor matches the repo path against the dashboard project list', async () => {
    const stub = await startStub({
      'GET /api/configs': { body: { projects: [{ dirName: '-a', path: '/a' }, { dirName: '-b', path: '/b' }, { dirName: 'bad' }] } }
    });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.projectFor('/b')).toEqual({ dirName: '-b' });
    expect(await client.projectFor('/zzz')).toBe('no-match');
    await stub.close();
  });

  it('projectFor passes over a null entry of the project list', async () => {
    const stub = await startStub({ 'GET /api/configs': { body: { projects: [null, { dirName: '-b', path: '/b' }] } } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.projectFor('/b')).toEqual({ dirName: '-b' });
    await stub.close();
  });

  it('projectFor is lookup-failed when the dashboard is down', async () => {
    process.env.AM_AGENTS_URL = await deadUrl();
    expect(await client.projectFor('/a')).toBe('lookup-failed');
  });

  it.each([
    ['a 500', { status: 500, body: { projects: [] } }],
    ['a hang past the budget', { hang: true }],
    ['a body without a project list', { body: {} }],
    ['a project list that is not an array', { body: { projects: {} } }]
  ])('projectFor is lookup-failed on %s: nothing is known about the repo', async (_name, reply) => {
    const stub = await startStub({ 'GET /api/configs': reply });
    process.env.AM_AGENTS_URL = stub.url;
    const c = new AgentsClient();
    c.timeoutMs = 300;
    expect(await c.projectFor('/a')).toBe('lookup-failed');
    await stub.close();
  });

  it('spawn posts the body as JSON and returns the session id', async () => {
    const stub = await startStub({ 'POST /api/spawn': { body: { sessionId: 's-1' } } });
    process.env.AM_AGENTS_URL = stub.url;
    process.env.AM_AGENTS_TOKEN = 'secret';
    const out = await client.spawn({ project: '-a', prompt: '/improve tests to 90 max 3', model: 'opus', effort: 'high', surface: 'dashboard', permissionMode: 'auto', oneShot: true });
    expect(out).toEqual({ sessionId: 's-1' });
    expect(stub.seen[0].auth).toBe('Bearer secret');
    expect(stub.seen[0].contentType).toBe('application/json');
    expect(stub.seen[0].body).toEqual({ project: '-a', prompt: '/improve tests to 90 max 3', model: 'opus', effort: 'high', surface: 'dashboard', permissionMode: 'auto', oneShot: true });
    await stub.close();
  });

  it('spawn omits model and effort when absent', async () => {
    const stub = await startStub({ 'POST /api/spawn': { body: { sessionId: 's-1' } } });
    process.env.AM_AGENTS_URL = stub.url;
    await client.spawn({ project: '-a', prompt: 'p', surface: 'desktop', permissionMode: 'auto', oneShot: false });
    expect(stub.seen[0].body).toEqual({ project: '-a', prompt: 'p', surface: 'desktop', permissionMode: 'auto', oneShot: false });
    await stub.close();
  });

  it('spawn 4xx is a refusal carrying the dashboard reason', async () => {
    const stub = await startStub({ 'POST /api/spawn': { status: 400, body: { error: 'unknown project: -a' } } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({ refused: 'unknown project: -a' });
    await stub.close();
  });

  it('spawn 5xx with no reason is a refusal naming the status', async () => {
    const stub = await startStub({ 'POST /api/spawn': { status: 500, body: {} } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({ refused: 'the dashboard answered 500' });
    await stub.close();
  });

  it('a 2xx with no session id is unknown, not a refusal', async () => {
    const stub = await startStub({ 'POST /api/spawn': { status: 200, body: {} } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({ unknown: 'the dashboard returned no session id' });
    await stub.close();
  });

  it('a spawn whose 200 reply is cut after the headers is unknown, not a refusal: the dashboard took it and a session may exist', async () => {
    const stub = await startStub({ 'POST /api/spawn': { status: 200, cut: true } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({
      unknown: 'the dashboard took the spawn but its reply was cut off'
    });
    await stub.close();
  });

  it('a spawn whose 500 reply is cut after the headers is a refusal naming the status', async () => {
    const stub = await startStub({ 'POST /api/spawn': { status: 500, cut: true } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({
      refused: 'the dashboard answered 500'
    });
    await stub.close();
  });

  it('a health whose 200 reply is cut is all false', async () => {
    const stub = await startStub({ 'GET /api/health': { status: 200, cut: true } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.health()).toEqual(OFF);
    await stub.close();
  });

  it('projectFor is lookup-failed when its reply is cut', async () => {
    const stub = await startStub({ 'GET /api/configs': { status: 200, cut: true } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.projectFor('/a')).toBe('lookup-failed');
    await stub.close();
  });

  it('a spawn whose socket drops after the request, before any headers, is unknown: the dashboard may have started the session', async () => {
    const stub = await startStub({ 'POST /api/spawn': { drop: true } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({
      unknown: 'the connection to the dashboard dropped before it answered'
    });
    expect(stub.seen[0].body).toMatchObject({ project: '-a', prompt: 'p' });
  });

  it('a fetch failure with no code is unknown too: only a code that proves no connection is a refusal', async () => {
    const fetching = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({
        unknown: 'the connection to the dashboard dropped before it answered'
      });
    } finally {
      fetching.mockRestore();
    }
  });

  it('a health or project read whose socket drops before any headers is no answer', async () => {
    const stub = await startStub({ 'GET /api/health': { drop: true }, 'GET /api/configs': { drop: true } });
    process.env.AM_AGENTS_URL = stub.url;
    expect(await client.health()).toEqual(OFF);
    expect(await client.projectFor('/a')).toBe('lookup-failed');
  });

  it('spawn with the dashboard down is a refusal', async () => {
    process.env.AM_AGENTS_URL = await deadUrl();
    expect(await client.spawn({ project: '-a', prompt: 'p', surface: 'dashboard', permissionMode: 'auto', oneShot: true })).toEqual({
      refused: 'the dashboard did not answer'
    });
  });
});
