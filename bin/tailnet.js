#!/usr/bin/env node
/**
 * Publish the Vite dev server onto the tailnet, at the same port number it
 * holds on this machine.
 *
 *   pnpm run tailnet          # register the serve, print the phone URL
 *   pnpm run tailnet status   # what tailscaled thinks it is serving
 *   pnpm run tailnet down     # unregister what it registered
 *
 * Why a script and not a documented one-liner: the port number has to agree
 * with compose forever. compose reads AM_WEB_PORT out of .env, and a serve
 * registration typed by hand stores a *copy* of that number inside tailscaled,
 * outside this repo and outside git. Change AM_WEB_PORT the next time 5179
 * collides with another project and the copy keeps pointing at the old
 * port; the phone gets a 502 from Tailscale, which reads as a Tailscale fault
 * rather than a stale mapping. Here the number is read from the same place
 * compose reads it, and the copy is kept in step: the script records every port it registers in `tailnet.json` in the audit-manager home (AM_HOME, default
 * ~/.audit-manager), and the next `up` or `down` after a change of AM_WEB_PORT turns the old port off, as long as it still proxies to this machine's same
 * port. A port registered before the record existed, or by hand, is not in it and is never turned off: `tailscale serve status` shows it.
 *
 * Why serve at all, when a wildcard bind was already reachable over the
 * tailnet: so that compose can publish on loopback instead. The board renders
 * audit reports read out of this filesystem and has no authentication in front of it —
 * a 0.0.0.0 bind offered that to every network this laptop ever joins. With the
 * publish scoped to 127.0.0.1, tailscaled is the only route in, and the tailnet
 * is the boundary for reads. Over the tailnet the board is read-only: writes (Run, which starts an auto-mode agent session, Settings changes and repo
 * removal) are refused unless local, because the API's `tailnetWriteGuard` (server/src/host-guard.ts) answers 403 to any write carrying the
 * X-Forwarded-For header this serve's proxy adds. The one exception is the login in AM_TAILNET_LOGIN, checked against the Tailscale-User-Login header
 * tailscaled writes.
 *
 * Plain HTTP is deliberate. The listener is tailnet-only (never Funnel), and
 * the hop from the phone to this machine is WireGuard-encrypted end to end —
 * the HTTP is inside that tunnel, from tailscaled to a loopback socket. HTTPS
 * serve would buy a browser-trusted certificate at the cost of the one property
 * this script is for: --https accepts only 443, 8443 and 10000, so the tailnet
 * port could never match the local one.
 */
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { amHome } from '../skills/audit/am-home.mjs';
import { writeAtomic } from '../skills/audit/atomic-write.mjs';
import { isMain, parseCli } from '../skills/audit/cli.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Where the tailscale CLI lives. The first two are Homebrew on a Mac; the third
 * is the CLI embedded in the GUI app, which is what you have if Tailscale came
 * from the App Store — there the binary is never on PATH, and `which tailscale`
 * finding nothing is not the same as Tailscale being absent. The next two are
 * the package-manager locations on Linux, which is also where WSL lands: the
 * repo is developed on both, and a Mac-only list made `pnpm run tailnet` exit
 * 2 with "CLI not found" on a machine where tailscaled was up and serving.
 * The very last is Tailscale installed on the Windows side of WSL, where no Linux CLI exists: Windows forwards its own loopback into WSL, so a serve
 * registered there reaches the same 127.0.0.1 port.
 *
 * An absolute list rather than a PATH lookup because the App Store case has no
 * PATH entry to find, and because this script hands the result to spawnSync to
 * reconfigure the machine's network — an absolute path cannot be shadowed by
 * something earlier in a PATH this process did not set.
 */
const CLI_CANDIDATES = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/usr/bin/tailscale',
  '/usr/local/sbin/tailscale',
  '/mnt/c/Program Files/Tailscale/tailscale.exe'
];

/**
 * Read one variable out of an .env file, as compose reads it: the last assignment of the name wins, an empty one included; `export` may stand before the
 * name; `:` separates as well as `=`, whichever comes first. Deliberately not a dotenv dependency: this needs one variable, and compose's rules are the ones
 * that matter. `${...}` is not expanded — a second copy of compose's expansion rules would drift from it silently, while the unexpanded text is refused as a
 * port by name. The suite holds the table of files and the port compose gives for each.
 */
