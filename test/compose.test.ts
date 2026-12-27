import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The compose file is the board's only exposure to the network and its only read access to the audited repos, so the invariants are asserted against the text:
 * everything published is loopback-only, the projects tree is read-only, and the one database service publishes no port.
 */
const ROOT = join(__dirname, '..');
const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
const env = readFileSync(join(ROOT, '.env.example'), 'utf8');
const lines = compose.split('\n');

/** Comments removed, so prose that explains a rule does not satisfy or break the assertion about it. */
const code = lines.filter((line) => !line.trim().startsWith('#'));

const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * The lines under each `ports:` key, one list per key, whatever YAML form they take: deeper than the key, or a list item at the key's own indent. The item's
 * dash may stand alone on its line, with the entry below it.
 */
function portBlocks(): string[][] {
  const blocks: string[][] = [];
  let key: number | null = null;
  for (const line of code.filter((l) => l.trim() !== '')) {
    if (key !== null && (indentOf(line) > key || (indentOf(line) === key && /^-(\s|$)/.test(line.trim())))) blocks[blocks.length - 1].push(line.trim());
    else if (line.trim() === 'ports:') {
      key = indentOf(line);
      blocks.push([]);
    } else key = null;
  }
  return blocks;
}

describe('docker-compose.yml', () => {
  it('publishes every port on loopback only', () => {
    // A quoted key or an inline list (`ports: [...]`) would hide its entries from `portBlocks`, so the bare key is the only spelling allowed.
    for (const line of code.filter((l) => /\bports\b/.test(l))) expect(line.trim()).toBe('ports:');

    const blocks = portBlocks();
    // Guard the guard: a key whose entries went unread, or a restructure that stopped matching, would leave a vacuous assertion.
    for (const block of blocks) expect(block).not.toEqual([]);
    const published = blocks.flat();
    expect(published).toHaveLength(2);
    // One allowed form, so an unquoted, double-quoted or long-form (`published:`) entry fails here instead of going unseen.
    for (const entry of published) expect(entry).toMatch(/^- '127\.0\.0\.1:[^']+:\d+'$/);
  });

  it('mounts the projects tree read-only', () => {
    const mount = code.find((line) => line.includes('AM_PROJECTS_ROOT:-') && line.trim().startsWith('- '));

    expect(mount).toBeDefined();
    expect(mount!.trim()).toMatch(/:ro$/);
  });

  it('mounts AM_HOME read-write at the same path, and passes it to the server', () => {
    const mount = code.find((line) => line.trim() === '- ${AM_HOME:-${HOME}/.audit-manager}:${AM_HOME:-${HOME}/.audit-manager}');

    expect(mount).toBeDefined();
    expect(code.some((line) => line.trim() === 'AM_HOME: ${AM_HOME:-${HOME}/.audit-manager}')).toBe(true);
  });

  it('passes the dashboard settings through to the server', () => {
    for (const name of ['AM_AGENTS_URL', 'AM_AGENTS_PUBLIC_URL', 'AM_AGENTS_TOKEN']) {
      expect(code.some((line) => line.trim().startsWith(`${name}: $\{${name}:-`))).toBe(true);
    }
  });

  it('passes the tailnet login through to the server, empty by default', () => {
    // Empty keeps the board read-only over the tailnet for everyone (`tailnetWriteGuard`).
    const server = code.slice(code.indexOf('  server:'), code.indexOf('  db:'));
    expect(server.some((line) => line.trim() === 'AM_TAILNET_LOGIN: ${AM_TAILNET_LOGIN:-}')).toBe(true);
  });

  it('runs the evidence database as a db service with no published port, and hands the server its URL', () => {
    const db = code.slice(code.indexOf('  db:'), code.indexOf('  client:'));
    expect(db.some((line) => line.trim() === 'image: postgres:17')).toBe(true);
    expect(db.some((line) => line.trim() === 'ports:')).toBe(false);
    // The password rides in PGPASSWORD, never in the URL: a `/`, `#` or `?` in it would make the URL unparseable.
    expect(code.some((line) => line.trim() === 'AM_PG_URL: postgres://audit_manager@db:5432/audit_manager')).toBe(true);
    expect(code.some((line) => line.trim().startsWith('PGPASSWORD: ${AM_PG_PASSWORD:-'))).toBe(true);
    expect(code.some((line) => line.includes('AM_PG_URL') && line.includes('${'))).toBe(false);
  });

  it('checks the database over TCP, which the first-run init server does not answer', () => {
    // A restore starts `db` with `up --wait`; on a new volume the socket answers before the image restarts the server.
    expect(code.some((line) => line.trim() === "test: ['CMD-SHELL', 'pg_isready -h 127.0.0.1 -U audit_manager -d audit_manager']")).toBe(true);
  });

  it('has no mongo service', () => {
    expect(code.join('\n')).not.toMatch(/mongo/i);
  });

  it('pins the project name, so volume names do not depend on the checkout folder', () => {
    expect(code).toContain('name: audit-manager');
  });

  it('binds 0.0.0.0 only inside the compose services', () => {
    // The wildcard bind is right inside a container (the published port is the loopback one) and wrong everywhere a host process runs.
    expect(code.filter((line) => line.includes('HOST: 0.0.0.0')).map((line) => line.trim()).sort()).toEqual(['HOST: 0.0.0.0', 'WEB_HOST: 0.0.0.0']);
    for (const file of ['server/src/main.ts', 'vite.config.ts', 'bin/tailnet.js']) {
      const source = readFileSync(join(ROOT, file), 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join('\n');
      expect(source).not.toMatch(/0\.0\.0\.0/);
    }
  });
});

describe('.env.example', () => {
  it('names every variable compose reads', () => {
    // Read out of the compose text, so a new variable is covered the day it is added. HOME is the shell's own, never set in .env.
    const read = [...new Set([...code.join('\n').matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1]))].filter((name) => name !== 'HOME');
    // Guard the guard: a pattern that stopped matching would leave nothing to check.
    expect(read).toEqual(expect.arrayContaining(['AM_WEB_PORT', 'AM_TAILNET_LOGIN']));
    // Its own `NAME=` line, commented out or not: a mention in the prose is not an entry to fill in.
    expect(read.filter((name) => !new RegExp(`^(# )?${name}=`, 'm').test(env))).toEqual([]);
  });
});
