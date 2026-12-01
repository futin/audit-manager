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
    'LOCALHOST:5179'
  ])('allows %s', (host) => {
    expect(isAllowedHost(host)).toBe(true);
  });

  it.each([undefined, '', 'evil.example', 'evil.example:4323', 'localhost.evil.example', 'ts.net.evil.example', 'evilts.net', 'server:4323'])(
    'refuses %s',
    (host) => {
      expect(isAllowedHost(host)).toBe(false);
    }
  );
});
