import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * bin/plugin-sync.js reinstalls this repo's plugin from the pushed HEAD. Tested mostly as a CLI (bin/ is ESM through bin/package.json, so Jest's own require
 * cannot load it; readInstall, hashTree and pruneOldVersions are imported directly, through the server's import-esm.cjs bridge, below). AM_PLUGIN_REPO and
 * AM_INSTALLED_PLUGINS point it at a throwaway repo and a fixture install record, so nothing here touches the real ~/.claude; --dry-run prints the `claude`
 * commands instead of running them, and a real run gets a stub `claude` first on PATH.
 */
const CLI = join(__dirname, '..', '..', 'bin', 'plugin-sync.js');
const PLUGIN_ID = 'audit-manager@audit-manager-marketplace';

function run(args: string[], env: Record<string, string> = {}, cli = CLI): SpawnSyncReturns<string> {
  const clean = { ...process.env };
  delete clean.AM_PLUGIN_REPO;
  delete clean.AM_INSTALLED_PLUGINS;
  delete clean.AM_CLAUDE_SETTINGS;
  // A path that does not exist, so no test reads this machine's ~/.claude/settings.json; a test that wants a declaration passes its own file.
  clean.AM_CLAUDE_SETTINGS = join(tmpdir(), 'am-plugin-no-such-settings.json');
  return spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { ...clean, ...env } });
}

/**
 * A `claude` stand-in, first on PATH, that appends each call's arguments to a log and otherwise does nothing — so a real (non-dry) run reaches the
 * post-install check without touching this machine's plugins. `onInstall` is shell run when the stub sees `plugin install`.
 */
function stubClaude(onInstall = ''): { PATH: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'am-plugin-stub-'));
  const log = join(dir, 'calls.log');
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1 $2" = "plugin install" ]; then ${onInstall || ':'}; fi\n`);
  chmodSync(bin, 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, log };
}

const calls = (log: string): string[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A pushed throwaway repo with one file under each published path, plus an install record whose copy is stale (it holds no files at all). */
function staleFixture(): Record<string, string> {
  const root = mkdtempSync(join(tmpdir(), 'am-plugin-sync-'));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(repo);
  execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.email', 'suite@example.com');
  git(repo, 'config', 'user.name', 'suite');
  for (const path of ['.claude-plugin', 'skills', 'docs', 'agents']) {
    mkdirSync(join(repo, path), { recursive: true });
    writeFileSync(join(repo, path, 'file.txt'), `${path} v1\n`);
  }
  git(repo, 'add', '.claude-plugin', 'skills', 'docs', 'agents');
  git(repo, 'commit', '-m', 'one');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '--quiet', '-u', 'origin', 'main');
  const installPath = join(root, 'cache', '0.2.0');
  mkdirSync(installPath, { recursive: true });
  const installed = join(root, 'installed_plugins.json');
  writeFileSync(
    installed,
    JSON.stringify({ version: 2, plugins: { [PLUGIN_ID]: [{ scope: 'user', installPath, version: '0.2.0', gitCommitSha: 'deadbeef' }] } })
  );
  return { AM_PLUGIN_REPO: repo, AM_INSTALLED_PLUGINS: installed };
}

/** staleFixture with its working tree left uncommitted under a published path. */
function dirtyFixture(): Record<string, string> {
  const env = staleFixture();
  writeFileSync(join(env.AM_PLUGIN_REPO, 'skills', 'file.txt'), 'skills v2, not committed\n');
  return env;
}

/** staleFixture with one local commit that origin has not seen. */
function aheadFixture(): Record<string, string> {
  const env = staleFixture();
  const repo = env.AM_PLUGIN_REPO;
  writeFileSync(join(repo, 'skills', 'file.txt'), 'skills v2\n');
  git(repo, 'commit', '--quiet', '-am', 'two, not pushed');
  return env;
}

/** staleFixture whose origin has a commit, pushed from a second clone, that the repo has not pulled. */
function behindFixture(): Record<string, string> {
  const env = staleFixture();
  const origin = git(env.AM_PLUGIN_REPO, 'remote', 'get-url', 'origin');
  const other = mkdtempSync(join(tmpdir(), 'am-plugin-sync-other-'));
  execFileSync('git', ['clone', '--quiet', origin, other]);
  git(other, 'config', 'user.email', 'suite@example.com');
  git(other, 'config', 'user.name', 'suite');
  writeFileSync(join(other, 'skills', 'file.txt'), 'skills v2 from elsewhere\n');
  git(other, 'commit', '--quiet', '-am', 'two, from another clone');
  git(other, 'push', '--quiet', 'origin', 'main');
  return env;
}

