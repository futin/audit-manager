import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Seen = { method: string; url: string; auth: string | undefined; contentType: string | undefined; body: unknown };
/**
 * `before` runs once the request is read and before the reply is sent: a test's hook into the moment the board is waiting on the dashboard. `cut` sends
 * the status line, the headers and part of a body, then destroys the socket: a reply lost after the dashboard took the request. `stall` sends the same and
 * then nothing more, the socket open. `drop` destroys the socket before any reply byte: the whole request arrived and nothing came back, as when the
 * dashboard restarts mid-request.
 */
export type Reply = { status?: number; body?: unknown; hang?: boolean; stall?: boolean; cut?: boolean; drop?: boolean; before?: () => void };

/** A stand-in for claude-agents-dashboard on 127.0.0.1: `routes` maps `"<METHOD> <path>"` to a reply; every request is recorded in `seen`. */
export async function startStub(routes: Record<string, Reply>): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: raw ? JSON.parse(raw) : undefined
      });
      const reply = routes[`${req.method} ${req.url}`];
      if (!reply) return void res.writeHead(404).end('{}');
      reply.before?.();
      if (reply.hang) return;
      if (reply.drop) return void req.socket.destroy();
      if (reply.stall) return void res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).write('{"spawn');
      if (reply.cut) return void res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).write('{"sess', () => res.destroy());
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body ?? {}));
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      })
  };
}

/** A loopback port nothing listens on. */
export async function deadUrl(): Promise<string> {
  const s = await startStub({});
  await s.close();
  return s.url;
}
