import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * bin/tailnet.js publishes the Vite dev server onto the tailnet at the port compose publishes on loopback; the number lives in one place (AM_WEB_PORT).
 * Tested as a CLI, like the other bin scripts: bin/ is ESM (bin/package.json) and Jest cannot import it. `--dry-run` prints the command instead of running
 * it, so the suite never touches the real tailscaled.
 */
const CLI = join(__dirname, '..', '..', 'bin', 'tailnet.js');

function run(args: string[], env: Record<string, string> = {}, cli = CLI): SpawnSyncReturns<string> {
  const clean = { ...process.env };
  delete clean.AM_WEB_PORT;
  delete clean.AM_ENV_FILE;
  return spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { ...clean, ...env } });
}

function envFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'am-tailnet-')), '.env');
  writeFileSync(file, body);
  return file;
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

  it('refuses a port that is not a port', () => {
    const { status, stderr } = run(['up', '--dry-run'], { AM_WEB_PORT: '70000' });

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
});
