import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

/**
 * The one name suffix the API accepts beyond IP literals and `localhost`. Paired with `allowedHosts: ['.ts.net']` in `vite.config.ts`: change both together, so
 * port 5179 and port 4323 accept the same set of names (`pnpm run tailnet` serves the board under `<node>.<tailnet>.ts.net`).
 */
export const ALLOWED_HOST_SUFFIX = '.ts.net';

/**
 * Whether a request's `Host` header names this machine, by the same rule Vite 5.4 applies to the web port: any IP literal, `localhost` and `*.localhost`, and
 * any name under `ALLOWED_HOST_SUFFIX` (or the suffix itself, as Vite's leading-dot form allows). An IP literal can never be the result of DNS rebinding — the
 * attacker's page is addressed by a name — so the check refuses every other name, an empty header and a missing one.
 */
export function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  let name = host.trim().toLowerCase();
  if (name.startsWith('[')) {
    const end = name.indexOf(']');
    if (end < 0) return false;
    name = name.slice(1, end);
  } else if (name.indexOf(':') === name.lastIndexOf(':')) {
    // At most one colon: a `name:port` pair. Two or more is an unbracketed IPv6 literal, kept whole.
    name = name.split(':')[0];
  }
  if (!name) return false;
  if (isIP(name) !== 0) return true;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  return name === ALLOWED_HOST_SUFFIX.slice(1) || name.endsWith(ALLOWED_HOST_SUFFIX);
}

/** Express middleware: a request whose `Host` fails `isAllowedHost` gets 403 and never reaches a route, the static client included. */
export function hostGuard(req: Request, res: Response, next: NextFunction): void {
  if (isAllowedHost(req.headers.host)) {
    next();
    return;
  }
  res.status(403).type('text/plain').send('Blocked request: Host not allowed');
}
