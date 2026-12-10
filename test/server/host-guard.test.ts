import { isAllowedHost } from '../../server/src/host-guard';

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