export function readEnvVar(file, name) {
  if (!existsSync(file)) return undefined;
  let value;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.search(/[=:]/);
    if (separator === -1) continue;
    if (trimmed.slice(0, separator).trim().replace(/^export[ \t]+/, '') !== name) continue;
    value = envValue(trimmed.slice(separator + 1).trim());
  }
  return value;
}

/**
 * A value as compose reads it: a quoted value is what sits between its quotes, anything after the closing quote ignored; an unquoted one ends at a
 * ` #` comment, while a `#` with no whitespace before it is part of the value (`5180#x` stays as written, and is then refused as a port).
 */
function envValue(raw) {
  const quoted = /^(['"])(.*?)\1/.exec(raw);
  if (quoted) return quoted[2];
  return raw.replace(/\s+#.*$/, '');
}

const isPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;

/**
 * The port, resolved the way compose resolves it: an exported variable wins
 * over the file even when it is empty, and an unset or empty value falls back
 * to 5179, as `${AM_WEB_PORT:-5179}` in the compose mapping does.
 * AM_ENV_FILE exists so the suite can point this at a temp file — same
 * escape hatch skills/audit/register.mjs gives with AM_HOME.
 */
export function resolveWebPort(env = process.env) {
  const file = env.AM_ENV_FILE || join(REPO_ROOT, '.env');
  const chosen = env.AM_WEB_PORT ?? readEnvVar(file, 'AM_WEB_PORT');
  const raw = chosen === undefined || chosen === '' ? '5179' : chosen;
  const port = Number(raw);
  if (!isPort(port)) {
    throw new Error(`AM_WEB_PORT is not a usable port: ${JSON.stringify(raw)}`);
  }
  return port;
}

/**
 * The tailnet side and the loopback side carry the same number on purpose:
 * tailscaled answers this machine's tailnet address, compose publishes on
 * 127.0.0.1, and the two never contend for one socket. One number per project,
 * identical wherever you type it.
 */
export const serveArgs = (port) => ['serve', '--bg', `--http=${port}`, `http://127.0.0.1:${port}`];

/** Undo the above. `off` takes the listener's port, not the target's. */
export const offArgs = (port) => ['serve', `--http=${port}`, 'off'];

/**
 * The paths findCli looks in. AM_TAILSCALE_CLI replaces the whole list with the one path it names — the suite's seam for a stub CLI, the same escape hatch
 * AM_ENV_FILE gives for the port — so a test reaches the real up/down branches without touching this machine's tailscaled, and a path that does not exist
 * gives "not found" whether or not Tailscale is installed here. It is an explicit setting in this process's own environment, not a PATH lookup, so the
 * shadowing argument above does not apply to it.
 */
function cliCandidates(env = process.env) {
  return env.AM_TAILSCALE_CLI ? [env.AM_TAILSCALE_CLI] : CLI_CANDIDATES;
}

function findCli(candidates) {
  return candidates.find((path) => existsSync(path));
}

/** A call as the script prints it: the CLI quoted when its path holds a space (the Windows one does), so the line can be pasted into a shell. */
function shown(cli = 'tailscale', args) {
  return `${cli.includes(' ') ? `"${cli}"` : cli} ${args.join(' ')}`;
}

const recordFile = () => join(amHome(), 'tailnet.json');

/** The ports this script registered and has not turned off. A missing file means none; one that cannot be used means none too, with a warning. */
function readRecord() {
  try {
    const ports = JSON.parse(readFileSync(recordFile(), 'utf8'))?.ports;
    if (!Array.isArray(ports) || !ports.every(isPort)) throw new Error('it does not hold a list of ports');
    return ports;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      process.stderr.write(
        `warning: ${recordFile()} could not be read — ${error.message}\n` +
          'Any port registered earlier is unknown here; `pnpm run tailnet status` lists them all.\n'
      );
    }
    return [];
  }
}

/** Save the record. A failure is reported and returned as an exit status rather than thrown: the serve call it follows has already happened. */
function saveRecord(ports) {
  try {
    writeAtomic(recordFile(), `${JSON.stringify({ ports })}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`could not save ${recordFile()} — ${error.message}\nA later change of AM_WEB_PORT may leave an old port served.\n`);
    return 1;
  }
}

/**
 * Which port still proxies `/` to the same port on loopback, i.e. still is the registration `up` made — asked of tailscaled once. Undefined when the answer
 * cannot be read, which is not the same as "nothing is served".
 */
function readServed(cli) {
  const { status, stdout } = spawnSync(cli, ['serve', 'status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (status !== 0) return undefined;
  try {
    const web = Object.entries(JSON.parse(stdout)?.Web ?? {});
    return (port) => web.some(([host, site]) => host.endsWith(`:${port}`) && site?.Handlers?.['/']?.Proxy === `http://127.0.0.1:${port}`);
  } catch {
    return undefined;
  }
}

/**
 * Turn off the recorded ports AM_WEB_PORT no longer names. One that is gone, or that proxies elsewhere by now, is somebody else's business and is left alone.
 * Returns the ports to keep in the record, because they may still be served, and an exit status that is not 0 when there are any.
 */
function turnOffStale(stale, port, cli) {
  if (stale.length === 0) return { kept: [], status: 0 };
  const isOurs = readServed(cli);
  const kept = [];
  let failure = 0;
  for (const old of stale) {
    if (isOurs && !isOurs(old)) continue;
    const status = isOurs ? (spawnSync(cli, offArgs(old), { stdio: 'inherit' }).status ?? 1) : 1;
    if (status === 0) {
      process.stdout.write(`stopped serving port ${old}: AM_WEB_PORT is ${port} now. To put it back:\n  ${shown(cli, serveArgs(old))}\n`);
      continue;
    }
    kept.push(old);
    failure ||= status;
    const why = isOurs ? 'tailscale refused to turn it off' : 'what tailscaled serves could not be read';
    process.stderr.write(`port ${old} may still be served: ${why}. To turn it off by hand:\n  ${shown(cli, offArgs(old))}\n`);
  }
  return { kept, status: failure };
}

/**
 * Is anything actually behind the port? serve registers happily against a dead
 * target and the failure surfaces on the phone as a bare 502, so it is worth
 * one connect attempt and a warning here. A refused connection is the answer,
 * not an error — hence the promise resolving either way.
 */
function listening(port, timeout = 400) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * This machine's MagicDNS name, so the script can print the URL to type into
 * the phone rather than leaving you to reconstruct it. Best-effort: MagicDNS
 * can be off, in which case the tailnet IP is the honest answer, and if even
 * that is unavailable the caller falls back to a placeholder.
 */
function tailnetHost(cli) {
  const { status, stdout } = spawnSync(cli, ['status', '--json'], { encoding: 'utf8' });
  if (status !== 0) return undefined;
  try {
    const self = JSON.parse(stdout).Self ?? {};
    const dns = (self.DNSName || '').replace(/\.$/, '');
    return dns || (self.TailscaleIPs ?? [])[0];
  } catch {
    return undefined;
  }
}

/**
 * serve is an operator-only operation: it edits the node's configuration, so
 * tailscaled refuses it from a user who is neither root nor the declared
 * operator. The remedy is one command, but this script will not run it — a
 * helper that silently escalates to change your machine's network config is
 * worse than an error message. Print the fix, let the human decide.
 */
function reportServeFailure(port) {
  process.stderr.write(
    [
      '',
      `tailscale refused to serve port ${port}.`,
      '',
      'If it complained about access, this user is not the tailscaled operator:',
      '  sudo tailscale set --operator=$USER',
      '',
      'If it complained about the port, something else may already hold it on',
      'the tailnet side — `pnpm run tailnet status` lists what is registered.',
      ''
    ].join('\n')
  );
}

async function up(port, cli, dryRun) {
  const recorded = readRecord();
  const stale = recorded.filter((old) => old !== port);
  if (dryRun) {
    for (const args of [serveArgs(port), ...stale.map(offArgs)]) process.stdout.write(`${shown(cli, args)}\n`);
    return 0;
  }

  if (!(await listening(port))) {
    // Not fatal: registering before the stack is up is a reasonable order to
    // work in, and the registration persists. Worth saying out loud, though,
    // because the symptom on the phone gives no hint of the cause.
    process.stdout.write(
      `warning: nothing is listening on 127.0.0.1:${port} — start the stack with \`pnpm run docker:up\`\n`
    );
  }

  const { status } = spawnSync(cli, serveArgs(port), { stdio: 'inherit' });
  if (status !== 0) {
    reportServeFailure(port);
    return status ?? 1;
  }

  // Recorded before the old ports are touched, so an interrupted run forgets neither.
  let saved = recorded.includes(port) ? 0 : saveRecord([...stale, port]);
  const swept = turnOffStale(stale, port, cli);
  if (swept.kept.length < stale.length) saved = saveRecord([...swept.kept, port]);

  const host = tailnetHost(cli) ?? '<this-machine>.<your-tailnet>.ts.net';
  process.stdout.write(`\nserving http://${host}:${port} to your tailnet\n`);
  // The Mac being awake is the actual day-to-day failure mode, and no amount of
  // correct configuration survives it.
  process.stdout.write('reachable from anywhere you are logged into the tailnet, while this Mac is awake\n');
  return swept.status || saved;
}

function down(port, cli, dryRun) {
  const recorded = readRecord();
  const stale = recorded.filter((old) => old !== port);
  // With a record, a configured port that is not in it was never registered, and turning it off would only fail.
  const own = recorded.length === 0 || recorded.includes(port) ? [port] : [];
  if (dryRun) {
    for (const old of [...own, ...stale]) process.stdout.write(`${shown(cli, offArgs(old))}\n`);
    return 0;
  }

  const kept = [];
  let failure = 0;
  for (const current of own) {
    const { status } = spawnSync(cli, offArgs(current), { stdio: 'inherit' });
    if (status === 0) continue;
    failure = status ?? 1;
    reportServeFailure(current);
    process.stderr.write(`To turn it off by hand:\n  ${shown(cli, offArgs(current))}\n`);
    if (recorded.includes(current)) kept.push(current);
  }
  const swept = turnOffStale(stale, port, cli);
  kept.push(...swept.kept);
  const saved = kept.length < recorded.length ? saveRecord(kept) : 0;
  return failure || swept.status || saved;
}

async function status(port, cli, dryRun) {
  if (dryRun) {
    process.stdout.write(`${shown(cli, ['serve', 'status'])}\n`);
    return 0;
  }
  spawnSync(cli, ['serve', 'status'], { stdio: 'inherit' });
  const alive = await listening(port);
  process.stdout.write(`\n127.0.0.1:${port}: ${alive ? 'listening' : 'nothing there'}\n`);
  for (const old of readRecord().filter((recorded) => recorded !== port)) {
    process.stdout.write(`port ${old} was registered earlier and AM_WEB_PORT is ${port} now: the next \`pnpm run tailnet\` or \`down\` turns it off\n`);
  }
  return 0;
}

const COMMANDS = { up, down, status };
const USAGE = 'usage: tailnet [up|down|status] [--dry-run]\n';

async function main(argv) {
  // Strict, so that a mistyped --dry-run does not change the serve.
  const parsed = parseCli(argv, { 'dry-run': { type: 'boolean' } });
  if (!parsed || parsed.positionals.length > 1) {
    process.stderr.write(USAGE);
    return 2;
  }
  const dryRun = parsed.values['dry-run'] === true;
  const command = parsed.positionals[0] ?? 'up';

  if (!Object.hasOwn(COMMANDS, command)) {
    process.stderr.write(`unknown command: ${command}\n${USAGE}`);
    return 2;
  }

  let port;
  try {
    port = resolveWebPort();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  // Resolved after the port so that --dry-run works on a machine without
  // Tailscale at all: the command it would run is a fact about this repo's
  // configuration, not about what happens to be installed.
  const candidates = cliCandidates();
  const cli = findCli(candidates);
  if (!cli && !dryRun) {
    process.stderr.write(
      `tailscale CLI not found. Looked in:\n${candidates.map((p) => `  ${p}`).join('\n')}\n`
    );
    return 2;
  }

  return COMMANDS[command](port, cli, dryRun);
}

// Guarded so importing this module (the suite does) runs nothing; isMain is the skill's shared entry guard, which realpaths argv[1] for the symlink.
if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
