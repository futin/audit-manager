#!/usr/bin/env node
// `node bin/ci-scope.js` — CI's one check command (`.github/workflows/ci.yml`, docs/workflows/ci.md §Scoped checks), ported from backlog-manager's
// `scripts/ci-scope.mjs`. It reads which files the PR changes and runs only what those files can break: a docs-only PR (docs, audits, any other `*.md`)
// runs the few suites that read the changed files, a skills-only PR runs the node skill suite plus the Jest suites that read or import skills, by themselves
// or through a helper under `test/`, and anything else runs `pnpm typecheck`, `pnpm build` and `pnpm test` exactly as before. A skills change that reaches a
// script the app uses (`server/src/skill/skill.ts`, `bin/*.js`), directly or through other skill scripts, is such an "anything else".
//
// Why: most PRs here are `/improve` rounds whose measure PR changes only `audits/`, and docs-sync passes that change only docs — files typecheck and build
// never see (tsconfig covers server/ shared/ client/ test/ only) and most suites never read.
//
// The decision is taken INSIDE the `checks` job, never by skipping it: a skipped job reports success for the same head sha, so a title edit after a red run
// would turn the PR green. The scope is a function of the PR's diff alone, so the `edited` re-run reaches the same verdict the first run did.
//
// Every doubt resolves to the full run: a push to main (the post-merge backstop), a missing or odd merge commit, a failed fetch, an empty diff, and any path
// the rules below do not name. What a narrower run can still miss is a suite, or an app use of a skill script, that spells its file through a computed path:
// the scan reads quoted names, so that one passes the PR and fails the push run on main.
//
// Local `pnpm test` is untouched. `--dry-run` prints the plan without running it, and `--files <paths…>` (ending at the next `--` flag) replaces the PR
// diff, so a scope can be checked by hand: `node bin/ci-scope.js --dry-run --files docs/workflows/ci.md`. Any other argument exits 2 and runs nothing.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMain, parseCli } from '../skills/audit/cli.mjs';

