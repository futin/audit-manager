import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * bin/ci-scope.js decides how much of the gate a PR gets. The failure worth a suite is the quiet one: a rule that sorts a code change into a narrower
 * bucket, or a token match that stops picking a doc-reading suite, turns a red PR green and leaves the break for the push run on main. So the pure rules
 * are pinned case by case, and one block runs the selection against this repo's REAL suites. bin/ is ESM through bin/package.json, so the module is
 * imported through the server's import-esm.cjs bridge; the CLI cases run it as a process, with a stub `pnpm` first on PATH where a plan would run.
 */
const CLI = join(__dirname, '..', '..', 'bin', 'ci-scope.js');
const REPO_ROOT = join(__dirname, '..', '..');

type Suite = { file: string; source: string };
type Step = { label: string; cmd: string; args: string[] };
type Tree = { jest: Suite[]; node: Suite[]; scripts?: Suite[]; app?: Suite[]; helpers?: Suite[] };
type Mod = {
  classify(file: string): string;
  scopeOf(files: string[] | null): string;
  pathTokens(file: string, o?: { wide?: boolean }): { rooted: string[]; base: string; parent: string | null };
  mentions(source: string, files: string[], o?: { wide?: boolean }): boolean;
  selectSuites(files: string[], suites: Suite[], o?: { wide?: boolean }): string[];
  importersOf(files: string[], sources: Suite[]): string[];
  makePlan(files: string[] | null, tree: Tree): { scope: string; steps: Step[]; why?: string };
  nodeSuitePaths(root?: string): string[];
  jestSuitePaths(): string[];
  readSuites(): Required<Tree>;
  prFiles(git: (args: string[]) => string): { files: string[] | null; why: string };
  main(argv: string[]): number;
};
let m: Mod;

beforeAll(async () => {
  const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<Mod>;
  m = await importEsm(pathToFileURL(CLI).href);
});

const line = (s: Step) => [s.cmd, ...s.args].join(' ');

it('classify sorts docs, skills and everything else', () => {
  const cases: Record<string, string> = {
    'docs/workflows/ci.md': 'docs',
    'docs/design/mockups/main.dc.html': 'docs',
    'docs/design/mockups/html/main.html': 'docs',
    'CLAUDE.md': 'docs',
    'README.md': 'docs',
    '.claude/rules/design.md': 'docs',
    'backlog/README.md': 'docs',
    'audits/2026-12-11-tests.md': 'docs',
    'audits/2026-12-11-tests.json': 'docs',
    'audits/coverage.json': 'docs',
    'skills/audit/SKILL.md': 'skills',
    'skills/audit/references/dimensions.md': 'skills',
    'skills/improve/tools/loop.mjs': 'skills',
    'server/src/main.ts': 'full',
    'client/src/App.tsx': 'full',
    'shared/types.ts': 'full',
    'package.json': 'full',
    'pnpm-lock.yaml': 'full',
    'backlog/source.json': 'full',
    '.claude-plugin/plugin.json': 'full',
    'docker-compose.yml': 'full'
  };
  for (const [file, kind] of Object.entries(cases)) expect([file, m.classify(file)]).toEqual([file, kind]);
});

it('classify sends tooling and code under docs/ to full, even when it is markdown', () => {
  for (const file of [
    'bin/ci-scope.js',
    'bin/README.md',
    'test/README.md',
    'test/fixtures.ts',
    '.github/workflows/ci.yml',
    '.github/pull_request_template.md',
    '.tests-sync/plan.json',
    'docs/design/render-mocks.mjs'
  ]) {
    expect([file, m.classify(file)]).toEqual([file, 'full']);
  }
});

