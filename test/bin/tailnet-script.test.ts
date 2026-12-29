import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * bin/tailnet.js publishes the Vite dev server onto the tailnet at the port compose publishes on loopback; the number lives in one place (AM_WEB_PORT).
 * Tested as a CLI, like the other bin scripts: bin/ is ESM (bin/package.json) and Jest cannot import it. `--dry-run` prints the command instead of running
 * it, and the real up/down branches run against a stub CLI named by AM_TAILSCALE_CLI, so the suite never touches the real tailscaled. The ports it
 * registered are recorded in AM_HOME, which `run` points at a new temporary folder unless the test names one, so the real home is never written either.
 */
const CLI = join(__dirname, '..', '..', 'bin', 'tailnet.js');

const tempHome = () => mkdtempSync(join(tmpdir(), 'am-tailnet-home-'));

function run(args: string[], env: Record<string, string> = {}, cli = CLI): SpawnSyncReturns<string> {
  const clean = { ...process.env };
  delete clean.AM_WEB_PORT;
  delete clean.AM_ENV_FILE;
  delete clean.AM_TAILSCALE_CLI;
  return spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { ...clean, AM_HOME: tempHome(), ...env } });
}

function envFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'am-tailnet-')), '.env');
  writeFileSync(file, body);
  return file;
}

/** What `tailscale status --json` answers on a machine with MagicDNS on. */
const NAMED = { stdout: '{"Self":{"DNSName":"box.tail1.ts.net."}}', exit: 0 };

/** What `tailscale serve status --json` answers when nothing is served. */
const NOTHING_SERVED = { stdout: '{}', exit: 0 };

/** The same command with one plain-HTTP serve on `port`, proxying `/` to `target`. */
const serving = (port: number, target = `http://127.0.0.1:${port}`) => ({
  stdout: JSON.stringify({ TCP: { [port]: { HTTP: true } }, Web: { [`box.tail1.ts.net:${port}`]: { Handlers: { '/': { Proxy: target } } } } }),
  exit: 0
});

/**
 * A stub tailscale CLI: it appends each argv to `log`, answers `status --json` with `self` (a MagicDNS name unless the test says otherwise), prints a line
 * for `serve status`, answers `serve status --json` with `served` (nothing served unless the test says otherwise), exits `offExit` on a serve-off call and
 * `serveExit` on everything else (the serve call).
 */
