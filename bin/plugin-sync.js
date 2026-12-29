#!/usr/bin/env node
// Reinstalls this repo's own plugin into ~/.claude/plugins so the installed
// copy of the skills matches what this repo has published.
//
// It exists because a plugin install is a *copy*, not a link: editing
// skills/ changes nothing for the running Claude Code until the plugin is
// reinstalled, and the drift is silent — the audit skill can gain a step
// while the installed copy keeps running the old one, with nothing
// anywhere saying so.
//
// The marketplace source is the GitHub repo, sparse-checked out to the paths below, so what lands is a few hundred KB of tracked files rather than the whole
// working tree — node_modules and the app's build output included, because the plugin CLI honours no ignore file at all. It also rejects a file:// source,
// so a local-only git source is not on the table.
//
// The price of a git source is git's own rule: the installer sees committed,
// pushed work and nothing else. So this script refuses to run on anything
// less rather than installing stale code and reporting success. It never
// commits and never pushes on its own — when to publish is the user's call.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMain, parseCli } from '../skills/audit/cli.mjs';

const USAGE = 'usage: plugin-sync [--dry-run | --published-paths]';

export const PLUGIN_ID = 'audit-manager@audit-manager-marketplace';
export const MARKETPLACE = 'audit-manager-marketplace';

// The paths the marketplace sparse-checkout carries, and therefore the only paths a skill may reach at runtime. Anything a skill names through
// ${CLAUDE_PLUGIN_ROOT} has to live under one of these — a reference outside them is broken the moment the plugin is installed, and broken only on someone
// else's machine, which is the worst place to find out.
//
// `docs` is here because the skill's references point at docs/subsystems/run-json.md. The board (server/, client/, shared/, bin/) is deliberately not
// published: it runs from this checkout, not from the plugin copy. `agents` is the plugin's own agent folder (agents/auditor.md, the agent /audit
// dispatches its auditors as): Claude Code loads it from the installed copy, so it has to be carried. This list is only this script's half — each
// machine's sparse declaration (settings.json extraKnownMarketplaces.<marketplace>.source.sparsePaths) is the other, and missingSparsePaths below
// names what that one leaves out.
export const PUBLISHED_PATHS = ['.claude-plugin', 'skills', 'docs', 'agents'];

// Both overridable so the suite can drive a throwaway repo and a fixture
// install record instead of this machine's real ones — the same reason
// tailnet.js takes AM_ENV_FILE.
const REPO_ROOT = process.env.AM_PLUGIN_REPO || resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLED =
  process.env.AM_INSTALLED_PLUGINS || join(homedir(), '.claude', 'plugins', 'installed_plugins.json');

const SETTINGS = process.env.AM_CLAUDE_SETTINGS || join(homedir(), '.claude', 'settings.json');

const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const git = (args, cwd = REPO_ROOT) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// Hashes path + bytes, not just bytes, so a rename or a deletion changes the
// digest too. Sorted, because readdir order is not a promise.
//
// `include`, when given, is a set of root-relative paths (forward slashes): only walked files in it are hashed. The repo side passes publishableFiles() so a
// gitignored file — never published, so never in the installed copy — cannot make the two sides differ.
export function hashTree(root, include) {
  if (!existsSync(root)) return '';
  const toRel = (file) => relative(root, file).split('\\').join('/');
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (!include || include.has(toRel(full)))) files.push(full);
    }
  };
  walk(root);
  const digest = createHash('sha256');
  for (const file of files.sort()) {
    digest.update(toRel(file));
    digest.update('\0');
    digest.update(readFileSync(file));
    digest.update('\0');
  }
  return digest.digest('hex');
}

/**
 * One digest over everything the plugin ships. Hashing only skills/ would
 * miss a docs/ edit, and those are files the skill's references name at runtime —
 * a stale one fails inside somebody's audit rather than here.
 */
export function hashPublished(root, include) {
  const digest = createHash('sha256');
  for (const path of PUBLISHED_PATHS) {
    // Scope the root-relative set to this path, since hashTree sees paths relative to join(root, path).
    const scoped = include && new Set([...include].filter((f) => f.startsWith(`${path}/`)).map((f) => f.slice(path.length + 1)));
    digest.update(path);
    digest.update('\0');
    digest.update(hashTree(join(root, path), scoped));
    digest.update('\0');
  }
  return digest.digest('hex');
}

/**
 * The files git would publish under PUBLISHED_PATHS, as repo-relative paths: tracked plus untracked-but-not-ignored, so only ignored files drop out. That
 * matches the dirty check, which leaves ignored files out too — an untracked skill file still changes the hash and is refused as uncommitted, and a tracked
 * file deleted from disk is listed but absent, so the hash still changes. Not `git ls-tree HEAD`: the in-sync check must see uncommitted edits to tracked
 * files, which only the working tree has.
 */
