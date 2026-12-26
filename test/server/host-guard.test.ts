import type { Request, Response } from 'express';

import { isAllowedHost, isOwnerWrite, isRemoteWrite, originGuard } from '../../server/src/host-guard';

describe('isAllowedHost', () => {
  it.each([
    'localhost',
    'localhost:4323',
    '127.0.0.1:4323',
    '[::1]:4323',
    'app.localhost:5179',
    'box.tail1234.ts.net',
    'box.tail1234.ts.net:5179',
    'LOCALHOST:5179',
    // Unbracketed IPv6 literals: two or more colons keep the name whole instead of splitting off a port.
    '::1',
    '2001:db8::1',
    // The bare suffix, as Vite's leading-dot `allowedHosts` form allows.
    'ts.net',
    'ts.net:5179'
  ])('allows %s', (host) => {
    expect(isAllowedHost(host)).toBe(true);
  });

  it.each([undefined, '', 'evil.example', 'evil.example:4323', 'localhost.evil.example', 'ts.net.evil.example', 'evilts.net', 'server:4323', 'evil.ts.net.example.com', '::evil', 'fe80::1::2', '[::1', '[', '[::1:4323', ':4323', ' ', '[]', '[]:4323'])(
    'refuses %s',
    (host) => {
      expect(isAllowedHost(host)).toBe(false);
    }
  );
});

describe('isRemoteWrite', () => {
  it.each<[string, Record<string, string>]>([
    ['POST', { 'x-forwarded-for': '100.64.0.2' }],
    ['PUT', { 'tailscale-user-login': 'a@b' }],
    ['DELETE', { 'x-forwarded-host': 'box.tail1.ts.net' }],
    // Any value counts, empty included: the proxy marking the request as forwarded is the signal, not what it says.
    ['POST', { 'x-forwarded-for': '' }]
  ])('treats %s with %j as a remote write', (method, headers) => {
    expect(isRemoteWrite(method, headers)).toBe(true);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('lets a forwarded %s through as a read', (method) => {
    expect(isRemoteWrite(method, { 'x-forwarded-for': '100.64.0.2' })).toBe(false);
  });

  it('lets a POST with no forwarding header through as a local write', () => {
    expect(isRemoteWrite('POST', { host: 'localhost:4323', 'content-type': 'application/json' })).toBe(false);
  });
});

describe('isOwnerWrite', () => {
  const host = 'box.tail1.ts.net:5179';
  const origin = `http://${host}`;
  const LOGIN = 'owner@example.com';

  it.each<[string, Record<string, string>, string]>([
    ['the configured login on the board page', { host, origin, 'tailscale-user-login': LOGIN }, LOGIN],
    ['a login that differs only in case and padding', { host, origin, 'tailscale-user-login': 'Owner@Example.com' }, ` ${LOGIN} `],
    ['an https origin under the same host', { host, origin: `https://${host}`, 'tailscale-user-login': LOGIN }, LOGIN]
  ])('accepts %s', (_name, headers, login) => {
    expect(isOwnerWrite(headers, login)).toBe(true);
  });

  it.each<[string, Record<string, string>, string | undefined]>([
    ['another login', { host, origin, 'tailscale-user-login': 'peer@example.com' }, LOGIN],
    // Node joins a repeated header with `, `: two identities are no identity.
    ['two logins', { host, origin, 'tailscale-user-login': `${LOGIN}, peer@example.com` }, LOGIN],
    ['no login header (a tagged device, or another proxy)', { host, origin, 'x-forwarded-for': '100.64.0.2' }, LOGIN],
    ['any login while none is configured', { host, origin, 'tailscale-user-login': LOGIN }, undefined],
    ['an empty login while the setting is empty', { host, origin, 'tailscale-user-login': '' }, ''],
    ['an empty login while the setting is blank', { host, origin, 'tailscale-user-login': ' ' }, ' '],
    // Tailscale names the device's user on every request, one a foreign page in that user's browser sends included.
    ['a foreign origin', { host, origin: 'https://evil.example', 'tailscale-user-login': LOGIN }, LOGIN],
    ['another port on the same machine', { host, origin: 'http://box.tail1.ts.net:9999', 'tailscale-user-login': LOGIN }, LOGIN],
    ['an opaque origin', { host, origin: 'null', 'tailscale-user-login': LOGIN }, LOGIN],
    ['no origin', { host, 'tailscale-user-login': LOGIN }, LOGIN],
    ['no origin and no host', { 'tailscale-user-login': LOGIN }, LOGIN]
  ])('refuses %s', (_name, headers, login) => {
    expect(isOwnerWrite(headers, login)).toBe(false);
  });
});

describe('originGuard', () => {
  const host = 'localhost:5179';

  /** What the guard did with one request: `'passed'`, or the status and body it answered with. */
  function run(method: string, headers: Record<string, string>): 'passed' | { status: number; body: unknown } {
    let outcome: 'passed' | { status: number; body: unknown } | undefined;
    const res = { status: (status: number) => ({ json: (body: unknown) => (outcome = { status, body }) }) };
    originGuard({ method, headers } as unknown as Request, res as unknown as Response, () => (outcome = 'passed'));
    if (!outcome) throw new Error('the guard neither passed the request nor answered it');
    return outcome;
  }

  const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];
  const matrix = (methods: string[], cases: [string, Record<string, string>][]) =>
    methods.flatMap((method) => cases.map(([name, headers]): [string, string, Record<string, string>] => [method, name, headers]));

  it.each(
    matrix(WRITES, [
      ['the same origin over http', { host, origin: `http://${host}` }],
      ['the same origin over https', { host, origin: `https://${host}` }],
      ['an upper-case Origin', { host, origin: `HTTP://${host.toUpperCase()}` }],
      ['an upper-case Host', { host: host.toUpperCase(), origin: `http://${host}` }],
      // A script, not a page: a browser sends `Origin` on every write.
      ['no Origin', { host }]
    ])
  )('passes %s with %s', (method, _name, headers) => {
    expect(run(method, headers)).toBe('passed');
  });

  it.each(
    matrix(WRITES, [
      ['another port', { host, origin: 'http://localhost:3000' }],
      ['no port', { host, origin: 'http://localhost' }],
      ['another host', { host, origin: 'http://127.0.0.1:5179' }],
      ['an origin that only starts with the Host', { host, origin: `http://${host}.evil.example` }],
      ['another scheme', { host, origin: `chrome-extension://${host}` }],
      ['an opaque origin', { host, origin: 'null' }],
      ['an empty origin', { host, origin: '' }],
      ['an origin that is not a URL', { host, origin: 'not a url' }],
      ['an origin and no Host', { origin: `http://${host}` }]
    ])
  )('refuses %s with %s', (method, _name, headers) => {
    expect(run(method, headers)).toEqual({ status: 403, body: { message: 'This change was sent by a page that is not the board, so it was refused.' } });
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('passes a %s with a foreign Origin as a read', (method) => {
    expect(run(method, { host, origin: 'http://localhost:3000' })).toBe('passed');
  });
});