const USAGE = 'usage: ci-scope [--dry-run] [--files <path>...]';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Checked first, and they win over the extension: these change how the suites run (Jest's own tree, the workflow, the tests-sync plan) or are this file,
// so no subset of the suites can vouch for them. `.github/pull_request_template.md` is a .md file and still lands here.
const FULL_PREFIXES = ['test/', '.github/', '.tests-sync/', 'bin/'];
// A plugin agent (agents/auditor.md) is pinned by a node suite under skills/, so the skills run vouches for it.
const SKILLS_PREFIXES = ['skills/', 'agents/'];
// Docs by location whatever the extension: `audits/` holds the audit skill's records (`*.md` reports, `*.json` run records, `coverage.json`), which the
// board reads at run time from the registry and no suite reads from this repo's own tree. Code under `docs/` (`docs/design/render-mocks.mjs`) is not docs.
const DOCS_PREFIXES = ['docs/', 'audits/'];
const CODE = /\.[cm]?[jt]sx?$/;
// The app's own code, where a quoted skill script name means the app uses that script.
const APP_ROOTS = ['server/src', 'shared', 'client/src', 'bin'];
const APP_CODE = /\.(ts|tsx|js|cjs)$/;

// 'docs' | 'skills' | 'full' for one repo-relative path.
export function classify(file) {
  if (FULL_PREFIXES.some((p) => file.startsWith(p))) return 'full';
  if (SKILLS_PREFIXES.some((p) => file.startsWith(p))) return 'skills';
  if (CODE.test(file)) return 'full';
  if (DOCS_PREFIXES.some((p) => file.startsWith(p)) || file.endsWith('.md')) return 'docs';
  return 'full';
}

// The scope of a whole change: the widest of its files'. No file list at all (not a PR, or the diff could not be read) and an empty one are both `full` —
// an empty diff is not a reason to run nothing, it is a sign the diff was read wrong.
export function scopeOf(files) {
  if (!files || files.length === 0) return 'full';
  const kinds = new Set(files.map(classify));
  if (kinds.has('full')) return 'full';
  return kinds.has('skills') ? 'skills' : 'docs';
}

// The names a suite could reach a changed file by. `rooted` are paths from the repo root: under `wide`, every leading directory (`skills`,
// `skills/audit`, …) — a skills change is run broadly, since the whole node suite runs beside it anyway; otherwise only the parent directory and the file
// itself, because a docs PR is where the saving is, and `docs` alone names every doc. `base` is the basename. `parent` is the parent directory's own name,
// narrow mode only — what a suite reading a whole directory spells (`join(ROOT, 'docs', 'design', 'mockups')`, then a readdir).
export function pathTokens(file, { wide = false } = {}) {
  const parts = file.split('/');
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  return {
    rooted: wide ? prefixes : prefixes.slice(-2),
    base: parts[parts.length - 1],
    parent: !wide && parts.length > 1 ? parts[parts.length - 2] : null
  };
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A source without its comment lines: a name that stands only in prose is not a use.
const codeOf = (source) =>
  source
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');

// Whether a suite's source names a changed file as a path piece. A rooted token must START at a quote or `../` — `'skills'`, `'../skills/x.mjs'`,
// `'docs/a.md'` — so `'../server/src/skill/x'` is not a reference to the root `skills/`. The parent name must start at a quote too (a `join` segment); the
// basename may also follow a slash, as in `'../../CLAUDE.md'`. All must END at a quote or a slash, so `mydocs` and `docsy` do not count. Comment lines
// are dropped first. A heuristic, deliberately generous: a suite picked wrongly costs seconds, and one missed is caught by the push run on main.
export function mentions(source, files, options) {
  const code = codeOf(source);
  const end = `(?=['"\`/])`;
  return files.some((file) => {
    const { rooted, base, parent } = pathTokens(file, options);
    return (
      rooted.some((t) => new RegExp(`(['"\`]|\\.\\./)${escape(t)}${end}`).test(code)) ||
      new RegExp(`['"\`/]${escape(base)}${end}`).test(code) ||
      (parent !== null && new RegExp(`['"\`]${escape(parent)}${end}`).test(code))
    );
  });
}

// The suites (`{ file, source }`) that name any changed file.
export function selectSuites(changed, suites, options) {
  return suites.filter((s) => mentions(s.source, changed, options)).map((s) => s.file);
}

// The paths a relative specifier may spell a file by: a `.mjs` only in full, `test/seed.ts` also as `test/seed`.
const spellings = (file) => [file, file.replace(/\.(tsx?|c?js)$/, ''), file.replace(/\/index\.(tsx?|c?js)$/, '')];

// `files` plus every source (`{ file, source }`) that imports one of them, directly or through other sources. An import is any quoted relative specifier
// outside comment lines, so a literal `import()` and a `require()` count. A declaration file stands for its module: `x.d.mts` comes back as `x.mjs`.
export function importersOf(files, sources) {
  const reached = new Set(files.map((f) => f.replace(/\.d\.mts$/, '.mjs')));
  const targets = new Set([...reached].flatMap(spellings));
  let left = sources.map(({ file, source }) => ({
    file,
    imports: [...codeOf(source).matchAll(/['"`](\.\.?\/[^'"`\s]+)(?=['"`])/g)].map((m) => posix.join(posix.dirname(file), m[1]))
  }));
  for (;;) {
    const found = left.filter((s) => s.imports.some((i) => targets.has(i)));
    if (found.length === 0) return [...reached];
    for (const { file } of found) {
      reached.add(file);
      for (const t of spellings(file)) targets.add(t);
    }
    left = left.filter((s) => !found.includes(s));
  }
}

const baseOf = (file) => posix.basename(file);

// The base names of the `.mjs` files a source quotes, alone or at the end of a plain path. A text with anything else in it, such as the shell command
// `node "$AUDIT/x.mjs" .`, is no such name.
const quotedScripts = (source) => [...codeOf(source).matchAll(/['"`]([\w./-]+\.mjs)(?=['"`])/g)].map((m) => baseOf(m[1]));

// The first changed file that reaches a script the app names, or null. Matched by base name, because the bridge joins the folder on separately; a name two
// skills share costs a full run at worst.
function usedByApp(files, scripts, app) {
  const names = new Set(app.flatMap((a) => quotedScripts(a.source)));
  return files.find((file) => importersOf([file], scripts).some((f) => names.has(baseOf(f)))) ?? null;
}

// The suites that import, directly or through another helper, a helper reading the change: one that quotes a changed script, or a script importing it, by
// base name, or any changed file by its path. Not `mentions`: under `wide` it takes a folder's bare name, and the word `audit` in test/fixtures.ts would
// then pick most of the server suites for every skills change.
function suitesThroughHelpers(files, suites, scripts, helpers) {
  const names = new Set(importersOf(files, scripts).filter((f) => f.endsWith('.mjs')).map(baseOf));
  const reading = helpers.filter(({ source }) => {
    const code = codeOf(source);
    return quotedScripts(source).some((n) => names.has(n)) || files.some((f) => new RegExp(`(['"\`]|\\.\\./)${escape(f)}(?=['"\`])`).test(code));
  });
  if (reading.length === 0) return [];
  const reached = new Set(importersOf(reading.map((h) => h.file), [...helpers, ...suites]));
  return suites.map((s) => s.file).filter((f) => reached.has(f));
}

// The commands to run, each `{ label, cmd, args }`. `full` is the three checks the workflow used to list. Jest goes through `test:app` so its TZ and
// NODE_OPTIONS (the ESM bridge needs --experimental-vm-modules) are the ones `pnpm test` uses. A skills change the app uses is `full` too, and `why` says
// which file made it so. `scripts`, `app` and `helpers` are what `readSuites` returns beside the suites.
export function makePlan(files, { jest, node, scripts = [], app = [], helpers = [] }) {
  const full = { scope: 'full', steps: ['typecheck', 'build', 'test'].map((s) => ({ label: `pnpm ${s}`, cmd: 'pnpm', args: [s] })) };
  const scope = scopeOf(files);
  if (scope === 'full') return full;
  const used = scope === 'skills' ? usedByApp(files, scripts, app) : null;
  if (used) return { ...full, why: `${used} is used by the app` };
  const steps = [];
  const picked = new Set(selectSuites(files, jest, { wide: scope === 'skills' }));
  if (scope === 'skills') for (const f of suitesThroughHelpers(files, jest, scripts, helpers)) picked.add(f);
  const jestFiles = jest.map((s) => s.file).filter((f) => picked.has(f));
  if (jestFiles.length > 0) {
    steps.push({ label: `jest (${jestFiles.length} suites)`, cmd: 'pnpm', args: ['run', 'test:app', '--runTestsByPath', ...jestFiles] });
  }
  if (scope === 'skills') {
    steps.push({ label: 'pnpm run test:skill', cmd: 'pnpm', args: ['run', 'test:skill'] });
  } else {
    const nodeFiles = selectSuites(files, node);
    if (nodeFiles.length > 0) {
      steps.push({ label: `node --test (${nodeFiles.length} suites)`, cmd: 'node', args: ['--test', ...nodeFiles] });
    }
  }
  return { scope, steps };
}

// The node suites, expanded from `test:skill`'s own globs in package.json rather than spelled again here (the tests-sync plan's `skill` suite mirrors the
// same script). Only `*` segments occur in them, so a readdir per segment is the whole glob.
export function nodeSuitePaths(root = REPO_ROOT) {
  const script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['test:skill'];
  const patterns = script
    .split(/\s+/)
    .map((w) => w.replace(/^['"]|['"]$/g, ''))
    .filter((w) => w.endsWith('.test.mjs'));
  const expand = (dir, segments) => {
    if (segments.length === 0) return [dir];
    const [head, ...rest] = segments;
    if (!head.includes('*')) return expand(dir ? `${dir}/${head}` : head, rest);
    const re = new RegExp(`^${head.split('*').map(escape).join('.*')}$`);
    let names;
    try {
      names = readdirSync(join(root, dir));
    } catch {
      return [];
    }
    return names.filter((n) => re.test(n)).flatMap((n) => expand(dir ? `${dir}/${n}` : n, rest));
  };
  return patterns.flatMap((p) => expand('', p.split('/'))).sort();
}

// Every path under `dir`, from the repo root.
const walk = (root, dir) =>
  readdirSync(join(root, dir), { recursive: true })
    .map((p) => `${dir}/${p.split('\\').join('/')}`)
    .sort();

const JEST_SUITE = /\.test\.tsx?$/;

// Jest's testMatch is `test/**/*.test.ts(x)`, so the walk is what selects them.
export function jestSuitePaths(root = REPO_ROOT) {
  return walk(root, 'test').filter((p) => JEST_SUITE.test(p));
}

// Everything the plan is taken from, each file as `{ file, source }`: the suites of both runners, the skill scripts (no suite, nothing in a `test/` folder),
// the app's code, and the helpers — the code under `test/` that is no suite itself.
export function readSuites(root = REPO_ROOT) {
  const read = (file) => ({ file, source: readFileSync(join(root, file), 'utf8') });
  return {
    jest: jestSuitePaths(root).map(read),
    node: nodeSuitePaths(root).map(read),
    scripts: walk(root, 'skills')
      .filter((p) => p.endsWith('.mjs') && !p.endsWith('.test.mjs') && !p.includes('/test/'))
      .map(read),
    app: APP_ROOTS.flatMap((dir) => walk(root, dir))
      .filter((p) => APP_CODE.test(p))
      .map(read),
    helpers: walk(root, 'test')
      .filter((p) => CODE.test(p) && !JEST_SUITE.test(p))
      .map(read)
  };
}

// The PR's changed files, or `{ files: null, why }` for every case that must run in full. A pull_request checkout is the merge ref, so HEAD is the merge
// commit and its first parent is the base tip it was merged onto: diffing the two is exactly what the merge would change on main. In a shallow clone the
// raw commit object still names the parents, and fetching that one parent is all the diff needs. `--no-renames` matters: with rename detection a file moved
// from server/ to docs/ would list only its new, docs-looking path.
export function prFiles(git = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) {
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') return { files: null, why: 'not a pull request — the full suite always runs' };
  try {
    const parents = git(['cat-file', '-p', 'HEAD'])
      .split('\n')
      .filter((l) => l.startsWith('parent '))
      .map((l) => l.slice('parent '.length).trim());
    if (parents.length !== 2) return { files: null, why: `HEAD has ${parents.length} parent(s), not a PR merge commit` };
    git(['fetch', '--no-tags', '--depth=1', 'origin', parents[0]]);
    const files = git(['diff', '--name-only', '-z', '--no-renames', parents[0], 'HEAD'])
      .split('\0')
      .filter(Boolean);
    return { files, why: `${files.length} changed file(s)` };
  } catch (error) {
    return { files: null, why: `could not read the PR diff (${String(error.message).split('\n')[0]})` };
  }
}

// `{ dryRun, given }`, or null for a command line this script does not fully understand. `given` is the `--files` list, null without the flag. Node's parser
// cannot read a list, so it is cut out first — it ends at the next `--` argument, and a path may start with a single dash — and the rest is parsed strictly.
function readArgs(argv) {
  const at = argv.indexOf('--files');
  const next = argv.findIndex((a, i) => i > at && a.startsWith('--'));
  const end = next < 0 ? argv.length : next;
  const rest = at < 0 ? argv : [...argv.slice(0, at), ...argv.slice(end)];
  const parsed = parseCli(rest, { 'dry-run': { type: 'boolean' } });
  if (!parsed || parsed.positionals.length > 0) return null;
  return { dryRun: parsed.values['dry-run'] === true, given: at < 0 ? null : argv.slice(at + 1, end) };
}

export function main(argv) {
  const args = readArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  const { dryRun, given } = args;
  const { files, why: source } = given ? { files: given, why: 'files given by hand' } : prFiles();
  const { scope, steps, why = source } = makePlan(files, readSuites());

  const summary =
    scope === 'full'
      ? `full — ${why}`
      : `${scope}-only — ${why}; running ${steps.map((s) => s.label).join(' + ') || 'nothing (no suite reads these files)'}; typecheck and build skipped`;
  console.log(`ci-scope: ${summary}`);
  if (files && scope !== 'full') for (const f of files) console.log(`  ${f}`);
  // An annotation, so the scope is on the run's summary page and nobody has to open the log to learn a PR was not given the full suite.
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=ci scope::${summary}`);

  if (dryRun) {
    for (const s of steps) console.log(`would run: ${s.cmd} ${s.args.join(' ')}`);
    return 0;
  }
  for (const s of steps) {
    console.log(`\n▶ ${s.label}`);
    const run = spawnSync(s.cmd, s.args, { cwd: REPO_ROOT, stdio: 'inherit' });
    if (run.error || run.status !== 0) {
      console.log(`::error::check failed: ${s.label}`);
      return 1;
    }
  }
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