export function publishableFiles(repoRoot) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...PUBLISHED_PATHS], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  return new Set(out.split('\0').filter(Boolean));
}

// The installed record is the only thing that knows where the copy landed
// and which commit it came from; neither is reconstructable from the repo
// once the two have drifted.
export function readInstall(installedPath = INSTALLED) {
  if (!existsSync(installedPath)) return undefined;
  const entries = JSON.parse(readFileSync(installedPath, 'utf8'))?.plugins?.[PLUGIN_ID];
  if (!Array.isArray(entries)) return undefined;
  return entries.find((entry) => entry.scope === 'user') ?? entries[0];
}

// The parsed Claude settings, or undefined when the file is absent, unreadable or not JSON — a hint must never stop the sync.
export function readSettings(settingsPath = SETTINGS) {
  try {
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch {
    return undefined;
  }
}

// The published paths this machine's marketplace declaration leaves out of its sparse checkout, in PUBLISHED_PATHS order. Read-only: it never edits settings
// or the registration. No sparsePaths array (no key means a whole-repo clone), or anything missing on the way to it, means nothing is left out.
export function missingSparsePaths(settings, marketplace = MARKETPLACE) {
  const sparse = settings?.extraKnownMarketplaces?.[marketplace]?.source?.sparsePaths;
  if (!Array.isArray(sparse)) return [];
  return PUBLISHED_PATHS.filter((path) => !sparse.includes(path));
}

// Returns the reason this tree cannot be published, or undefined when it
// can. Split out from main so the suite can drive it through a repo it built
// itself rather than by breaking this one.
export function publishBlocker({ dirty, ahead, behind }) {
  if (dirty.length > 0) {
    return (
      `uncommitted changes under ${PUBLISHED_PATHS.join('/, ')}/:\n${dirty.map((f) => `  ${f}`).join('\n')}\n` +
      'The installer reads git, not the working tree — commit these first.'
    );
  }
  if (ahead > 0) {
    return `HEAD is ${ahead} commit(s) ahead of origin/main. The marketplace clones from GitHub, so push first:\n  git push`;
  }
  if (behind > 0) {
    return `HEAD is ${behind} commit(s) behind origin/main — pull before syncing, or the install will move backwards:\n  git pull --ff-only`;
  }
  return undefined;
}

function du(dir) {
  try {
    return execFileSync('du', ['-sh', dir], { encoding: 'utf8' }).split('\t')[0].trim();
  } catch {
    return '?';
  }
}

// Every `directory` install left a full 689MB copy of the repo behind and
// nothing else reaps them; .orphaned_at markers expire on their own schedule
// and `claude plugin prune` prunes auto-installed dependencies, not cache
// versions. The sparse source makes new copies small, but the fat ones from
// before are still on disk, so the prune stays.
export function pruneOldVersions(installPath, keptVersion) {
  const versionsDir = dirname(installPath);
  if (!existsSync(versionsDir)) return [];
  const removed = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === keptVersion) continue;
    const stale = join(versionsDir, entry.name);
    // .in_use marks a copy some running session still has open. Leaving it
    // is the conservative call: a stale directory costs disk, a yanked one
    // costs somebody's session mid-command.
    if (existsSync(join(stale, '.in_use'))) {
      console.log(`  kept ${entry.name} (${du(stale)}, .in_use — a session still has it open)`);
      continue;
    }
    const size = du(stale);
    rmSync(stale, { recursive: true, force: true });
    removed.push(`${entry.name} (${size})`);
  }
  return removed;
}

