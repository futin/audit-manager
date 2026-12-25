import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * bin/tailnet.js publishes the Vite dev server onto the tailnet at the port compose publishes on loopback; the number lives in one place (AM_WEB_PORT).
 * Tested as a CLI, like the other bin scripts: bin/ is ESM (bin/package.json) and Jest cannot import it. `--dry-run` prints the command instead of running
 * it, and the real up/down branches run against a stub CLI named by AM_TAILSCALE_CLI, so the suite never touches the real tailscaled.
 */
const CLI = join(__dirname, '..', '..', 'bin', 'tailnet.js');

function run(args: string[], env: Record<string, string> = {}, cli = CLI): SpawnSyncReturns<string> {
  const clean = { ...process.env };
  delete clean.AM_WEB_PORT;
  delete clean.AM_ENV_FILE;
  delete clean.AM_TAILSCALE_CLI;
  return spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { ...clean, ...env } });
}

function envFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'am-tailnet-')), '.env');
  writeFileSync(file, body);
  return file;
}

/** What `tailscale status --json` answers on a machine with MagicDNS on. */
const NAMED = { stdout: '{"Self":{"DNSName":"box.tail1.ts.net."}}', exit: 0 };

/**
 * A stub tailscale CLI: it appends each argv to `log`, answers `status --json` with `self` (a MagicDNS name unless the test says otherwise), prints a line
 * for `serve status`, and exits `serveExit` on everything else (the serve and serve-off calls).
 */
function stubCli(serveExit = 0, prefix = 'am-tailnet-stub-', self = NAMED): { cli: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cli = join(dir, 'tailscale');
  const log = join(dir, 'calls.log');
  writeFileSync(
    cli,
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      `if [ "$1 $2" = "status --json" ]; then echo '${self.stdout}'; exit ${self.exit}; fi`,
      'if [ "$1 $2" = "serve status" ]; then echo "stub serve table"; exit 0; fi',
      `exit ${serveExit}`,
      ''
    ].join('\n')
  );
  chmodSync(cli, 0o755);
  return { cli, log };
}

const calls = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

/** A loopback listener; a bind error rejects instead of leaving the test to hang until Jest's timeout. */
function listen(port = 0): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
const portOf = (server: Server) => (server.address() as { port: number }).port;
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/** A loopback port with nothing behind it: bound by the kernel, then released. */
async function freePort(): Promise<number> {
  const server = await listen();
  const port = portOf(server);
  await close(server);
  return port;
}