it('scopeOf takes the widest bucket, and no list or an empty one is full', () => {
  expect(m.scopeOf(null)).toBe('full');
  expect(m.scopeOf([])).toBe('full');
  expect(m.scopeOf(['docs/a.md', 'CLAUDE.md'])).toBe('docs');
  expect(m.scopeOf(['docs/a.md', 'skills/audit/SKILL.md'])).toBe('skills');
  expect(m.scopeOf(['docs/a.md', 'skills/audit/SKILL.md', 'server/src/main.ts'])).toBe('full');
  expect(m.classify('agents/auditor.md')).toBe('skills');
  expect(m.scopeOf(['agents/auditor.md'])).toBe('skills');
  expect(m.scopeOf(['agents/auditor.md', 'docs/workflows/ci.md'])).toBe('skills');
  expect(m.scopeOf(['agents/auditor.md', 'bin/ci-scope.js'])).toBe('full');
});

it('pathTokens: narrow keeps the parent and the file, wide keeps every leading path and drops the parent name', () => {
  expect(m.pathTokens('docs/workflows/ci.md')).toEqual({ rooted: ['docs/workflows', 'docs/workflows/ci.md'], base: 'ci.md', parent: 'workflows' });
  expect(m.pathTokens('skills/audit/SKILL.md', { wide: true })).toEqual({
    rooted: ['skills', 'skills/audit', 'skills/audit/SKILL.md'],
    base: 'SKILL.md',
    parent: null
  });
  expect(m.pathTokens('CLAUDE.md')).toEqual({ rooted: ['CLAUDE.md'], base: 'CLAUDE.md', parent: null });
});

it('mentions needs a bounded path piece outside a comment line, and a rooted one must start at a quote or ../', () => {
  const reads = `const x = readFileSync(join(ROOT, 'docs', 'design', 'a.md'));`;
  expect(m.mentions(reads, ['docs/design/b.md'])).toBe(true);
  expect(m.mentions(reads, ['docs/workflows/ci.md'])).toBe(false);
  expect(m.mentions(reads, ['docs/workflows/ci.md'], { wide: true })).toBe(true);
  expect(m.mentions(`import { t } from '../skills/audit/cli.mjs';`, ['skills/improve/SKILL.md'], { wide: true })).toBe(true);
  expect(m.mentions(`const md = join(__dirname, '../../CLAUDE.md');`, ['CLAUDE.md'])).toBe(true);
  expect(m.mentions('const p = `CLAUDE.md`;', ['CLAUDE.md'])).toBe(true);
  expect(m.mentions(`import { s } from '../server/src/skill/skill.service';`, ['skills/audit/SKILL.md'], { wide: true })).toBe(false);
  expect(m.mentions(`const mydocs = 'mydocs';`, ['docs/a.md'])).toBe(false);
  expect(m.mentions(`// reads 'docs' only in prose`, ['docs/a.md'])).toBe(false);
  expect(m.mentions(` * cites 'docs/design/mockups/main.dc.html'`, ['docs/design/mockups/main.dc.html'])).toBe(false);
});

it('makePlan: full is the three checks the workflow used to list', () => {
  const { scope, steps } = m.makePlan(['server/src/main.ts'], { jest: [], node: [] });
  expect(scope).toBe('full');
  expect(steps.map(line)).toEqual(['pnpm typecheck', 'pnpm build', 'pnpm test']);
});

it('makePlan: skills the app does not use run the whole node suite and the Jest suites that name skills, not typecheck or build', () => {
  const jest = [
    { file: 'test/a.test.ts', source: `const p = join(ROOT, 'skills', 'audit', 'cli.mjs');` },
    { file: 'test/b.test.ts', source: `const y = 1;` }
  ];
  const { scope, steps } = m.makePlan(['skills/audit/cli.mjs'], { jest, node: [] });
  expect(scope).toBe('skills');
  expect(steps.map(line)).toEqual(['pnpm run test:app --runTestsByPath test/a.test.ts', 'pnpm run test:skill']);
});

