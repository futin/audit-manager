import { isAllowedHost, isOwnerWrite, isRemoteWrite } from '../../server/src/host-guard';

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