/**
 * staleFixture whose install record already matches: a copy of the published paths at HEAD's commit. `gitignore`, when given, is committed as the repo's root
 * .gitignore first, so the copy carries only what git tracks — as the marketplace's sparse checkout does.
 */
function inSyncFixture(gitignore?: string): Record<string, string> {
  const env = staleFixture();
  const repo = env.AM_PLUGIN_REPO;
  if (gitignore !== undefined) {
    writeFileSync(join(repo, '.gitignore'), gitignore);
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '--quiet', '-m', 'ignore');
    git(repo, 'push', '--quiet', 'origin', 'main');
  }
  const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
  const entry = record.plugins[PLUGIN_ID][0];
  for (const path of ['.claude-plugin', 'skills', 'docs', 'agents']) cpSync(join(repo, path), join(entry.installPath, path), { recursive: true });
  entry.gitCommitSha = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(env.AM_INSTALLED_PLUGINS, JSON.stringify(record));
  return env;
}

/**
 * Every `${CLAUDE_PLUGIN_ROOT}/…` reference under `dir` whose target is outside `published`, as `file: target`. The marketplace sparse-checkout carries
 * only the published paths, so such a reference resolves on this checkout and breaks once the plugin is installed somewhere else.
 */
function unpublishedReferences(dir: string, published: string[]): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        for (const match of readFileSync(full, 'utf8').matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s`'"()<>\]]+)/g)) {
          const target = posix.normalize(match[1]);
          if (!published.some((path) => target === path || target.startsWith(`${path}/`))) found.push(`${relative(dir, full)}: ${target}`);
        }
      }
    }
  };
  walk(dir);
  return found;
}

describe('bin/plugin-sync.js', () => {
  it('publishes the manifest, the skills, the docs and the agents the skill references point at', () => {
    const { status, stdout } = run(['--published-paths']);

    expect(status).toBe(0);
    expect(stdout.trim().split('\n')).toEqual(['.claude-plugin', 'skills', 'docs', 'agents']);
  });

  it('publishes every path a skill reaches through ${CLAUDE_PLUGIN_ROOT}', () => {
    const published = run(['--published-paths']).stdout.trim().split('\n');

    expect(unpublishedReferences(join(__dirname, '..', '..', 'skills'), published)).toEqual([]);
  });

  it('flags a skill reference to a path the plugin does not publish', () => {
    const skills = mkdtempSync(join(tmpdir(), 'am-plugin-refs-'));
    mkdirSync(join(skills, 'audit'));
    writeFileSync(
      join(skills, 'audit', 'SKILL.md'),
      'Run `node ${CLAUDE_PLUGIN_ROOT}/skills/audit/census.mjs`, read ${CLAUDE_PLUGIN_ROOT}/docs/subsystems/run-json.md, then `node ${CLAUDE_PLUGIN_ROOT}/bin/tailnet.js`.\n'
    );
    const published = run(['--published-paths']).stdout.trim().split('\n');

    expect(unpublishedReferences(skills, published)).toEqual([`${join('audit', 'SKILL.md')}: bin/tailnet.js`]);
  });

  it('names the audit-manager plugin and marketplace in a dry run', () => {
    const { status, stdout } = run(['--dry-run'], staleFixture());

    expect(status).toBe(0);
    expect(stdout.trim().split('\n')).toEqual([
      'claude plugin marketplace update audit-manager-marketplace',
      `claude plugin uninstall ${PLUGIN_ID}`,
      `claude plugin install ${PLUGIN_ID} -y`
    ]);
  });

  it.each([[['--dryrun']], [['--dry-run=false']], [['now']], [['--', '--dry-run']]])('refuses the arguments %j with the usage line and calls nothing', (args) => {
    const stub = stubClaude();

    const { status, stdout, stderr } = run(args, { ...staleFixture(), PATH: stub.PATH });

    expect(status).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toBe('usage: plugin-sync [--dry-run | --published-paths]\n');
    expect(calls(stub.log)).toEqual([]);
  });

  // publishBlocker is the guard that stops a dirty, unpushed or behind tree from being reinstalled. It is reached through the CLI because Jest cannot import
  // bin/ (ESM); each refusal must exit 1 before any `claude` command is printed, so a dropped check fails here rather than reinstalling stale work.
  it('refuses to sync a tree with uncommitted changes under a published path', () => {
    const { status, stdout, stderr } = run(['--dry-run'], dirtyFixture());

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('uncommitted changes under');
    expect(stderr).toContain('skills/file.txt');
    expect(stderr).toContain('commit these first');
  });

  it('refuses to sync a tree with commits origin has not seen', () => {
    const { status, stdout, stderr } = run(['--dry-run'], aheadFixture());

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('HEAD is 1 commit(s) ahead of origin/main');
    expect(stderr).toContain('git push');
  });

  it('refuses to sync a tree that is behind origin', () => {
    const { status, stdout, stderr } = run(['--dry-run'], behindFixture());

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('HEAD is 1 commit(s) behind origin/main');
    expect(stderr).toContain('git pull --ff-only');
  });

  it('still runs when reached through a symlink to the script', () => {
    // The skill (and a user's PATH) reach these CLIs through symlinks; a main guard comparing the unresolved argv[1] would run nothing and exit 0 silently.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'am-plugin-link-')));
    const link = join(dir, 'plugin-sync.js');
    symlinkSync(CLI, link);

    const { status, stdout } = run(['--published-paths'], {}, link);

    expect(status).toBe(0);
    expect(stdout.trim().split('\n')).toEqual(['.claude-plugin', 'skills', 'docs', 'agents']);
  });

  it('exits before any claude call when the installed copy already matches HEAD', () => {
    const env = staleFixture();
    const repo = env.AM_PLUGIN_REPO;
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    const entry = record.plugins[PLUGIN_ID][0];
    for (const path of ['.claude-plugin', 'skills', 'docs', 'agents']) cpSync(join(repo, path), join(entry.installPath, path), { recursive: true });
    entry.gitCommitSha = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(env.AM_INSTALLED_PLUGINS, JSON.stringify(record));
    const stub = stubClaude();

    const { status, stdout } = run([], { ...env, PATH: stub.PATH });

    expect(status).toBe(0);
    expect(stdout).toContain('in sync — installed v0.2.0');
    expect(calls(stub.log)).toEqual([]);
  });

  // In sync needs both halves: the same payload from an older commit still reinstalls, so the install record catches up with HEAD.
  it('reinstalls when the payload matches but the installed commit is not HEAD', () => {
    const env = inSyncFixture();
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    record.plugins[PLUGIN_ID][0].gitCommitSha = 'deadbeef';
    writeFileSync(env.AM_INSTALLED_PLUGINS, JSON.stringify(record));
    const stub = stubClaude();

    const { stdout } = run([], { ...env, PATH: stub.PATH });

    expect(stdout).not.toContain('in sync');
    expect(calls(stub.log)).toEqual([
      'plugin marketplace update audit-manager-marketplace',
      `plugin uninstall ${PLUGIN_ID}`,
      `plugin install ${PLUGIN_ID} -y`
    ]);
  });

  // The other half: the installed commit is HEAD, but the cached copy holds a stray file — the full walk of the install must still catch it.
  it('reinstalls when the installed commit is HEAD but the cached copy holds a stray file', () => {
    const env = inSyncFixture();
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    writeFileSync(join(record.plugins[PLUGIN_ID][0].installPath, 'skills', 'stray.txt'), 'left behind');
    const stub = stubClaude();

    const { stdout } = run([], { ...env, PATH: stub.PATH });

    expect(stdout).not.toContain('in sync');
    expect(calls(stub.log)).toEqual([
      'plugin marketplace update audit-manager-marketplace',
      `plugin uninstall ${PLUGIN_ID}`,
      `plugin install ${PLUGIN_ID} -y`
    ]);
  });

  // The installed copy is a sparse checkout of tracked files, so a gitignored file in the repo is never published and must not make the two payloads differ —
  // or every run reinstalls and then fails the post-install check.
  it('reports in sync when a gitignored file sits under a published path in the repo only', () => {
    const env = inSyncFixture('.DS_Store\n');
    writeFileSync(join(env.AM_PLUGIN_REPO, 'skills', '.DS_Store'), 'finder junk');
    const stub = stubClaude();

    const { status, stdout } = run([], { ...env, PATH: stub.PATH });

    expect(status).toBe(0);
    expect(stdout).toContain('in sync — installed v0.2.0');
    expect(calls(stub.log)).toEqual([]);
  });

  it('reports in sync when a gitignored directory sits under a published path in the repo only', () => {
    const env = inSyncFixture('docs/superpowers/reviews/\n');
    mkdirSync(join(env.AM_PLUGIN_REPO, 'docs', 'superpowers', 'reviews'), { recursive: true });
    writeFileSync(join(env.AM_PLUGIN_REPO, 'docs', 'superpowers', 'reviews', 'r.md'), '# a reviewer report\n');
    const stub = stubClaude();

    const { status, stdout } = run([], { ...env, PATH: stub.PATH });

    expect(status).toBe(0);
    expect(stdout).toContain('in sync — installed v0.2.0');
    expect(calls(stub.log)).toEqual([]);
  });

  it('still refuses an untracked file that is not ignored, before any claude call', () => {
    const env = inSyncFixture('.DS_Store\n');
    writeFileSync(join(env.AM_PLUGIN_REPO, 'skills', 'new.md'), 'a new skill file\n');
    const stub = stubClaude();

    const { status, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(status).toBe(1);
    expect(stderr).toContain('uncommitted changes under');
    expect(stderr).toContain('skills/new.md');
    expect(calls(stub.log)).toEqual([]);
  });

  it('refuses with the install command when the plugin is not installed', () => {
    const env = staleFixture();
    rmSync(env.AM_INSTALLED_PLUGINS);
    const stub = stubClaude();

    const { status, stdout, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(`${PLUGIN_ID} is not installed`);
    expect(stderr).toContain(`claude plugin install ${PLUGIN_ID}`);
    expect(calls(stub.log)).toEqual([]);
  });

  // The post-install check is the only thing that notices an install which "succeeded" but landed the wrong payload, or none.
  it('exits non-zero when the reinstalled copy still differs from the repo', () => {
    const env = staleFixture();
    const stub = stubClaude();

    const { status, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(calls(stub.log)).toEqual([
      'plugin marketplace update audit-manager-marketplace',
      `plugin uninstall ${PLUGIN_ID}`,
      `plugin install ${PLUGIN_ID} -y`
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain('the installed payload still differs from the repo');
  });

  it('exits non-zero when the plugin is gone after the reinstall', () => {
    const env = staleFixture();
    const stub = stubClaude(`rm -f '${env.AM_INSTALLED_PLUGINS}'`);

    const { status, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(status).toBe(1);
    expect(stderr).toContain('the plugin is no longer installed after the reinstall');
  });

  // The uninstall has already run when the install fails, so the machine is left with no plugin: the message must say so and hand over the fix, and the
  // install's own error must still propagate (a swallowed one would fall through to the post-install check and blame the payload instead).
  it('says the plugin is NOT installed and rethrows when the install fails after the uninstall', () => {
    const env = staleFixture();
    const cacheDir = join(env.AM_INSTALLED_PLUGINS, '..', 'cache');
    const stub = stubClaude('exit 1');

    const { status, stdout, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(calls(stub.log)).toEqual([
      'plugin marketplace update audit-manager-marketplace',
      `plugin uninstall ${PLUGIN_ID}`,
      `plugin install ${PLUGIN_ID} -y`
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain(`install failed after the uninstall — ${PLUGIN_ID} is NOT installed right now.`);
    expect(stderr).toContain(`  claude plugin install ${PLUGIN_ID}`);
    expect(stderr).toContain(`Command failed: claude plugin install ${PLUGIN_ID} -y`);
    expect(stderr).not.toContain('the installed payload still differs');
    expect(stdout).not.toContain('pruned');
    expect(readdirSync(cacheDir)).toEqual(['0.2.0']);
  });

  // The one path that ends in success: the stub's install lands the repo's published payload as a new version folder and records it, so the post-install
  // checks pass, main prunes the older sibling (0.2.0, the stale copy) and keeps the new one, and the user is told to restart.
  it('prunes the older version folder and prints the restart hint after a reinstall that lands the repo payload', () => {
    const env = staleFixture();
    const repo = env.AM_PLUGIN_REPO;
    const cacheDir = join(env.AM_INSTALLED_PLUGINS, '..', 'cache');
    writeFileSync(join(cacheDir, '0.2.0', 'old.txt'), 'the stale copy\n');
    const newPath = join(cacheDir, '0.3.0');
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    record.plugins[PLUGIN_ID][0] = { ...record.plugins[PLUGIN_ID][0], installPath: newPath, version: '0.3.0', gitCommitSha: git(repo, 'rev-parse', 'HEAD') };
    const after = join(env.AM_INSTALLED_PLUGINS, '..', 'after.json');
    writeFileSync(after, JSON.stringify(record));
    const stub = stubClaude(
      `mkdir -p '${newPath}' && cp -R '${repo}/.claude-plugin' '${repo}/skills' '${repo}/docs' '${repo}/agents' '${newPath}/' && cp '${after}' '${env.AM_INSTALLED_PLUGINS}'`
    );

    const { status, stdout, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(stdout).toContain(`installed v0.3.0 @ ${git(repo, 'rev-parse', '--short=7', 'HEAD')} → ${newPath}`);
    expect(stdout).toMatch(/pruned 1 stale copy\/copies: 0\.2\.0 \(/);
    expect(stdout.trim().split('\n').pop()).toBe('restart Claude Code for the new skills to load');
    expect(readdirSync(cacheDir)).toEqual(['0.3.0']);
    expect(existsSync(join(newPath, 'skills', 'file.txt'))).toBe(true);
  });

  // A project-scope record can sit beside the user one, and listed first. The sync must compare against and prune the user install only: picking the
  // project record would compare the wrong copy and, worse, prune version folders beside a project install it never reinstalled.
  it('syncs and prunes the user install when a project install is listed first', () => {
    const env = staleFixture();
    const repo = env.AM_PLUGIN_REPO;
    const root = join(env.AM_INSTALLED_PLUGINS, '..');
    const cacheDir = join(root, 'cache');
    const projectCache = join(root, 'project-cache');
    const projectPath = join(projectCache, '0.1.0');
    for (const version of ['0.0.9', '0.1.0']) {
      mkdirSync(join(projectCache, version), { recursive: true });
      writeFileSync(join(projectCache, version, 'file.txt'), version);
    }
    const project = { scope: 'project', projectPath: '/somewhere', installPath: projectPath, version: '0.1.0', gitCommitSha: 'cafef00d' };
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    record.plugins[PLUGIN_ID] = [project, record.plugins[PLUGIN_ID][0]];
    writeFileSync(env.AM_INSTALLED_PLUGINS, JSON.stringify(record));
    const newPath = join(cacheDir, '0.3.0');
    const user = { scope: 'user', installPath: newPath, version: '0.3.0', gitCommitSha: git(repo, 'rev-parse', 'HEAD') };
    const after = join(root, 'after.json');
    writeFileSync(after, JSON.stringify({ ...record, plugins: { [PLUGIN_ID]: [project, user] } }));
    const stub = stubClaude(
      `mkdir -p '${newPath}' && cp -R '${repo}/.claude-plugin' '${repo}/skills' '${repo}/docs' '${repo}/agents' '${newPath}/' && cp '${after}' '${env.AM_INSTALLED_PLUGINS}'`
    );

    const { status, stdout, stderr } = run([], { ...env, PATH: stub.PATH });

    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(stdout).toContain(`installed v0.3.0 @ ${git(repo, 'rev-parse', '--short=7', 'HEAD')} → ${newPath}`);
    expect(stdout).toMatch(/pruned 1 stale copy\/copies: 0\.2\.0 \(/);
    expect(readdirSync(cacheDir)).toEqual(['0.3.0']);
    expect(readdirSync(projectCache).sort()).toEqual(['0.0.9', '0.1.0']);
  });
});

/**
 * readInstall picks which install record the sync compares against and whose sibling version folders it prunes, so its choice among several records is
 * tested directly, through the same bridge as hashTree below.
 */
describe('readInstall', () => {
  type Entry = { scope: string; installPath: string };
  let readInstall: (installedPath: string) => Entry | undefined;

  beforeAll(async () => {
    const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<{ readInstall: typeof readInstall }>;
    ({ readInstall } = await importEsm(pathToFileURL(CLI).href));
  });

  /** An installed_plugins.json holding `plugins`, in a fresh tmpdir. */
  function record(plugins: unknown): string {
    const file = join(mkdtempSync(join(tmpdir(), 'am-plugin-record-')), 'installed_plugins.json');
    writeFileSync(file, JSON.stringify({ version: 2, plugins }));
    return file;
  }

  it('picks the user install even when a project install is listed first', () => {
    const file = record({ [PLUGIN_ID]: [{ scope: 'project', installPath: 'P' }, { scope: 'user', installPath: 'U' }] });

    expect(readInstall(file)).toEqual({ scope: 'user', installPath: 'U' });
  });

  it('falls back to the only record when there is no user install', () => {
    const file = record({ [PLUGIN_ID]: [{ scope: 'project', installPath: 'P' }] });

    expect(readInstall(file)).toEqual({ scope: 'project', installPath: 'P' });
  });

  it('returns undefined when the plugin has no record, or its record is not a list', () => {
    expect(readInstall(record({ 'other@marketplace': [{ scope: 'user', installPath: 'O' }] }))).toBeUndefined();
    expect(readInstall(record({ [PLUGIN_ID]: { scope: 'user', installPath: 'U' } }))).toBeUndefined();
  });

  it('returns undefined when the record file does not exist', () => {
    expect(readInstall(join(mkdtempSync(join(tmpdir(), 'am-plugin-record-')), 'missing.json'))).toBeUndefined();
  });
});

/** hashTree is the digest both sides of the in-sync check use; imported through the same bridge as pruneOldVersions below. */
describe('hashTree', () => {
  type HashTree = (root: string, include?: Set<string>) => string;
  let hashTree: HashTree;

  beforeAll(async () => {
    const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<{ hashTree: HashTree }>;
    ({ hashTree } = await importEsm(pathToFileURL(CLI).href));
  });

  function tree(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'am-plugin-hash-'));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return dir;
  }

  it('hashes only the included paths when given a set', () => {
    const both = tree({ 'a.txt': 'a', 'b.txt': 'b' });
    const onlyA = tree({ 'a.txt': 'a' });

    expect(hashTree(both, new Set(['a.txt']))).toBe(hashTree(onlyA));
    expect(hashTree(both)).not.toBe(hashTree(onlyA));
  });
});

/**
 * pruneOldVersions deletes sibling cache folders recursively, so its keep rule is tested directly: Jest cannot import bin/ (ESM) itself, so the module is
 * loaded through the server's import-esm.cjs bridge, the one real `import()` the suite has.
 */
describe('pruneOldVersions', () => {
  type Prune = (installPath: string, keptVersion: string) => string[];
  let prune: Prune;

  beforeAll(async () => {
    const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<{ pruneOldVersions: Prune }>;
    ({ pruneOldVersions: prune } = await importEsm(pathToFileURL(CLI).href));
  });

  /** A cache folder holding one version folder per name, each with a file in it so a recursive delete is needed. */
  function cache(...versions: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'am-plugin-cache-'));
    for (const version of versions) {
      mkdirSync(join(dir, version, 'skills'), { recursive: true });
      writeFileSync(join(dir, version, 'skills', 'file.txt'), version);
    }
    return dir;
  }

  it('keeps the installed version and removes the other version folders', () => {
    const dir = cache('0.1.0', '0.1.1', '0.2.0');

    const removed = prune(join(dir, '0.2.0'), '0.2.0');

    expect(readdirSync(dir)).toEqual(['0.2.0']);
    expect(removed.map((r) => r.split(' ')[0]).sort()).toEqual(['0.1.0', '0.1.1']);
  });

  it('keeps a folder a running session still has open', () => {
    const dir = cache('0.1.0', '0.1.1', '0.2.0');
    writeFileSync(join(dir, '0.1.1', '.in_use'), '');
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const removed = prune(join(dir, '0.2.0'), '0.2.0');
    log.mockRestore();

    expect(readdirSync(dir).sort()).toEqual(['0.1.1', '0.2.0']);
    expect(removed.map((r) => r.split(' ')[0])).toEqual(['0.1.0']);
  });

  it('leaves files beside the version folders alone', () => {
    const dir = cache('0.1.0', '0.2.0');
    writeFileSync(join(dir, '.orphaned_at'), '2026-12-01');

    prune(join(dir, '0.2.0'), '0.2.0');

    expect(readdirSync(dir).sort()).toEqual(['.orphaned_at', '0.2.0']);
  });

  it('removes nothing when the installed version has no siblings', () => {
    const dir = cache('0.2.0');

    expect(prune(join(dir, '0.2.0'), '0.2.0')).toEqual([]);
    expect(readdirSync(dir)).toEqual(['0.2.0']);
  });

  it('returns nothing when the cache folder itself is gone', () => {
    const dir = cache();
    rmSync(dir, { recursive: true });

    expect(prune(join(dir, '0.2.0'), '0.2.0')).toEqual([]);
  });
});

/** A settings.json in a fresh tmpdir declaring the marketplace with `sparsePaths`, or holding `raw` verbatim. */
function settingsFile(sparsePaths: string[] | undefined, raw?: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'am-plugin-settings-')), 'settings.json');
  const source = sparsePaths ? { source: 'github', repo: 'futin/audit-manager', sparsePaths } : { source: 'github' };
  writeFileSync(file, raw ?? JSON.stringify({ extraKnownMarketplaces: { 'audit-manager-marketplace': { source } } }));
  return file;
}

const DRY_RUN_STDOUT = [
  'claude plugin marketplace update audit-manager-marketplace',
  `claude plugin uninstall ${PLUGIN_ID}`,
  `claude plugin install ${PLUGIN_ID} -y`
];

/** The sparse-checkout hint and the absent-from-install message: read-only, never stops the sync, never reads this machine's settings. */
describe('sparse checkout hints', () => {
  type Mod = {
    missingSparsePaths(settings: unknown, marketplace?: string): string[];
    readSettings(path?: string): unknown;
    hashPublished(root: string, include?: Set<string>): string;
  };
  let mod: Mod;

  beforeAll(async () => {
    const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<Mod>;
    mod = await importEsm(pathToFileURL(CLI).href);
  });

  const declaring = (source: unknown): unknown => ({ extraKnownMarketplaces: { 'audit-manager-marketplace': { source } } });

  it('names the published paths a sparsePaths declaration leaves out, in published order', () => {
    expect(mod.missingSparsePaths(declaring({ sparsePaths: ['.claude-plugin', 'skills'] }))).toEqual(['docs', 'agents']);
  });

  it('names nothing when all four are declared, there is no sparsePaths, it is not an array, or the marketplace is not declared', () => {
    expect(mod.missingSparsePaths(declaring({ sparsePaths: ['.claude-plugin', 'skills', 'docs', 'agents'] }))).toEqual([]);
    expect(mod.missingSparsePaths(declaring({ source: 'github' }))).toEqual([]);
    expect(mod.missingSparsePaths(declaring({ sparsePaths: 'skills' }))).toEqual([]);
    expect(mod.missingSparsePaths(undefined)).toEqual([]);
    expect(mod.missingSparsePaths({})).toEqual([]);
    expect(mod.missingSparsePaths({ extraKnownMarketplaces: { other: { source: { sparsePaths: ['x'] } } } })).toEqual([]);
  });

  it('reads settings as undefined when the file is absent or not JSON, and as its object when valid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'am-plugin-settings-'));
    writeFileSync(join(dir, 'bad.json'), '{not json');
    writeFileSync(join(dir, 'good.json'), '{"a":1}');

    expect(mod.readSettings(join(dir, 'missing.json'))).toBeUndefined();
    expect(mod.readSettings(join(dir, 'bad.json'))).toBeUndefined();
    expect(mod.readSettings(join(dir, 'good.json'))).toEqual({ a: 1 });
  });

  it('changes the published digest when a file under agents/ is rewritten', () => {
    const repo = staleFixture().AM_PLUGIN_REPO;
    const before = mod.hashPublished(repo);

    writeFileSync(join(repo, 'agents', 'file.txt'), 'agents v2\n');

    expect(mod.hashPublished(repo)).not.toBe(before);
  });

  it('warns on stderr in a dry run when the declaration leaves paths out, and keeps stdout to the three commands', () => {
    const { status, stdout, stderr } = run(['--dry-run'], { ...staleFixture(), AM_CLAUDE_SETTINGS: settingsFile(['.claude-plugin', 'skills']) });

    expect(status).toBe(0);
    expect(stdout.trim().split('\n')).toEqual(DRY_RUN_STDOUT);
    expect(stderr).toContain('declares this marketplace without docs, agents —\n');
    expect(stderr).toContain('  extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths\n');
    expect(stderr).toContain('  the install will come up short of the repo until those are added there.\n');
  });

  it('gives no hint when the settings file is missing, malformed or declares sparsePaths that is not an array', () => {
    for (const settings of [join(tmpdir(), 'am-plugin-no-such.json'), settingsFile(undefined, '{not json'), settingsFile(['x'], '{"extraKnownMarketplaces":{"audit-manager-marketplace":{"source":{"sparsePaths":"skills"}}}}')]) {
      const { status, stdout, stderr } = run(['--dry-run'], { ...staleFixture(), AM_CLAUDE_SETTINGS: settings });

      expect(status).toBe(0);
      expect(stderr).not.toContain('warning:');
      expect(stdout.trim().split('\n')).toEqual(DRY_RUN_STDOUT);
    }
  });

  it('says the sparse checkout is at fault, and still exits 1, when the install lacks agents/', () => {
    const env = staleFixture();
    const repo = env.AM_PLUGIN_REPO;
    const settings = settingsFile(['.claude-plugin', 'skills', 'docs']);
    const newPath = join(env.AM_INSTALLED_PLUGINS, '..', 'cache', '0.3.0');
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    record.plugins[PLUGIN_ID][0] = { ...record.plugins[PLUGIN_ID][0], installPath: newPath, version: '0.3.0', gitCommitSha: git(repo, 'rev-parse', 'HEAD') };
    const after = join(env.AM_INSTALLED_PLUGINS, '..', 'after.json');
    writeFileSync(after, JSON.stringify(record));
    const stub = stubClaude(`mkdir -p '${newPath}' && cp -R '${repo}/.claude-plugin' '${repo}/skills' '${repo}/docs' '${newPath}/' && cp '${after}' '${env.AM_INSTALLED_PLUGINS}'`);

    const { status, stderr } = run([], { ...env, PATH: stub.PATH, AM_CLAUDE_SETTINGS: settings });

    expect(status).toBe(1);
    expect(calls(stub.log)).toEqual([
      'plugin marketplace update audit-manager-marketplace',
      `plugin uninstall ${PLUGIN_ID}`,
      `plugin install ${PLUGIN_ID} -y`
    ]);
    expect(stderr).toContain('agents is absent from the install entirely, which is the sparse checkout, not this sync. Add it here:');
    expect(stderr).toContain(`  ${settings} → extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths`);
    expect(stderr).toContain('Not known_marketplaces.json — that file is a cache reconciled from the above on the next session start.');
    expect(stderr).toContain('Then start a Claude Code session so the marketplace clone is re-sparsed, and run this again.');
  });

  it('prints no absent-from-install line when the install carries all four folders', () => {
    const env = staleFixture();
    const repo = env.AM_PLUGIN_REPO;
    const newPath = join(env.AM_INSTALLED_PLUGINS, '..', 'cache', '0.3.0');
    const record = JSON.parse(readFileSync(env.AM_INSTALLED_PLUGINS, 'utf8'));
    record.plugins[PLUGIN_ID][0] = { ...record.plugins[PLUGIN_ID][0], installPath: newPath, version: '0.3.0', gitCommitSha: git(repo, 'rev-parse', 'HEAD') };
    const after = join(env.AM_INSTALLED_PLUGINS, '..', 'after.json');
    writeFileSync(after, JSON.stringify(record));
    const stub = stubClaude(
      `mkdir -p '${newPath}' && cp -R '${repo}/.claude-plugin' '${repo}/skills' '${repo}/docs' '${repo}/agents' '${newPath}/' && cp '${after}' '${env.AM_INSTALLED_PLUGINS}'`
    );

    const { status, stderr } = run([], { ...env, PATH: stub.PATH, AM_CLAUDE_SETTINGS: settingsFile(['.claude-plugin', 'skills', 'docs', 'agents']) });

    expect(status).toBe(0);
    expect(stderr).not.toContain('absent from the install');
  });
});
