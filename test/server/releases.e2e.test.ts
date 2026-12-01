import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { findRepoRoot } from 'release-kit';
import request from 'supertest';

import { releasesRoot } from '../../server/src/releases/releases.service';
import { bootApp, makeHome } from '../fixtures';

// GET /api/releases over fixture checkouts (docs/superpowers/specs/2026-12-01-ci-release-design.md). Fixture versions are ones this repo will never carry
// (3.4.5, 3.5.0), so a reader that ignored AM_RELEASES_ROOT and read the real checkout could not pass by accident.

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const scratch: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8' }).trim();
}

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function repo(): string {
  const root = tmp('am-releases-');
  git(root, ['init', '-q', '-b', 'main']);
  return root;
}

const commit = (cwd: string, message: string) => git(cwd, ['commit', '-q', '--allow-empty', '-m', message]);
const tag = (cwd: string, name: string, message: string) => git(cwd, ['tag', '-a', name, 'HEAD', '-m', message, '--cleanup=verbatim']);

describe('releases API', () => {
  let app: NestExpressApplication;
  const saved = process.env.AM_RELEASES_ROOT;

  beforeEach(async () => {
    app = await bootApp({ AM_HOME: makeHome() });
  });
  afterEach(async () => {
    await app.close();
    if (saved === undefined) delete process.env.AM_RELEASES_ROOT;
    else process.env.AM_RELEASES_ROOT = saved;
  });
  afterAll(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  });

  const read = async (root: string) => {
    process.env.AM_RELEASES_ROOT = root;
    return (await request(app.getHttpServer()).get('/api/releases').expect(200)).body;
  };

  it('a folder that is not a checkout answers the empty shape', async () => {
    expect(await read(tmp('am-not-a-repo-'))).toEqual({ current: null, releases: [] });
  });

  it('a checkout with commits and no tags answers the empty shape', async () => {
    const root = repo();
    commit(root, 'chore: start');
    expect(await read(root)).toEqual({ current: null, releases: [] });
  });

  it('a lightweight v9.9.9 tag is not a release', async () => {
    const root = repo();
    commit(root, 'chore: start');
    git(root, ['tag', 'v9.9.9']);
    expect(await read(root)).toEqual({ current: null, releases: [] });
  });

  it('baseline only, HEAD on it', async () => {
    const root = repo();
    commit(root, 'chore: start');
    tag(root, 'v3.4.5', 'Baseline — versioning starts here');
    const body = await read(root);
    expect(body.current).toEqual({ version: '3.4.5', ahead: 0 });
    expect(body.releases).toHaveLength(1);
    expect(body.releases[0].version).toBe('3.4.5');
  });

  it('two commits past the newest tag', async () => {
    const root = repo();
    commit(root, 'chore: start');
    tag(root, 'v3.4.5', 'Baseline — versioning starts here');
    commit(root, 'feat: one (#1)');
    tag(root, 'v3.5.0', 'feat: one (#1)');
    commit(root, 'chore: two');
    commit(root, 'chore: three');
    const body = await read(root);
    expect(body.current).toEqual({ version: '3.5.0', ahead: 2 });
    expect(body.releases.map((r: { version: string }) => r.version)).toEqual(['3.5.0', '3.4.5']);
  });

  it("a linked worktree (.git is a file) reads the main checkout's tags", async () => {
    const root = repo();
    commit(root, 'chore: start');
    tag(root, 'v3.4.5', 'Baseline — versioning starts here');
    const wt = join(tmp('am-wt-parent-'), 'wt');
    git(root, ['worktree', 'add', '-q', '-b', 'side', wt]);
    commit(wt, 'chore: on the side');
    expect((await read(wt)).current).toEqual({ version: '3.4.5', ahead: 1 });
  });

  it("releasesRoot() with the env unset is this checkout's root", () => {
    delete process.env.AM_RELEASES_ROOT;
    let dir = __dirname;
    while (!existsSync(join(dir, '.git'))) dir = dirname(dir);
    expect(releasesRoot()).toBe(dir);
  });

  it('findRepoRoot answers null with no .git above', () => {
    expect(findRepoRoot(tmp('am-no-git-'))).toBeNull();
  });
});
