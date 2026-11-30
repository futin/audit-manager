import type { INestApplication } from '@nestjs/common';

/**
 * The one way a suite puts a Nest app on a socket before handing it to supertest. supertest dials `http://127.0.0.1:<port>` but, handed a server that is not
 * listening, calls a bare `listen(0)` that binds the IPv6 wildcard, so a stranger holding the same port on IPv4 loopback could answer instead. Binding
 * `127.0.0.1` explicitly makes the kernel refuse a taken port (EADDRINUSE) rather than let it be shadowed. Not a test file, so jest never runs it.
 */
export function listenLoopback(app: INestApplication): Promise<void> {
  return app.listen(0, '127.0.0.1').then(() => undefined);
}