function main(argv) {
  // Checked before anything is read: a mistyped --dry-run must not reinstall the plugin.
  const parsed = parseCli(argv, { 'dry-run': { type: 'boolean' }, 'published-paths': { type: 'boolean' } });
  if (!parsed || parsed.positionals.length > 0) {
    console.error(USAGE);
    process.exit(2);
  }
  // Printed rather than hard-coded anywhere else: test/bin/plugin-sync.test.ts
  // asks the script itself for this list and then checks every
  // ${CLAUDE_PLUGIN_ROOT}/… reference in skills/ against it, so the sparse
  // paths and the skills cannot drift apart.
  if (parsed.values['published-paths']) {
    console.log(PUBLISHED_PATHS.join('\n'));
    return;
  }
  const dryRun = parsed.values['dry-run'] === true;

  const install = readInstall();
  if (!install) {
    console.error(`${PLUGIN_ID} is not installed. Install it once, then this script keeps it current:`);
    console.error(`  claude plugin install ${PLUGIN_ID}`);
    process.exit(1);
  }

  const head = git(['rev-parse', 'HEAD']);
  // Repo side filtered to what git would publish; both installed-side hashes stay unfiltered — that copy is a sparse checkout of tracked files, and a full
  // walk there still catches a stray file in it.
  const repoHash = hashPublished(REPO_ROOT, publishableFiles(REPO_ROOT));

  if (hashPublished(install.installPath) === repoHash && install.gitCommitSha === head) {
    console.log(`in sync — installed v${install.version} is ${head.slice(0, 7)}, same payload as the working tree`);
    return;
  }

  // origin is the marketplace's actual source, so its idea of main is what
  // gets installed. Fetch before comparing, or a stale ref makes a pushed
  // tree look unpushed.
  git(['fetch', '--quiet', 'origin', 'main']);
  const blocker = publishBlocker({
    dirty: git(['status', '--porcelain', '--', ...PUBLISHED_PATHS]).split('\n').filter(Boolean),
    ahead: Number(git(['rev-list', '--count', 'origin/main..HEAD'])),
    behind: Number(git(['rev-list', '--count', 'HEAD..origin/main']))
  });
  if (blocker) {
    console.error(blocker);
    process.exit(1);
  }

  const commands = [
    ['plugin', 'marketplace', 'update', MARKETPLACE],
    // Not `plugin update`: that command compares the version in plugin.json
    // and stops at "already at the latest version (0.1.3)" however far
    // origin/main has moved past the commit that version was cut from. The
    // cache directory is keyed by version, so the only alternative is a
    // patch bump on every skills edit — another commit and another push
    // before anything installs. Uninstall + install re-clones and lands
    // whatever HEAD says, and it is cheap precisely because the source is
    // sparse.
    ['plugin', 'uninstall', PLUGIN_ID],
    ['plugin', 'install', PLUGIN_ID, '-y']
  ];
  const left = missingSparsePaths(readSettings());
  if (left.length > 0) {
    console.error(`warning: ${SETTINGS} declares this marketplace without ${left.join(', ')} —`);
    console.error(`  extraKnownMarketplaces.${MARKETPLACE}.source.sparsePaths`);
    console.error('  the install will come up short of the repo until those are added there.');
  }
  if (dryRun) {
    for (const args of commands) console.log(`claude ${args.join(' ')}`);
    return;
  }

  const run = (args) => execFileSync('claude', args, { stdio: 'inherit' });
  run(commands[0]);
  run(commands[1]);
  try {
    run(commands[2]);
  } catch (error) {
    // The uninstall already happened, so a failure here leaves the machine
    // with no plugin at all. Say so plainly and hand over the one command
    // that fixes it, rather than letting a stack trace imply a smaller mess.
    console.error(`install failed after the uninstall — ${PLUGIN_ID} is NOT installed right now.`);
    console.error(`  claude plugin install ${PLUGIN_ID}`);
    throw error;
  }

  const after = readInstall();
  if (!after) {
    console.error('the plugin is no longer installed after the reinstall');
    process.exit(1);
  }
  if (hashPublished(after.installPath) !== repoHash) {
    console.error(`the installed payload still differs from the repo at ${after.installPath}`);
    console.error(`installed commit ${after.gitCommitSha?.slice(0, 7) ?? 'unknown'}, repo HEAD ${head.slice(0, 7)}`);
    const absent = PUBLISHED_PATHS.filter((path) => !isDirectory(join(after.installPath, path)));
    if (absent.length > 0) {
      const many = absent.length > 1;
      console.error(
        `${absent.join(', ')} ${many ? 'are' : 'is'} absent from the install entirely, which is the sparse checkout, not this sync. ` +
          `Add ${many ? 'them' : 'it'} here:`,
      );
      console.error(`  ${SETTINGS} → extraKnownMarketplaces.${MARKETPLACE}.source.sparsePaths`);
      console.error('Not known_marketplaces.json — that file is a cache reconciled from the above on the next session start.');
      console.error('Then start a Claude Code session so the marketplace clone is re-sparsed, and run this again.');
    }
    process.exit(1);
  }

  console.log(
    `installed v${after.version} @ ${after.gitCommitSha?.slice(0, 7) ?? '?'} → ${after.installPath} (${du(after.installPath)})`
  );
  const removed = pruneOldVersions(after.installPath, after.version);
  if (removed.length > 0) console.log(`pruned ${removed.length} stale copy/copies: ${removed.join(', ')}`);
  console.log('restart Claude Code for the new skills to load');
}

// Guarded so importing this module (the suite does) runs nothing; isMain is the skill's shared entry guard, which realpaths argv[1] for the symlink.
if (isMain(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