describe('bin/tailnet.js', () => {
  it('serves 5179 by default, from the tailnet to loopback', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('') });

    expect(status).toBe(0);
    expect(stdout).toContain('serve --bg --http=5179 http://127.0.0.1:5179');
  });

  it('serves the port AM_WEB_PORT names', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_WEB_PORT: '6000' });

    expect(status).toBe(0);
    expect(stdout).toContain('serve --bg --http=6000 http://127.0.0.1:6000');
  });

  it('reads the port out of .env when the variable is not exported', () => {
    const { stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('# comment\nAM_WEB_PORT=5199\n') });

    expect(stdout).toContain('--http=5199 http://127.0.0.1:5199');
  });

  it('treats an exported empty AM_WEB_PORT as unset and serves 5179, as compose does', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_WEB_PORT: '', AM_ENV_FILE: envFile('') });

    expect(status).toBe(0);
    expect(stdout).toContain('--http=5179 http://127.0.0.1:5179');
  });

  it('lets an exported empty AM_WEB_PORT win over .env, then falls back to 5179, as compose does', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_WEB_PORT: '', AM_ENV_FILE: envFile('AM_WEB_PORT=5199\n') });

    expect(status).toBe(0);
    expect(stdout).toContain('--http=5179 http://127.0.0.1:5179');
  });

  it('treats an empty AM_WEB_PORT line in .env as unset and serves 5179', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('AM_WEB_PORT=\n') });

    expect(status).toBe(0);
    expect(stdout).toContain('--http=5179 http://127.0.0.1:5179');
  });

  it.each(['70000', '0'])('refuses a port that is not a port (%s)', (port) => {
    const { status, stderr } = run(['up', '--dry-run'], { AM_WEB_PORT: port });

    expect(status).not.toBe(0);
    expect(stderr).toMatch(/port/i);
  });

  it('accepts the edge ports 1 and 65535', () => {
    for (const port of ['1', '65535']) {
      const { status, stdout } = run(['up', '--dry-run'], { AM_WEB_PORT: port });

      expect(status).toBe(0);
      expect(stdout).toContain(`--http=${port} http://127.0.0.1:${port}`);
    }
  });

  it('strips the quotes around a quoted .env value', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('AM_WEB_PORT="5180"\n') });

    expect(status).toBe(0);
    expect(stdout).toContain('--http=5180 http://127.0.0.1:5180');
  });

  it('drops an inline comment after an unquoted .env value, as compose does', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('AM_WEB_PORT=5180 # moved off 5179\n') });

    expect(status).toBe(0);
    expect(stdout).toContain('--http=5180 http://127.0.0.1:5180');
  });

  it('drops an inline comment after a quoted .env value', () => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile("AM_WEB_PORT='5181' # quoted\n") });

    expect(status).toBe(0);
    expect(stdout).toContain('--http=5181 http://127.0.0.1:5181');
  });

  it('keeps a # with no space before it as part of an unquoted .env value, as compose does', () => {
    const { status, stderr } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('AM_WEB_PORT=5180#x\n') });

    expect(status).not.toBe(0);
    expect(stderr).toContain('"5180#x"');
  });

  it('unregisters the configured port on down', () => {
    const { status, stdout } = run(['down', '--dry-run'], { AM_WEB_PORT: '6000' });

    expect(status).toBe(0);
    expect(stdout.trim()).toMatch(/ serve --http=6000 off$/);
  });

  it('asks tailscaled what it serves on status', () => {
    const { status, stdout } = run(['status', '--dry-run'], { AM_WEB_PORT: '6000' });

    expect(status).toBe(0);
    expect(stdout.trim()).toMatch(/ serve status$/);
  });

  it('listen() rejects on a bind error instead of hanging', async () => {
    const held = await listen();
    try {
      await expect(listen(portOf(held))).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await close(held);
    }
  });

  it('exits 2 with usage on an unknown command', () => {
    const { status, stdout, stderr } = run(['bogus', '--dry-run'], { AM_WEB_PORT: '6000' });

    expect(status).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('unknown command: bogus');
    expect(stderr).toContain('usage: tailnet [up|down|status] [--dry-run]');
  });

  it('still runs when reached through a symlink to the script', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'am-tailnet-link-')));
    const link = join(dir, 'tailnet.js');
    symlinkSync(CLI, link);

    const { status, stdout } = run(['up', '--dry-run'], { AM_WEB_PORT: '6000' }, link);

    expect(status).toBe(0);
    expect(stdout).toContain('--http=6000 http://127.0.0.1:6000');
  });

  it('runs nothing when imported', () => {
    // bin/ is ESM so Jest cannot import it; a subprocess does. Without the main guard this would try to serve and print a tailscale error.
    const { status, stdout } = spawnSync('node', ['--input-type=module', '-e', `await import(${JSON.stringify(CLI)})`], { encoding: 'utf8' });

    expect(status).toBe(0);
    expect(stdout).toBe('');
  });

  describe('against a stub tailscale CLI', () => {
    it('up with nothing listening warns, registers the serve and prints the tailnet URL', async () => {
      const { cli, log } = stubCli();
      const port = await freePort();
      const { status, stdout } = run(['up'], { AM_WEB_PORT: String(port), AM_TAILSCALE_CLI: cli });

      expect(status).toBe(0);
      expect(stdout).toContain(`warning: nothing is listening on 127.0.0.1:${port}`);
      expect(calls(log)).toEqual([`serve --bg --http=${port} http://127.0.0.1:${port}`, 'status --json']);
      expect(stdout).toContain(`serving http://box.tail1.ts.net:${port} to your tailnet`);
    });

    it('up with something listening does not warn', async () => {
      const { cli } = stubCli();
      const server = await listen();
      try {
        const { status, stdout } = run(['up'], { AM_WEB_PORT: String(portOf(server)), AM_TAILSCALE_CLI: cli });

        expect(status).toBe(0);
        expect(stdout).not.toContain('warning: nothing is listening');
        expect(stdout).toContain(`serving http://box.tail1.ts.net:${portOf(server)}`);
      } finally {
        await close(server);
      }
    });

    it('up whose serve exits non-zero reports the refusal and exits with that status', async () => {
      const { cli, log } = stubCli(3);
      const port = await freePort();
      const { status, stdout, stderr } = run(['up'], { AM_WEB_PORT: String(port), AM_TAILSCALE_CLI: cli });

      expect(status).toBe(3);
      expect(stderr).toContain(`tailscale refused to serve port ${port}.`);
      expect(stderr).toContain('sudo tailscale set --operator=$USER');
      expect(stdout).not.toContain('serving http://');
      expect(calls(log)).toEqual([`serve --bg --http=${port} http://127.0.0.1:${port}`]);
    });

    it.each([
      ['MagicDNS off: the tailnet IP', { stdout: '{"Self":{"DNSName":"","TailscaleIPs":["100.64.0.7","fd7a::7"]}}', exit: 0 }, '100.64.0.7'],
      ['no name and no IP: the placeholder', { stdout: '{}', exit: 0 }, '<this-machine>.<your-tailnet>.ts.net'],
      ['a status that is not JSON: the placeholder', { stdout: 'not json', exit: 0 }, '<this-machine>.<your-tailnet>.ts.net'],
      // Its output names a machine, so only the exit status can rule it out.
      ['a status that failed: the placeholder', { ...NAMED, exit: 1 }, '<this-machine>.<your-tailnet>.ts.net']
    ])('the URL up prints, %s', async (_, self, host) => {
      const { cli } = stubCli(0, undefined, self);
      const port = await freePort();
      const { status, stdout, stderr } = run(['up'], { AM_WEB_PORT: String(port), AM_TAILSCALE_CLI: cli });

      expect(status).toBe(0);
      expect(stderr).toBe('');
      expect(stdout).toContain(`serving http://${host}:${port} to your tailnet`);
    });

    it('status shows what tailscaled serves, then that nothing is behind the port', async () => {
      const { cli, log } = stubCli();
      const port = await freePort();
      const { status, stdout } = run(['status'], { AM_WEB_PORT: String(port), AM_TAILSCALE_CLI: cli });

      expect(status).toBe(0);
      expect(calls(log)).toEqual(['serve status']);
      expect(stdout).toBe(`stub serve table\n\n127.0.0.1:${port}: nothing there\n`);
    });

    it('status says so when something is listening on the port', async () => {
      const { cli } = stubCli();
      const server = await listen();
      try {
        const { status, stdout } = run(['status'], { AM_WEB_PORT: String(portOf(server)), AM_TAILSCALE_CLI: cli });

        expect(status).toBe(0);
        expect(stdout).toBe(`stub serve table\n\n127.0.0.1:${portOf(server)}: listening\n`);
      } finally {
        await close(server);
      }
    });

    it('down unregisters the port', () => {
      const { cli, log } = stubCli();
      const { status, stderr } = run(['down'], { AM_WEB_PORT: '6000', AM_TAILSCALE_CLI: cli });

      expect(status).toBe(0);
      expect(stderr).toBe('');
      expect(calls(log)).toEqual(['serve --http=6000 off']);
    });

    it('down whose serve-off exits non-zero reports the refusal and exits with that status', () => {
      const { cli } = stubCli(4);
      const { status, stderr } = run(['down'], { AM_WEB_PORT: '6000', AM_TAILSCALE_CLI: cli });

      expect(status).toBe(4);
      expect(stderr).toContain('tailscale refused to serve port 6000.');
    });

    it('a CLI path with a space, as on the Windows side of WSL: runs, and --dry-run prints it quoted', () => {
      const { cli, log } = stubCli(0, 'am tailnet stub-');
      const env = { AM_WEB_PORT: '6000', AM_TAILSCALE_CLI: cli };

      expect(run(['down', '--dry-run'], env).stdout).toBe(`"${cli}" serve --http=6000 off\n`);
      expect(calls(log)).toEqual([]);
      expect(run(['down'], env).status).toBe(0);
      expect(calls(log)).toEqual(['serve --http=6000 off']);
    });

    it('looks for the Windows-side CLI, the only one there is when Tailscale runs on the Windows host of WSL', () => {
      expect(readFileSync(CLI, 'utf8')).toContain("'/mnt/c/Program Files/Tailscale/tailscale.exe'");
    });

    it('no CLI at the named path: "tailscale CLI not found", the path listed, exit 2', () => {
      const missing = join(mkdtempSync(join(tmpdir(), 'am-tailnet-none-')), 'tailscale');
      const { status, stdout, stderr } = run(['up'], { AM_WEB_PORT: '6000', AM_TAILSCALE_CLI: missing });

      expect(status).toBe(2);
      expect(stdout).toBe('');
      expect(stderr).toContain('tailscale CLI not found. Looked in:');
      expect(stderr).toContain(`  ${missing}`);
    });
  });
});
