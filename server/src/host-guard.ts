import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { NextFunction, Request, Response } from 'express';

/**
 * The one name suffix the API accepts beyond IP literals and `localhost`. Paired with `allowedHosts: ['.ts.net']` in `vite.config.ts`: change both together, so
 * port 5179 and port 4323 accept the same set of names (`pnpm run tailnet` serves the board under `<node>.<tailnet>.ts.net`).
 */
export const ALLOWED_HOST_SUFFIX = '.ts.net';

/**
 * Whether a request's `Host` header names this machine, by the same rule Vite applies to the web port: any IP literal, `localhost` and `*.localhost`, and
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

/**
 * Express middleware: every response forbids being shown inside another page. A click inside a hidden frame of the board is a same-origin write, which
 * `originGuard` accepts. `vite.config.ts` sends the same two headers on port 5179: change both together. The policy has this one directive, so it restricts
 * nothing else.
 */
export function frameGuard(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  next();
}

/**
 * Methods that only read. Every other method changes something — a launch, a dismiss, settings, a registry removal — and is refused over the tailnet,
 * `isOwnerWrite` aside.
 */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Headers a forwarding proxy writes and a peer cannot strip. `tailscale serve` forwards through a Go reverse proxy that sets `X-Forwarded-For` to the peer's
 * tailnet address on every request (and sets or strips the `Tailscale-User-*` identity headers); a local browser's request goes 127.0.0.1:5179 → Vite's `/api`
 * proxy, which runs without `xfwd` (`vite.config.ts`) and adds none. Host cannot tell the two apart — the peer controls it — nor can the source address,
 * which is the docker gateway for every request in compose.
 */
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'tailscale-user-login'];

/**
 * Whether a request is a write that arrived through a forwarding proxy: any method but `GET`, `HEAD` or `OPTIONS`, carrying any of `FORWARDING_HEADERS`
 * with any value, empty included. Fail-closed: whatever proxy marks a request as forwarded makes the board read-only for it.
 */
export function isRemoteWrite(method: string | undefined, headers: IncomingHttpHeaders): boolean {
  if (READ_METHODS.has((method ?? '').toUpperCase())) return false;
  return FORWARDING_HEADERS.some((name) => headers[name] !== undefined);
}

/**
 * Whether `Origin` names the same host and port as `Host`, over http or https and without regard to case: the request comes from a page this server itself
 * served. A missing header on either side, `null` and anything that is not such an origin do not match.
 */
export function isSameOrigin(headers: IncomingHttpHeaders): boolean {
  const host = headers.host?.toLowerCase();
  const origin = headers.origin?.toLowerCase();
  return !!host && (origin === `http://${host}` || origin === `https://${host}`);
}

/**
 * Whether a remote write comes from the owner, `login` (`AM_TAILNET_LOGIN`), using the board itself. Two checks, and both must hold:
 * - `Tailscale-User-Login` is that login. `tailscale serve` drops any value the peer sent and writes the one tailscaled knows, so a peer cannot claim it; the
 *   ports are published on loopback only, so nothing off this machine gets here around the serve. An unset or blank `login` matches nobody.
 * - `isSameOrigin`. The login names the device's user, not the page: without this, any web page open in the owner's browser could post here under the owner's
 *   name. Browsers send `Origin` on every write and a page cannot forge it; a missing one is refused.
 */
export function isOwnerWrite(headers: IncomingHttpHeaders, login: string | undefined): boolean {
  const owner = login?.trim().toLowerCase();
  const caller = headers['tailscale-user-login'];
  if (!owner || typeof caller !== 'string' || caller.trim().toLowerCase() !== owner) return false;
  return isSameOrigin(headers);
}

/**
 * Express middleware: over the tailnet the board is read-only, except for the login in `AM_TAILNET_LOGIN`. A write `isRemoteWrite` flags and `isOwnerWrite`
 * does not clear gets 403 and never reaches a route or the body parser; every read passes, and so does every write made on this machine, which
 * `originGuard` checks next. The body is JSON, like every refusal of the API: the board shows its `message`.
 */
export function tailnetWriteGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isRemoteWrite(req.method, req.headers) || isOwnerWrite(req.headers, process.env.AM_TAILNET_LOGIN)) {
    next();
    return;
  }
  res.status(403).json({ message: 'The board is read-only over the tailnet. Make changes on the machine it runs on.' });
}

/**
 * Express middleware: a write sent by a page that is not the board gets 403 and never reaches a route or the body parser. The API has no authentication and
 * the board is open in a browser on this machine, so without this a page served from any other origin — another project's dev server on another localhost
 * port included — could launch an agent session or remove a repo. `hostGuard` does not catch it: `localhost` is the right `Host` for such a request. A write
 * with no `Origin` passes, because a browser sends one on every write: its absence means a script on this machine, not a page.
 */
export function originGuard(req: Request, res: Response, next: NextFunction): void {
  if (READ_METHODS.has(req.method.toUpperCase()) || req.headers.origin === undefined || isSameOrigin(req.headers)) {
    next();
    return;
  }
  res.status(403).json({ message: 'This change was sent by a page that is not the board, so it was refused.' });
}