function stubCli(serveExit = 0, prefix = 'am-tailnet-stub-', self = NAMED, served = NOTHING_SERVED, offExit = serveExit): { cli: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cli = join(dir, 'tailscale');
  const log = join(dir, 'calls.log');
  writeFileSync(
    cli,
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      `if [ "$1 $2" = "status --json" ]; then echo '${self.stdout}'; exit ${self.exit}; fi`,
      `if [ "$*" = "serve status --json" ]; then echo '${served.stdout}'; exit ${served.exit}; fi`,
      'if [ "$1 $2" = "serve status" ]; then echo "stub serve table"; exit 0; fi',
      `if [ "$3" = "off" ]; then exit ${offExit}; fi`,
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

  // The port compose gives for each file, recorded with Docker Compose v5.8.1: `docker compose --env-file <file> config` on a file publishing
  // `127.0.0.1:${AM_WEB_PORT:-5179}:5179`. A new row needs its answer from compose too, never from this script.
  it.each([
    ['the name twice', 'AM_WEB_PORT=5179\nAM_WEB_PORT=5180\n', 5180],
    ['the name twice, the last one empty', 'AM_WEB_PORT=5180\nAM_WEB_PORT=\n', 5179],
    ['export and a space', 'export AM_WEB_PORT=5180\n', 5180],
    ['export and a tab', 'export\tAM_WEB_PORT=5180\n', 5180],
    ['a name that only starts with export', 'exportAM_WEB_PORT=5180\n', 5179],
    ['a colon as the separator', 'AM_WEB_PORT: 5180\n', 5180],
    ['CRLF line ends', 'AM_WEB_PORT=5179\r\nAM_WEB_PORT=5180\r\n', 5180],
    ['single quotes', "AM_WEB_PORT='5180'\n", 5180],
    ['double quotes', 'AM_WEB_PORT="5180"\n', 5180],
    ['an inline comment', 'AM_WEB_PORT=5180 # moved off 5179\n', 5180],
    ['a commented line after the real one', 'AM_WEB_PORT=5180\n# AM_WEB_PORT=5179\n', 5180],
    ['spaces around =', 'AM_WEB_PORT = 5180\n', 5180]
  ])('reads .env as compose does: %s', (_, body, port) => {
    const { status, stdout } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile(body) });

    expect(status).toBe(0);
    expect(stdout).toContain(`--http=${port} http://127.0.0.1:${port}`);
  });

  it('refuses a ${...} value by name instead of expanding it, the one place it knowingly differs from compose', () => {
    const { status, stderr } = run(['up', '--dry-run'], { AM_ENV_FILE: envFile('P=5180\nAM_WEB_PORT=${P}\n') });

    expect(status).toBe(2);
    expect(stderr).toContain('AM_WEB_PORT is not a usable port: "${P}"');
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

    describe('the ports it registered', () => {
      const recordFile = (home: string) => join(home, 'tailnet.json');
      const recorded = (home: string) => JSON.parse(readFileSync(recordFile(home), 'utf8')).ports;

      /** A home in which `up` has registered 5179, the port AM_WEB_PORT named before it changed. */
      function homeServing5179(): string {
        const home = tempHome();
        expect(run(['up'], { AM_HOME: home, AM_WEB_PORT: '5179', AM_TAILSCALE_CLI: stubCli().cli }).status).toBe(0);
        expect(recorded(home)).toEqual([5179]);
        return home;
      }

      const UP_5180 = 'serve --bg --http=5180 http://127.0.0.1:5180';
      const ASK = 'serve status --json';
      const OFF_5179 = 'serve --http=5179 off';

      it.each([
        ['up', 'turns off the old port', serving(5179), [UP_5180, ASK, OFF_5179, 'status --json'], [5180]],
        ['up', 'leaves an old port that proxies elsewhere', serving(5179, 'http://127.0.0.1:7000'), [UP_5180, ASK, 'status --json'], [5180]],
        ['up', 'forgets an old port that is not served any more', NOTHING_SERVED, [UP_5180, ASK, 'status --json'], [5180]],
        // 5180 was never registered, so down has nothing to turn off there.
        ['down', 'turns off the old port only', serving(5179), [ASK, OFF_5179], []],
        ['down', 'leaves an old port that proxies elsewhere', serving(5179, 'http://127.0.0.1:7000'), [ASK], []],
        ['down', 'forgets an old port that is not served any more', NOTHING_SERVED, [ASK], []]
      ])('AM_WEB_PORT from 5179 to 5180, %s %s', (command, _, served, expectedCalls, ports) => {
        const home = homeServing5179();
        const { cli, log } = stubCli(0, undefined, undefined, served);
        const { status, stdout, stderr } = run([command], { AM_HOME: home, AM_WEB_PORT: '5180', AM_TAILSCALE_CLI: cli });

        expect(status).toBe(0);
        expect(stderr).toBe('');
        expect(calls(log)).toEqual(expectedCalls);
        expect(stdout.includes('stopped serving port 5179')).toBe(expectedCalls.includes(OFF_5179));
        expect(recorded(home)).toEqual(ports);
      });

      it('up says what it stopped and prints the command that puts it back', () => {
        const { cli } = stubCli(0, undefined, undefined, serving(5179));
        const { stdout } = run(['up'], { AM_HOME: homeServing5179(), AM_WEB_PORT: '5180', AM_TAILSCALE_CLI: cli });

        expect(stdout).toContain('stopped serving port 5179: AM_WEB_PORT is 5180 now');
        expect(stdout).toContain(`${cli} serve --bg --http=5179 http://127.0.0.1:5179`);
      });

      it.each([
        ['up', 'a status that failed', { ...serving(5179), exit: 1 }, 0, [5179, 5180]],
        ['up', 'a status that is not JSON', { stdout: 'not json', exit: 0 }, 0, [5179, 5180]],
        ['up', 'an off that failed', serving(5179), 4, [5179, 5180]],
        ['down', 'a status that failed', { ...serving(5179), exit: 1 }, 0, [5179]],
        ['down', 'a status that is not JSON', { stdout: 'not json', exit: 0 }, 0, [5179]],
        ['down', 'an off that failed', serving(5179), 4, [5179]]
      ])('%s after %s: prints the command to run by hand, fails, and the next run tries again', (command, _, served, offExit, ports) => {
        const home = homeServing5179();
        const env = { AM_HOME: home, AM_WEB_PORT: '5180' };
        const broken = stubCli(0, undefined, undefined, served, offExit);
        const failed = run([command], { ...env, AM_TAILSCALE_CLI: broken.cli });

        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain('port 5179');
        expect(failed.stderr).toContain(`${broken.cli} serve --http=5179 off`);
        expect(failed.stdout).not.toContain('stopped serving');
        // The new port is served all the same, so up still says where.
        expect(failed.stdout.includes('serving http://box.tail1.ts.net:5180')).toBe(command === 'up');
        expect(recorded(home)).toEqual(ports);

        const working = stubCli(0, undefined, undefined, serving(5179));
        expect(run([command], { ...env, AM_TAILSCALE_CLI: working.cli }).status).toBe(0);
        expect(calls(working.log)).toContain(OFF_5179);
        expect(recorded(home)).toEqual(command === 'up' ? [5180] : []);
      });

      it('up whose serve is refused records nothing and leaves the old port alone', () => {
        const home = homeServing5179();
        const { cli, log } = stubCli(3, undefined, undefined, serving(5179));

        expect(run(['up'], { AM_HOME: home, AM_WEB_PORT: '5180', AM_TAILSCALE_CLI: cli }).status).toBe(3);
        expect(calls(log)).toEqual([UP_5180]);
        expect(recorded(home)).toEqual([5179]);
      });

      it('up twice on one port makes the same two calls each time', () => {
        const home = homeServing5179();
        const { cli, log } = stubCli();

        expect(run(['up'], { AM_HOME: home, AM_WEB_PORT: '5179', AM_TAILSCALE_CLI: cli }).status).toBe(0);
        expect(calls(log)).toEqual(['serve --bg --http=5179 http://127.0.0.1:5179', 'status --json']);
        expect(recorded(home)).toEqual([5179]);
      });

      it('down on a recorded, unchanged port turns it off without asking, and forgets it', () => {
        const home = homeServing5179();
        const { cli, log } = stubCli();

        expect(run(['down'], { AM_HOME: home, AM_WEB_PORT: '5179', AM_TAILSCALE_CLI: cli }).status).toBe(0);
        expect(calls(log)).toEqual([OFF_5179]);
        expect(recorded(home)).toEqual([]);
      });

      it('down whose serve-off of the configured port fails keeps it recorded and prints the command', () => {
        const home = homeServing5179();
        const { cli } = stubCli(4);
        const { status, stderr } = run(['down'], { AM_HOME: home, AM_WEB_PORT: '5179', AM_TAILSCALE_CLI: cli });

        expect(status).toBe(4);
        expect(stderr).toContain(`${cli} serve --http=5179 off`);
        expect(recorded(home)).toEqual([5179]);
      });

      it.each([
        ['up', ['serve --bg --http=5180 http://127.0.0.1:5180', OFF_5179]],
        ['down', [OFF_5179]]
      ])('%s --dry-run prints the off for the old port, calls nothing and writes nothing', (command, lines) => {
        const home = homeServing5179();
        const before = readFileSync(recordFile(home), 'utf8');
        const { cli, log } = stubCli(0, undefined, undefined, serving(5179));
        const { status, stdout } = run([command, '--dry-run'], { AM_HOME: home, AM_WEB_PORT: '5180', AM_TAILSCALE_CLI: cli });

        expect(status).toBe(0);
        expect(stdout).toBe(lines.map((line) => `${cli} ${line}\n`).join(''));
        expect(calls(log)).toEqual([]);
        expect(readFileSync(recordFile(home), 'utf8')).toBe(before);
      });

      it.each(['up', 'down'])('%s --dry-run creates no record', (command) => {
        const home = tempHome();

        expect(run([command, '--dry-run'], { AM_HOME: home, AM_WEB_PORT: '5180' }).status).toBe(0);
        expect(existsSync(recordFile(home))).toBe(false);
      });

      it.each([[['down', '--dryrun']], [['--dryrun']], [['down', 'up']], [['status', '--dry-run=false']]])(
        'refuses the arguments %j with the usage line, calls nothing and keeps the record',
        (args) => {
          const home = homeServing5179();
          const before = readFileSync(recordFile(home), 'utf8');
          const { cli, log } = stubCli();

          const { status, stdout, stderr } = run(args, { AM_HOME: home, AM_WEB_PORT: '5179', AM_TAILSCALE_CLI: cli });

          expect(status).toBe(2);
          expect(stdout).toBe('');
          expect(stderr).toBe('usage: tailnet [up|down|status] [--dry-run]\n');
          expect(calls(log)).toEqual([]);
          expect(readFileSync(recordFile(home), 'utf8')).toBe(before);
        }
      );

      it.each(['not json', 'null', '{"ports":5179}', '{"ports":["5179"]}'])('a tailnet.json holding %s warns and counts as empty', (body) => {
        const home = tempHome();
        writeFileSync(recordFile(home), body);
        const { cli, log } = stubCli();
        const env = { AM_HOME: home, AM_WEB_PORT: '5180', AM_TAILSCALE_CLI: cli };

        const down = run(['down'], env);
        expect(down.status).toBe(0);
        expect(down.stderr).toContain(`warning: ${recordFile(home)}`);

        const up = run(['up'], env);
        expect(up.status).toBe(0);
        expect(up.stderr).toContain(`warning: ${recordFile(home)}`);
        expect(calls(log)).toEqual(['serve --http=5180 off', UP_5180, 'status --json']);
        expect(recorded(home)).toEqual([5180]);
      });

      it('up that cannot save the record serves the port, says so and fails', () => {
        const home = tempHome();
        mkdirSync(recordFile(home)); // a folder in its place: neither readable nor replaceable
        const { cli } = stubCli();
        const { status, stdout, stderr } = run(['up'], { AM_HOME: home, AM_WEB_PORT: '5180', AM_TAILSCALE_CLI: cli });

        expect(status).toBe(1);
        expect(stdout).toContain('serving http://box.tail1.ts.net:5180');
        expect(stderr).toContain(`could not save ${recordFile(home)}`);
      });

      it('status names a recorded port that is not the configured one', () => {
        const home = homeServing5179();
        const { cli } = stubCli();
        const statusAt = (port: string) => run(['status'], { AM_HOME: home, AM_WEB_PORT: port, AM_TAILSCALE_CLI: cli }).stdout;

        expect(statusAt('5180')).toMatch(/^port 5179 .*AM_WEB_PORT is 5180 now/m);
        expect(statusAt('5179')).not.toContain('port 5179');
      });
    });
  });
});
