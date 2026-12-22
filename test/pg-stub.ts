import { createServer, type Socket } from 'node:net';

/** Just enough of the PostgreSQL protocol to answer a statement, fail it or say nothing: the failures PGlite cannot produce. */

/** 'ok' answers with no rows, 'silent' never answers (nor anything after it on that connection), a SQLSTATE answers with that error. */
export type Reply = 'ok' | 'silent' | (string & {});

const message = (type: string, body: Buffer = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const cstrings = (...parts: string[]) => Buffer.from(parts.map((p) => `${p}\0`).join(''));
const ready = () => message('Z', Buffer.from('I'));

export async function pgStub(reply: (text: string) => Reply) {
  const sockets = new Set<Socket>();
  const statements: string[] = [];
  let connections = 0;

  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = Buffer.alloc(0);
    let started = false;
    let silent = false;
    let aborted = false;
    let parsed = '';
    const answer = (text: string, extended: boolean) => {
      statements.push(text);
      // As PostgreSQL does after a failed statement, until the transaction ends.
      const verdict = aborted && text !== 'ROLLBACK' ? '25P02' : reply(text);
      if (verdict === 'silent') silent = true;
      if (silent) return;
      if (text === 'ROLLBACK') aborted = false;
      if (verdict === 'ok') {
        const prelude = extended ? [message('1'), message('2'), message('n')] : [];
        socket.write(Buffer.concat([...prelude, message('C', cstrings('OK')), ready()]));
        return;
      }
      aborted = true;
      const fields = Buffer.concat([cstrings('SERROR', `C${verdict}`, `Mstub error ${verdict}`), Buffer.from([0])]);
      socket.write(Buffer.concat([message('E', fields), ready()]));
    };
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      if (!started) {
        if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0)) return;
        buffer = buffer.subarray(buffer.readInt32BE(0));
        started = true;
        socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready()]));
      }
      while (buffer.length >= 5 && buffer.length > buffer.readInt32BE(1)) {
        const type = String.fromCharCode(buffer[0]);
        const body = buffer.subarray(5, buffer.readInt32BE(1) + 1);
        buffer = buffer.subarray(buffer.readInt32BE(1) + 1);
        if (type === 'Q') answer(body.toString('utf8', 0, body.length - 1), false);
        else if (type === 'P') parsed = body.toString('utf8').split('\0')[1];
        else if (type === 'S') answer(parsed, true);
        else if (type === 'X') socket.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };

  return {
    url: `postgres://am:am@127.0.0.1:${port}/am`,
    statements,
    connections: () => connections,
    open: () => sockets.size,
    /** Drops every connection, as a restarting server does. */
    cut(): void {
      for (const socket of sockets) socket.destroy();
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