it('makePlan: docs runs only the suites of either runner that name the changed docs, and may run nothing', () => {
  const jest = [{ file: 'test/design/render-mocks.test.ts', source: `const dir = join(ROOT, 'docs', 'design', 'mockups');` }];
  const node = [{ file: 'skills/x/test/x.test.mjs', source: `readFileSync('CLAUDE.md')` }];
  const both = m.makePlan(['CLAUDE.md', 'docs/design/mockups/main.dc.html'], { jest, node });
  expect(both.scope).toBe('docs');
  expect(both.steps.map(line)).toEqual(['pnpm run test:app --runTestsByPath test/design/render-mocks.test.ts', 'node --test skills/x/test/x.test.mjs']);
  expect(m.makePlan(['docs/workflows/ci.md'], { jest, node }).steps).toEqual([]);
});

describe('prFiles', () => {
  const saved = process.env.GITHUB_EVENT_NAME;
  afterEach(() => {
    if (saved === undefined) delete process.env.GITHUB_EVENT_NAME;
    else process.env.GITHUB_EVENT_NAME = saved;
  });

  it('is null — so full — off a pull_request event, without touching git', () => {
    process.env.GITHUB_EVENT_NAME = 'push';
    const git = jest.fn(() => '');
    expect(m.prFiles(git).files).toBeNull();
    expect(git).not.toHaveBeenCalled();
  });

  it('diffs the merge commit against its first parent with renames split, and any odd shape is full', () => {
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    const calls: string[] = [];
    const git = (args: string[]) => {
      calls.push(args.join(' '));
      if (args[0] === 'cat-file') return 'tree t\nparent base1\nparent head2\nauthor a\n\nmsg\n';
      if (args[0] === 'diff') return 'docs/a.md\0server/old.ts\0';
      return '';
    };
    expect(m.prFiles(git).files).toEqual(['docs/a.md', 'server/old.ts']);
    expect(calls).toEqual(['cat-file -p HEAD', 'fetch --no-tags --depth=1 origin base1', 'diff --name-only -z --no-renames base1 HEAD']);
    expect(m.prFiles(() => 'tree t\nparent only\n').files).toBeNull();
    expect(
      m.prFiles(() => {
        throw new Error('fetch refused');
      }).files
    ).toBeNull();
  });

  it('takes a name as it is on disk, accent and outer spaces included, so a docs change stays docs', () => {
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    const changed = (out: string) => m.prFiles((args) => (args[0] === 'cat-file' ? 'parent base1\nparent head2\n' : args[0] === 'diff' ? out : '')).files;
    expect(changed('docs/café.md\0')).toEqual(['docs/café.md']);
    expect(m.makePlan(changed('docs/café.md\0'), { jest: [], node: [] }).scope).toBe('docs');
    expect(changed(' a.md\0docs/b.md \0')).toEqual([' a.md', 'docs/b.md ']);
  });
});

it('the suite lists come from the real tree: Jest from test/, node from test:skill in package.json', () => {
  const jestFiles = m.jestSuitePaths();
  expect(jestFiles).toContain('test/bin/ci-scope.test.ts');
  expect(jestFiles.every((f) => /^test\/.+\.test\.tsx?$/.test(f))).toBe(true);
  const node = m.nodeSuitePaths();
  expect(node).toContain('skills/audit/test/census.test.mjs');
  expect(node).toContain('skills/tests-sync/test/gate.test.mjs');
  for (const f of node) expect(existsSync(join(REPO_ROOT, f))).toBe(true);
});

it("this repo's doc- and skill-reading suites are selected by the files they read", () => {
  const { jest, node } = m.readSuites();
  const jestPicks = (file: string) => m.selectSuites([file], jest, { wide: file.startsWith('skills/') });
  expect(jestPicks('docs/design/mockups/main.dc.html')).toContain('test/design/render-mocks.test.ts');
  expect(jestPicks('skills/audit/SKILL.md')).toContain('test/server/skill-bridge.test.ts');
  expect(m.selectSuites(['CLAUDE.md'], node)).toContain('skills/audit/test/census.test.mjs');
  expect(m.selectSuites(['docs/workflows/ci.md'], node)).toContain('skills/docs-sync/tools/provenance.test.mjs');
});

