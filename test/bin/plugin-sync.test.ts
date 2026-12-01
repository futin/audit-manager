import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * bin/plugin-sync.js reinstalls this repo's plugin from the pushed HEAD. Tested as a CLI (bin/ is ESM through bin/package.json, Jest cannot import it).
 * AM_PLUGIN_REPO and AM_INSTALLED_PLUGINS point it at a throwaway repo and a fixture install record, so nothing here touches the real ~/.claude; --dry-run
 * prints the `claude` commands instead of running them.
 */
const CLI = join(__dirname, '..', '..', 'bin', 'plugin-sync.js');
const PLUGIN_ID = 'audit-manager@audit-manager-marketplace';

function run(args: string[], env: Record<string, string> = {}, cli = CLI): SpawnSyncReturns<string> {
  const clean = { ...process.env };
  delete clean.AM_PLUGIN_REPO;
  delete clean.AM_INSTALLED_PLUGINS;
  return spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { ...clean, ...env } });
}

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
  for (const path of ['.claude-plugin', 'skills', 'docs']) {
    mkdirSync(join(repo, path), { recursive: true });
    writeFileSync(join(repo, path, 'file.txt'), `${path} v1\n`);
  }
  git(repo, 'add', '.claude-plugin', 'skills', 'docs');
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

describe('bin/plugin-sync.js', () => {
  it('publishes the manifest, the skills and the docs the skill references point at', () => {
    const { status, stdout } = run(['--published-paths']);

    expect(status).toBe(0);
    expect(stdout.trim().split('\n')).toEqual(['.claude-plugin', 'skills', 'docs']);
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
    expect(stdout.trim().split('\n')).toEqual(['.claude-plugin', 'skills', 'docs']);
  });
});
