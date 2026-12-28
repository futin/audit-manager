import type { UserConfig } from 'vite';

// The config only needs `defineConfig` as an identity; loading the real Vite from CommonJS prints its deprecation warning once per fresh import.
jest.mock('vite', () => ({ defineConfig: (config: unknown) => config }));
jest.mock('@vitejs/plugin-react', () => ({ __esModule: true, default: () => ({ name: 'react-stub' }) }));

type Server = NonNullable<UserConfig['server']>;

/** vite.config.ts reads its env at import time, so each case loads a fresh copy under its own env. */
function loadConfig(env: Record<string, string | undefined>): Server {
  const keys = ['API_HOST', 'PORT', 'WEB_PORT', 'WEB_HOST'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    let server: Server = {};
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      server = (require('../vite.config').default as UserConfig).server ?? {};
    });
    return server;
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const target = (s: Server) => (s.proxy as Record<string, { target: string }>)['/api'].target;

describe('vite dev server', () => {
  it('proxies /api to the compose service when API_HOST and PORT are set', () => {
    expect(target(loadConfig({ API_HOST: 'server', PORT: '4999' }))).toBe('http://server:4999');
  });

  it('proxies /api to localhost:4323 by default', () => {
    expect(target(loadConfig({}))).toBe('http://localhost:4323');
  });

  it('listens on 5179 by default', () => {
    expect(loadConfig({}).port).toBe(5179);
  });

  it('binds 127.0.0.1 by default and 0.0.0.0 when WEB_HOST says so', () => {
    expect(loadConfig({}).host).toBe('127.0.0.1');
    expect(loadConfig({ WEB_HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
  });

  it('accepts tailnet Host headers', () => {
    expect(loadConfig({}).allowedHosts).toEqual(['.ts.net']);
  });

  it('never sets xfwd on the /api proxy, so a local write never carries the forwarding marker the API refuses', () => {
    const api = (loadConfig({}).proxy as Record<string, { xfwd?: boolean }>)['/api'];
    expect(api.xfwd).toBeFalsy();
  });

  it('answers no cross-origin request, so a page on another localhost port cannot read the board', () => {
    expect(loadConfig({}).cors).toBe(false);
  });

  it('forbids framing, so another page cannot show the board and collect clicks on it', () => {
    expect(loadConfig({}).headers).toEqual({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
  });
});