/** A `pnpm` first on PATH that logs its first argument and exits `code`, so the CLI runs its real plan with nothing behind it. */
function fakePnpm(code: number): { PATH: string; log: string; calls: () => string[]; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'am-ci-scope-'));
  const log = join(dir, 'calls.log');
  writeFileSync(join(dir, 'pnpm'), `#!/bin/sh\necho "$1" >> "${log}"\nexit ${code}\n`, { mode: 0o755 });
  return {
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    log,
    calls: () => readFileSync(log, 'utf8').trim().split('\n'),
    done: () => rmSync(dir, { recursive: true, force: true })
  };
}

function cli(args: string[], env: Record<string, string> = {}) {
  const clean = { ...process.env };
  delete clean.GITHUB_EVENT_NAME;
  delete clean.GITHUB_ACTIONS;
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...clean, ...env } });
}

describe('a skills change that reaches the app or a test helper', () => {
  const FULL = ['pnpm typecheck', 'pnpm build', 'pnpm test'];
  const src = (file: string, source: string): Suite => ({ file, source });
  const A = src('skills/x/a.mjs', 'export const a = 1;');
  const B = src('skills/x/b.mjs', "import { a } from './a.mjs';");
  const jestPicks = (plan: { steps: Step[] }) => plan.steps.find((s) => s.args.includes('--runTestsByPath'))?.args.slice(3) ?? [];

  it('importersOf follows relative .mjs imports, static and literal import(), directly and through others, across folders', () => {
    const scripts = [A, B, src('skills/y/tools/c.mjs', 'const { b } = await import("../../x/b.mjs");'), src('skills/y/a.mjs', 'export const other = 1;')];
    expect(m.importersOf(['skills/x/a.mjs'], scripts).sort()).toEqual(['skills/x/a.mjs', 'skills/x/b.mjs', 'skills/y/tools/c.mjs']);
    expect(m.importersOf(['skills/y/a.mjs'], scripts)).toEqual(['skills/y/a.mjs']);
  });

  it('importersOf counts x.d.mts as x.mjs, and ignores an import in a comment line', () => {
    expect(m.importersOf(['skills/x/a.d.mts'], [A, B]).sort()).toEqual(['skills/x/a.mjs', 'skills/x/b.mjs']);
    expect(m.importersOf(['skills/x/a.mjs'], [A, src('skills/x/b.mjs', "// import { a } from './a.mjs';")])).toEqual(['skills/x/a.mjs']);
  });

  it('importersOf ends on two scripts that import each other', () => {
    const loop = [src('skills/x/a.mjs', "import './b.mjs';"), src('skills/x/b.mjs', "import './a.mjs';")];
    expect(m.importersOf(['skills/x/a.mjs'], loop).sort()).toEqual(['skills/x/a.mjs', 'skills/x/b.mjs']);
  });

  it('makePlan is full, and says which changed file, when the app names a script that imports it', () => {
    const app = [src('server/src/bridge.ts', "const b = await load('b.mjs');")];
    const plan = m.makePlan(['skills/x/SKILL.md', 'skills/x/a.mjs'], { jest: [], node: [], scripts: [A, B], app });
    expect(plan.scope).toBe('full');
    expect(plan.steps.map(line)).toEqual(FULL);
    expect(plan.why).toBe('skills/x/a.mjs is used by the app');
  });

  it('makePlan stays skills when the app names the script only in a comment line or inside a longer text', () => {
    const app = [src('server/src/a.ts', "// loads 'b.mjs'\n * and 'a.mjs'\nconst cmd = `node \"$AUDIT/a.mjs\" .`;")];
    expect(m.makePlan(['skills/x/a.mjs'], { jest: [], node: [], scripts: [A, B], app }).scope).toBe('skills');
  });

  it('makePlan picks the suites that import, directly or through another helper, a helper that reads the change', () => {
    const helpers = [
      src('test/seed.ts', "const s = load('skills/x/b.mjs');"),
      src('test/deep/plans.ts', "import { s } from '../seed';"),
      src('test/record.ts', "const r = join(ROOT, 'skills/x/test/run.json');"),
      src('test/words.ts', "const w = ['x', 'skills'];")
    ];
    const jest = [
      src('test/server/direct.test.ts', "import { s } from '../seed';"),
      src('test/server/through.test.ts', "import { p } from '../deep/plans';"),
      src('test/server/record.test.ts', "import { r } from '../record';"),
      src('test/server/words.test.ts', "import { w } from '../words';"),
      src('test/server/names.test.ts', "const p = 'skills/x';")
    ];
    const tree = { jest, node: [], scripts: [A, B], helpers };
    expect(jestPicks(m.makePlan(['skills/x/a.mjs'], tree))).toEqual(['test/server/direct.test.ts', 'test/server/through.test.ts', 'test/server/names.test.ts']);
    expect(jestPicks(m.makePlan(['skills/x/test/run.json'], tree))).toEqual(['test/server/record.test.ts', 'test/server/names.test.ts']);
  });

  it('readSuites returns the skill scripts, the code of every app folder and the test helpers, and no suite among them', () => {
    const { scripts, app, helpers } = m.readSuites();
    const names = (list: Suite[]) => list.map((s) => s.file);
    expect(names(scripts)).toEqual(expect.arrayContaining(['skills/audit/register.mjs', 'skills/docs-sync/tools/provenance.mjs']));
    expect(names(scripts).filter((f) => f.includes('/test/') || f.endsWith('.test.mjs'))).toEqual([]);
    expect(names(app)).toEqual(expect.arrayContaining(['server/src/skill/skill.ts', 'shared/types.ts', 'client/src/App.tsx', 'bin/tailnet.js']));
    expect(names(helpers)).toEqual(expect.arrayContaining(['test/fixtures.ts', 'test/client/fixtures/coverage-frames.ts']));
    expect(names(helpers).filter((f) => /\.test\.tsx?$/.test(f))).toEqual([]);
  });

  it('guard over the real tree: every skill module the bridge loads or a bin CLI imports is a full run', () => {
    const tree = m.readSuites();
    const read = (file: string) => readFileSync(join(REPO_ROOT, file), 'utf8');
    const loaded = [...read('server/src/skill/skill.ts').matchAll(/\bload\('([^']+)'\)/g)].map((x) => `skills/audit/${x[1]}`);
    const bins = readdirSync(join(REPO_ROOT, 'bin')).filter((f) => f.endsWith('.js'));
    const imported = bins.flatMap((f) => [...read(`bin/${f}`).matchAll(/from '\.\.\/(skills\/[^']+)'/g)].map((x) => x[1]));
    expect(new Set(loaded).size).toBeGreaterThanOrEqual(10);
    expect(new Set(imported).size).toBeGreaterThanOrEqual(3);
    for (const file of new Set([...loaded, ...imported])) expect([file, m.makePlan([file], tree).scope]).toEqual([file, 'full']);
  });

  it.each([
    ['skills/audit/register.mjs', 'full'],
    ['skills/audit/register.d.mts', 'full'],
    ['skills/audit/am-home.mjs', 'full'],
    ['skills/audit/identity.mjs', 'full'],
    ['skills/audit/evidence-schema.mjs', 'full'],
    ['skills/improve/loop.mjs', 'skills'],
    ['skills/audit/SKILL.md', 'skills'],
    ['skills/audit/verify-preview.mjs', 'skills'],
    ['skills/audit/census.mjs', 'skills'],
    ['agents/auditor.md', 'skills']
  ])('over the real tree, %s alone is %s', (file, scope) => {
    expect(m.makePlan([file], m.readSuites()).scope).toBe(scope);
  });

  it('over the real tree, docs beside an app-used script are full, and docs alone keep the docs plan', () => {
    const tree = m.readSuites();
    expect(m.makePlan(['docs/workflows/ci.md', 'skills/audit/register.mjs'], tree).scope).toBe('full');
    expect(m.makePlan(['docs/workflows/ci.md'], tree)).toEqual(m.makePlan(['docs/workflows/ci.md'], { jest: tree.jest, node: tree.node }));
  });

  it('over the real tree, a change a test helper reads picks the suites that import the helper', () => {
    const tree = m.readSuites();
    const importing = (helper: string) => tree.jest.filter((s) => new RegExp(`from '\\.\\./${helper}'`).test(s.source)).map((s) => s.file);
    const picks = (file: string) => jestPicks(m.makePlan([file], tree));
    expect(importing('coverage-plans').length).toBeGreaterThan(0);
    expect(importing('coverage-seed').length).toBeGreaterThan(0);
    expect(picks('skills/audit/evidence-journal.mjs')).toEqual(expect.arrayContaining(importing('coverage-plans')));
    expect(picks('skills/audit/evidence-package.mjs')).toEqual(expect.arrayContaining(importing('coverage-seed')));
    expect(picks('skills/audit/test/fixture-report/run.json')).toContain('test/server/reader.test.ts');
    expect(picks('skills/improve/loop.mjs')).toEqual(m.selectSuites(['skills/improve/loop.mjs'], tree.jest, { wide: true }));
  });

  it('the CLI says which file made a skills change a full run, and lists the three checks', () => {
    const out = cli(['--dry-run', '--files', 'skills/audit/register.mjs']);
    expect(out.status).toBe(0);
    expect(out.stdout).toBe(
      'ci-scope: full — skills/audit/register.mjs is used by the app\nwould run: pnpm typecheck\nwould run: pnpm build\nwould run: pnpm test\n'
    );
  });
});

it('the CLI returns 1 when a step exits non-zero, and runs no step after it', () => {
  const pnpm = fakePnpm(1);
  try {
    const out = cli(['--files', 'server/src/main.ts'], { PATH: pnpm.PATH });
    expect(out.status).toBe(1);
    expect(out.stdout).toMatch(/::error::check failed: pnpm typecheck/);
    expect(pnpm.calls()).toEqual(['typecheck']);
  } finally {
    pnpm.done();
  }
});

it('the CLI returns 0 when every step exits 0, runs them all, and posts the scope as a notice on Actions', () => {
  const pnpm = fakePnpm(0);
  try {
    const out = cli(['--files', 'server/src/main.ts'], { PATH: pnpm.PATH, GITHUB_ACTIONS: 'true' });
    expect(out.status).toBe(0);
    expect(out.stdout).not.toMatch(/::error::/);
    expect(out.stdout).toMatch(/::notice title=ci scope::full — files given by hand/);
    expect(pnpm.calls()).toEqual(['typecheck', 'build', 'test']);
  } finally {
    pnpm.done();
  }
});

it.each([
  [['--dryrun', '--files', 'server/src/main.ts']],
  [['--files=docs/workflows/ci.md']],
  [['--files', 'README.md', '--files', 'CLAUDE.md']],
  [['--dry-run', 'README.md']]
])('the CLI refuses the arguments %j with the usage line and runs nothing', (args) => {
  const pnpm = fakePnpm(0);
  try {
    const out = cli(args, { PATH: pnpm.PATH });
    expect(out.status).toBe(2);
    expect(out.stdout).toBe('');
    expect(out.stderr).toBe('usage: ci-scope [--dry-run] [--files <path>...]\n');
    expect(existsSync(pnpm.log)).toBe(false);
  } finally {
    pnpm.done();
  }
});

it('the --files list takes a path that starts with one dash, and an empty list is a full run', () => {
  const dashed = cli(['--dry-run', '--files', '-x.md']);
  expect(dashed.status).toBe(0);
  expect(dashed.stdout).toMatch(/^  -x\.md$/m);

  const empty = cli(['--files', '--dry-run']);
  expect(empty.status).toBe(0);
  expect(empty.stdout).toMatch(/would run: pnpm typecheck\nwould run: pnpm build\nwould run: pnpm test/);
});

it('the CLI prints the plan under --dry-run and runs nothing', () => {
  const docs = cli(['--dry-run', '--files', 'docs/design/mockups/main.dc.html']);
  expect(docs.status).toBe(0);
  expect(docs.stdout).toMatch(/ci-scope: docs-only/);
  expect(docs.stdout).toMatch(/would run: pnpm run test:app --runTestsByPath .*test\/design\/render-mocks\.test\.ts/);
  expect(docs.stdout).not.toMatch(/pnpm typecheck/);

  const none = cli(['--dry-run', '--files', ['no', 'suite', 'names', 'me.md'].join('-')]);
  expect(none.stdout).toMatch(/running nothing \(no suite reads these files\)/);

  const full = cli(['--dry-run']);
  expect(full.status).toBe(0);
  expect(full.stdout).toMatch(/ci-scope: full — not a pull request/);
  expect(full.stdout).toMatch(/would run: pnpm typecheck\nwould run: pnpm build\nwould run: pnpm test/);
});

it('nodeSuitePaths expands nested `*` segments and reads a glob whose directory is missing as no suites', () => {
  const root = mkdtempSync(join(tmpdir(), 'am-ci-scope-root-'));
  try {
    const script = "node --test 'missing/*.test.mjs' 'pkgs/*/test/*.test.mjs' --flag";
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:skill': script } }));
    for (const [dir, file] of [
      ['pkgs/b/test', 'two.test.mjs'],
      ['pkgs/a/test', 'one.test.mjs'],
      ['pkgs/a/test', 'helper.mjs']
    ]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, file), '');
    }
    expect(m.nodeSuitePaths(root)).toEqual(['pkgs/a/test/one.test.mjs', 'pkgs/b/test/two.test.mjs']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// main() is called in process only under --dry-run: the module runs in Node's real ESM loader, so it sees the real process.env, not the sandbox copy a test
// can edit, and a non-dry run would spawn the real `pnpm`. The CLI cases above cover the running half through a child process with a stub on PATH.
describe('main, in process, under --dry-run', () => {
  let log: jest.SpyInstance;
  const printed = () => log.mock.calls.map((c) => String(c[0])).join('\n');
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());

  it('on a docs file: names the scope and the files, lists the scoped step, and returns 0', () => {
    expect(m.main(['--dry-run', '--files', 'docs/design/mockups/main.dc.html'])).toBe(0);
    const out = printed();
    expect(out).toMatch(/^ci-scope: docs-only — files given by hand; running jest \(\d+ suites\); typecheck and build skipped/);
    expect(out).toMatch(/\n {2}docs\/design\/mockups\/main\.dc\.html\n/);
    expect(out).toMatch(/would run: pnpm run test:app --runTestsByPath .*test\/design\/render-mocks\.test\.ts/);
  });

  it('reads a flag after the --files list as a flag, not as a changed file', () => {
    expect(m.main(['--files', 'docs/design/mockups/main.dc.html', '--dry-run'])).toBe(0);
    const out = printed();
    expect(out).toMatch(/^ci-scope: docs-only — files given by hand/);
    expect(out).toMatch(/\n {2}docs\/design\/mockups\/main\.dc\.html\n/);
    expect(out).not.toMatch(/\n {2}--dry-run/);
    expect(out).toMatch(/would run: /);
  });

  it('on a file no suite reads: says it runs nothing and returns 0', () => {
    expect(m.main(['--dry-run', '--files', ['no', 'suite', 'names', 'me.md'].join('-')])).toBe(0);
    expect(printed()).toMatch(/^ci-scope: docs-only — files given by hand; running nothing \(no suite reads these files\)/);
    expect(printed()).not.toMatch(/would run:/);
  });

  it('on a full-scope file: prints no file list and the three full checks', () => {
    expect(m.main(['--dry-run', '--files', 'server/src/main.ts'])).toBe(0);
    const out = printed();
    expect(out).toMatch(/^ci-scope: full — files given by hand/);
    expect(out).not.toMatch(/\n {2}server\/src\/main\.ts/);
    expect(out).toMatch(/would run: pnpm typecheck\nwould run: pnpm build\nwould run: pnpm test/);
  });
});
