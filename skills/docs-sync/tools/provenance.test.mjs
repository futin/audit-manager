import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import '../../audit/test/tmp-cleanup.mjs'
import {
  parseStamp,
  parseFrontmatterStamp,
  findStamp,
  renderStamp,
  migrateStamp,
  writeVerified,
  trackedDocs,
  lsFiles,
  statusOf,
  checkLinks,
  slugify,
  headingsOf,
  anchorsOf,
  parsePlan,
  coversPath,
  overlapWarnings,
  kindViolations,
  planDrift,
  PLAN_PATH,
  BUDGETS,
  proseLines,
  budgetOf,
} from './provenance.mjs'
import * as provenance from './provenance.mjs'
import { GITHUB_CASES } from './test/github-cases.mjs'

// The canonical shape: a comment block closing the doc, invisible when rendered.
const TRACKED = `# Money

Amounts are integer cents.

<!-- docs-sync:
  sources:
    - server/src/utils/money.ts
    - server/src/services/parser/
  verified: 3f2a1bc
-->
`

// The legacy shape, still read so repos stamped by an older skill keep working.
const LEGACY = `---
docs-sync:
  sources:
    - server/src/utils/money.ts
    - server/src/services/parser/
  verified: 3f2a1bc
---

# Money

Amounts are integer cents.
`

const META = {
  sources: ['server/src/utils/money.ts', 'server/src/services/parser/'],
  verified: '3f2a1bc',
}

test('parseStamp returns null for an unstamped doc', () => {
  assert.equal(parseStamp('# Just a heading\n'), null)
})

test('parseStamp returns null when frontmatter has no docs-sync key', () => {
  assert.equal(parseStamp('---\ntitle: Money\n---\n\n# Money\n'), null)
})

test('parseStamp reads sources and verified off the comment stamp', () => {
  assert.deepEqual(parseStamp(TRACKED), META)
})

test('parseStamp reads a legacy frontmatter stamp the same way', () => {
  assert.deepEqual(parseStamp(LEGACY), META)
  assert.deepEqual(parseFrontmatterStamp(LEGACY), META)
})

test('parseStamp reports an absent baseline as null, not missing', () => {
  const text = '# A\n\n<!-- docs-sync:\n  sources:\n    - src/a.ts\n-->\n'
  assert.deepEqual(parseStamp(text), { sources: ['src/a.ts'], verified: null })
})

test('parseStamp ignores a trailing comment on verified', () => {
  const text = '# A\n\n<!-- docs-sync:\n  sources:\n    - src/a.ts\n  verified: abc1234 # set by --stamp\n-->\n'
  assert.equal(parseStamp(text).verified, 'abc1234')
})

// `src/my file.ts` was once read as `src/my`: a path nothing changes under, so the doc stayed current for ever.
test('parseStamp reads a source to the end of its line: spaces and an inner # stay, a # after whitespace starts a comment', () => {
  const body = 'docs-sync:\n  sources:\n    - docs/my file.md\n    - src/c#/a.cs\n    - src/a.ts # note\n    - # nothing\n    -   src/b.ts \t\n'
  for (const text of [`# A\n\n<!-- ${body}-->\n`, `---\n${body}---\n\n# A\n`]) {
    assert.deepEqual(parseStamp(text).sources, ['docs/my file.md', 'src/c#/a.cs', 'src/a.ts', 'src/b.ts'], text)
  }
})

// The tail anchoring exists for exactly this: docs about docs-sync quote the
// stamp, and a quoted example must never become the quoting doc's own stamp.
test('parseStamp ignores a stamp block that does not close the doc', () => {
  const text = 'Stamp a doc like this:\n\n<!-- docs-sync:\n  sources:\n    - src/example.ts\n-->\n\nThen commit it.\n'
  assert.equal(parseStamp(text), null)
})

test('parseStamp reads the closing stamp, not an example above it', () => {
  const text =
    'Stamp a doc like this:\n\n<!-- docs-sync:\n  sources:\n    - src/example.ts\n-->\n\nThen commit it.\n' +
    '\n<!-- docs-sync:\n  sources:\n    - src/real.ts\n-->\n'
  assert.deepEqual(parseStamp(text).sources, ['src/real.ts'])
})

test('parseStamp ignores a doc that ends in an unrelated html comment', () => {
  assert.equal(parseStamp('# A\n\n<!-- todo: rewrite this -->\n'), null)
})

test('findStamp stops at a multi-line closing comment instead of reaching back to a quoted example stamp', () => {
  const text =
    'Stamp a doc like this:\n\n<!-- docs-sync:\n  sources:\n    - src/example.ts\n-->\n\nThen commit it.\n' +
    '\n<!--\nnote to self\n-->\n'
  assert.equal(findStamp(text), null)
  assert.equal(parseStamp(text), null)
  // --stamp must refuse rather than splice `verified:` into the quoted example.
  assert.throws(() => writeVerified(text, 'abc123'), /not tracked by docs-sync/)
})

test('findStamp stops at an earlier --> line between the last line and a docs-sync opener', () => {
  // A stray `-->` sits between the docs-sync opener and the doc's last line: the backward scan must stop at it.
  const text = '<!-- docs-sync:\n  sources:\n    - src/example.ts\n-->\nstray text\n-->\n'
  assert.equal(findStamp(text), null)
})

test('parseStamp finds docs-sync alongside other frontmatter keys', () => {
  const text = '---\ntitle: Money\ndocs-sync:\n  sources:\n    - src/a.ts\ntags: [finance]\n---\n\n# A\n'
  assert.deepEqual(parseStamp(text), { sources: ['src/a.ts'], verified: null })
})

test('parseStamp stops at the next top-level key', () => {
  const text = '---\ndocs-sync:\n  sources:\n    - src/a.ts\ntags:\n  - finance\n  - notes\n---\n\n# A\n'
  assert.deepEqual(parseStamp(text).sources, ['src/a.ts'])
})

test('parseStamp prefers the comment stamp when a doc carries both', () => {
  const text = '---\ndocs-sync:\n  sources:\n    - src/old.ts\n---\n\n# A\n\n<!-- docs-sync:\n  sources:\n    - src/new.ts\n-->\n'
  assert.deepEqual(parseStamp(text).sources, ['src/new.ts'])
})

test('renderStamp emits sources, then kind, then verified', () => {
  assert.equal(
    renderStamp({ sources: ['src/a.ts'], kind: 'subsystem', verified: 'abc1234' }),
    '<!-- docs-sync:\n  sources:\n    - src/a.ts\n  kind: subsystem\n  verified: abc1234\n-->\n',
  )
})

test('findStamp locates the block by line, or reports none', () => {
  const block = findStamp(TRACKED)
  assert.equal(block.lines[block.open], '<!-- docs-sync:')
  assert.equal(block.lines[block.close], '-->')
  assert.equal(findStamp(LEGACY), null)
})

test('writeVerified replaces an existing baseline in place', () => {
  const out = writeVerified(TRACKED, 'beefcafe')
  assert.equal(parseStamp(out).verified, 'beefcafe')
  assert.ok(!out.includes('3f2a1bc'))
  assert.ok(out.startsWith('# Money\n'))
})

test('writeVerified inserts a baseline when there is none', () => {
  const text = '# A\n\n<!-- docs-sync:\n  sources:\n    - src/a.ts\n-->\n'
  const out = writeVerified(text, 'beefcafe')
  assert.equal(parseStamp(out).verified, 'beefcafe')
  assert.deepEqual(parseStamp(out).sources, ['src/a.ts'])
})

test('writeVerified is idempotent in shape — restamping does not move the block', () => {
  const once = writeVerified(TRACKED, 'beefcafe')
  assert.equal(writeVerified(once, 'beefcafe'), once)
  assert.equal(writeVerified(once, 'cafe0001'), once.replace('beefcafe', 'cafe0001'))
})

test('writeVerified keeps a hand-written field order and an extra line in the stamp', () => {
  const text = '# A\n\n<!-- docs-sync:\n  verified: 3f2a1bc\n  # re-read by hand\n  kind: subsystem\n  sources:\n    - src/a.ts\n-->\n'
  assert.equal(writeVerified(text, 'beefcafe'), text.replace('3f2a1bc', 'beefcafe'))
})

test('writeVerified converts a legacy stamp into a comment at the bottom', () => {
  const out = writeVerified(LEGACY, 'beefcafe')
  assert.ok(!out.includes('---'))
  assert.ok(out.startsWith('# Money\n'))
  assert.ok(out.endsWith('-->\n'))
  assert.deepEqual(parseStamp(out), { ...META, verified: 'beefcafe' })
})

test('writeVerified keeps a kind and the other frontmatter keys when it converts', () => {
  const text = '---\ntitle: Money\ndocs-sync:\n  sources:\n    - src/a.ts\n  kind: subsystem\ntags: [finance]\n---\n\n# A\n\nBody text.\n'
  const out = writeVerified(text, 'beefcafe')
  assert.ok(out.startsWith('---\ntitle: Money\ntags: [finance]\n---\n'))
  assert.equal(parseFrontmatterStamp(out), null) // nothing of ours left in the fence
  assert.ok(out.includes('\n# A\n\nBody text.\n\n<!-- docs-sync:'))
  assert.deepEqual(parseStamp(out), { sources: ['src/a.ts'], kind: 'subsystem', verified: 'beefcafe' })
})

test('writeVerified refuses a doc it does not track', () => {
  assert.throws(() => writeVerified('# A\n', 'beefcafe'), /not tracked/)
})

test('migrateStamp moves the block and carries the baseline across untouched', () => {
  const out = migrateStamp(LEGACY)
  assert.deepEqual(parseStamp(out), META)
  assert.ok(out.startsWith('# Money\n'))
  assert.ok(out.endsWith('-->\n'))
})

test('migrateStamp returns null for a doc already in the canonical shape', () => {
  assert.equal(migrateStamp(TRACKED), null)
})

test('migrateStamp refuses a doc it does not track', () => {
  assert.throws(() => migrateStamp('# A\n'), /not tracked/)
})

test('migrateStamp and writeVerified keep a source whose path holds a space', () => {
  const legacy = '---\ndocs-sync:\n  sources:\n    - src/my file.ts\n  verified: 3f2a1bc\n---\n\n# A\n'
  assert.deepEqual(parseStamp(migrateStamp(legacy)), { sources: ['src/my file.ts'], verified: '3f2a1bc' })
  assert.deepEqual(parseStamp(writeVerified(legacy, 'abc1234')), { sources: ['src/my file.ts'], verified: 'abc1234' })
})

function repoFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-'))
  const g = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'test@example.com')
  g('config', 'user.name', 'test')
  const write = (rel, body) => {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), body)
  }
  const commit = (msg) => {
    g('add', '-A')
    g('commit', '-q', '-m', msg)
    return g('rev-parse', 'HEAD').stdout.trim()
  }
  return { dir, g, write, commit }
}

// Fixtures in the canonical shape, so the integration tests exercise the stamp
// docs actually carry; legacyDoc covers the shape still out there in older repos.
function docWith(sources, verified) {
  return `# Doc\n\n` + renderStamp({ sources, verified })
}

function legacyDoc(sources, verified, kind) {
  const list = sources.map((s) => `    - ${s}`).join('\n')
  const k = kind ? `\n  kind: ${kind}` : ''
  const stamp = verified ? `\n  verified: ${verified}` : ''
  return `---\ndocs-sync:\n  sources:\n${list}${k}${stamp}\n---\n\n# Doc\n`
}

test('trackedDocs picks up only docs carrying a docs-sync block', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.write('CHANGELOG.md', '# Changelog\n')
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')

  const docs = trackedDocs(r.dir)
  assert.deepEqual(docs.map((d) => d.path), ['README.md'])
})

test('trackedDocs ignores markdown that git does not track', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')
  r.write('scratch.md', docWith(['src/a.ts']))

  assert.deepEqual(trackedDocs(r.dir).map((d) => d.path), ['README.md'])
})

test('trackedDocs skips a tracked doc deleted from the working tree instead of throwing', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.write('docs/gone.md', docWith(['src/a.ts']))
  r.commit('init')
  fs.rmSync(path.join(r.dir, 'docs/gone.md'))

  assert.deepEqual(trackedDocs(r.dir).map((d) => d.path), ['README.md'])
})

test('trackedDocs reads a doc with a non-ASCII name under its real path', () => {
  const r = repoFixture()
  r.write('docs/café.md', docWith(['src/a.ts']))
  r.commit('init')

  assert.deepEqual(trackedDocs(r.dir).map((d) => d.path), ['docs/café.md'])
})

test('statusOf reports a doc with no baseline as unstamped', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'unstamped' })
})

test('statusOf reports current when nothing under sources changed', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('other.ts', 'export const b = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts'], base))
  r.write('other.ts', 'export const b = 2\n')
  r.commit('touch a file the doc does not describe')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'current' })
})

test('statusOf reports stale and names the changed files', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts'], base))
  r.write('src/a.ts', 'export const a = 2\n')
  r.commit('change the file the doc describes')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), {
    state: 'stale',
    changed: ['src/a.ts'],
  })
})

// git C-quotes a non-ASCII name in `diff --name-only` output (core.quotePath) unless it is asked for `-z`.
test('statusOf and snapshot name a changed non-ASCII source by its real path', () => {
  const r = repoFixture()
  r.write('src/café.ts', 'export const c = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/'], base))
  r.write('src/café.ts', 'export const c = 2\n')
  r.commit('change it')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'stale', changed: ['src/café.ts'] })
  assert.deepEqual(provenance.snapshot(r.dir).docs[0].changed, ['src/café.ts'])
})

test('statusOf sees a change in a source whose path holds a space', () => {
  const r = repoFixture()
  r.write('src/my file.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/my file.ts'], base))
  r.write('src/my file.ts', 'export const a = 2\n')
  r.commit('change it')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'stale', changed: ['src/my file.ts'] })
})

// `git diff` answers a pathspec that names nothing the way it answers one where nothing changed, so a typo once read as current.
test('statusOf reports a source that names no file git knows, at the baseline or now', () => {
  const r = repoFixture()
  for (const rel of ['src/a.ts', 'src/early.ts', 'src/dir/x.ts']) r.write(rel, `// ${rel}\n`)
  r.commit('first')
  fs.rmSync(path.join(r.dir, 'src/early.ts'))
  const verified = r.commit('baseline')
  r.write('src/new.ts', '// new\n')
  fs.rmSync(path.join(r.dir, 'src/dir/x.ts'))
  r.commit('after')
  r.write('src/untracked.ts', '// on disk only\n')

  const stale = (...changed) => ({ state: 'stale', changed })
  const bad = (...sources) => ({ state: 'bad-sources', bad: sources })
  for (const [sources, want] of [
    [['src/a.ts'], { state: 'current' }],
    [['src/a.ts', ':!src/none'], { state: 'current' }],
    [['src/dir/'], stale('src/dir/x.ts')],
    [['src/new.ts'], stale('src/new.ts')],
    [['src/*.ts'], stale('src/dir/x.ts', 'src/new.ts')],
    [['src/early.ts'], bad('src/early.ts')],
    [['src/untracked.ts'], bad('src/untracked.ts')],
    [['nope/*.ts'], bad('nope/*.ts')],
    [['src/dir/', 'no/such.ts'], bad('no/such.ts')],
    [['no/such.ts', '/etc/x'], bad('no/such.ts', '/etc/x')],
  ]) {
    assert.deepEqual(statusOf(r.dir, { meta: { sources, verified } }), want, sources.join(', '))
  }
})

// A repo whose README lists `extra` beside src/a.ts, which changed after the stamp.
function badSourceRepo(extra) {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts', extra], base))
  r.write('src/a.ts', 'export const a = 2\n')
  r.commit('change a')
  return r
}

test('statusOf names the sources git refuses instead of reading the failed diff as current', () => {
  for (const bad of ['/src/x', '../x']) {
    const r = badSourceRepo(bad)
    assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'bad-sources', bad: [bad] })
    assert.deepEqual(provenance.snapshot(r.dir).docs[0].bad, [bad])
  }
})

test('statusOf is still not current when the whole diff fails but every source passes alone', () => {
  const r = badSourceRepo('src/b.ts')
  r.write('src/b.ts', 'export const b = 1\n')
  r.commit('add b, so git knows both sources')
  const runner = (repo, args) => (args[0] === 'diff' && args.includes('src/a.ts') && args.includes('src/b.ts') ? null : provenance.git(repo, args))
  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0], runner), { state: 'bad-sources', bad: [] })
})

test('CLI: a source git cannot read is printed under its doc and exits 1', () => {
  const out = run('--repo', badSourceRepo('/src/x').dir)
  assert.equal(out.status, 1, out.stderr)
  assert.match(out.stdout, /README\.md {2}bad-sources\n +bad source: \/src\/x\n/)
})

test('CLI: a source that names no file is printed under its doc and exits 1', () => {
  const out = run('--repo', badSourceRepo('no/such.ts').dir)
  assert.equal(out.status, 1, out.stderr)
  assert.match(out.stdout, /README\.md {2}bad-sources\n +bad source: no\/such\.ts\n/)
})

// Node's spawnSync caps output at 1 MiB by default and reports an overflow as an error with status null; the runner once read that as a plain failure,
// so a `git diff --name-only` past the cap came back null, the changed list empty, and a stale doc reported current.
test('statusOf reports stale with every file listed when the changed-file list is over 1 MiB', () => {
  const r = repoFixture()
  r.write('src/keep.ts', 'export const k = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/'], base))
  // Long names under a deep directory, so fewer files (and a faster commit) clear the 1 MiB mark.
  const dir = `src/${'d'.repeat(200)}/${'e'.repeat(200)}/${'g'.repeat(200)}`
  fs.mkdirSync(path.join(r.dir, dir), { recursive: true })
  const names = []
  for (let i = 0; i < 1400; i++) {
    const rel = `${dir}/${'f'.repeat(230)}${String(i).padStart(4, '0')}.ts`
    fs.writeFileSync(path.join(r.dir, rel), '')
    names.push(rel)
  }
  r.commit('add over a thousand long-named files')
  assert.ok(names.join('\n').length > 1024 * 1024)

  const status = statusOf(r.dir, trackedDocs(r.dir)[0])
  assert.equal(status.state, 'stale')
  assert.deepEqual(status.changed, names)
})

// A spawn that fails outright (git missing, or output past the buffer) is not "git ran and exited non-zero": the runner throws instead of returning
// the null every caller reads as an ordinary failure.
test('git throws, naming the subcommand and the error code, when git cannot be run', () => {
  const r = repoFixture()
  const saved = process.env.PATH
  process.env.PATH = ''
  try {
    assert.throws(() => provenance.git(r.dir, ['rev-parse', 'HEAD']), /^Error: git rev-parse: ENOENT/)
  } finally {
    process.env.PATH = saved
  }
})

test('statusOf treats a directory source as everything under it', () => {
  const r = repoFixture()
  r.write('src/parser/giro.ts', 'export const g = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/parser/'], base))
  r.write('src/parser/creditcard.ts', 'export const c = 1\n')
  r.commit('add a parser')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]).changed, ['src/parser/creditcard.ts'])
})

test('statusOf flags a baseline that is not an ancestor of HEAD', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')
  r.write('README.md', docWith(['src/a.ts'], 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'))
  r.commit('stamp against a commit that is not in history')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'baseline-missing' })
})

test('statusOf flags an amended baseline, though git still resolves the old commit', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.g('commit', '-q', '--amend', '-m', 'init, reworded')
  r.write('README.md', docWith(['src/a.ts'], base))
  r.commit('stamp against the commit that was amended away')
  assert.equal(r.g('cat-file', '-t', base).stdout.trim(), 'commit')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'baseline-missing' })
})

// A repo whose first commit message holds `a;id;b`, so `HEAD^{/a;id;b}` is a revision git resolves; `change` then edits the doc's source.
function revisionFixture({ change }) {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('a;id;b')
  r.write('notes.txt', 'x\n')
  r.commit('second')
  if (change) {
    r.write('src/a.ts', 'export const a = 2\n')
    r.commit('move a')
  }
  const status = (verified, run) => {
    r.write('README.md', docWith(['src/a.ts'], verified))
    r.g('add', 'README.md')
    return statusOf(r.dir, trackedDocs(r.dir)[0], run)
  }
  return { ...r, base, status }
}

test('statusOf reads a stamp that is a revision but not a commit id as baseline-missing, without calling git', () => {
  const r = revisionFixture({ change: true })
  for (const verified of ['HEAD^{/a;id;b}', 'HEAD~1', 'main', '--output=x']) {
    let calls = 0
    const counting = (...args) => {
      calls += 1
      return provenance.git(...args)
    }
    assert.deepEqual(r.status(verified, counting), { state: 'baseline-missing' }, verified)
    assert.equal(calls, 0, verified)
  }
})

test('the CLI says a refused stamp is not a commit id and shows at most its first 40 characters', () => {
  const r = revisionFixture({ change: true })
  const verified = `release/${'x'.repeat(60)}`
  r.write('README.md', docWith(['src/a.ts'], verified))
  r.g('add', 'README.md')
  const out = spawnSync(process.execPath, [fileURLToPath(new URL('./provenance.mjs', import.meta.url)), '--repo', r.dir], { encoding: 'utf8' })
  assert.match(out.stdout, new RegExp(`^ +baseline ${verified.slice(0, 40)} is not a commit id$`, 'm'))
  assert.ok(!out.stdout.includes(verified.slice(0, 41)), out.stdout)
  assert.ok(!out.stdout.includes('not an ancestor'), out.stdout)
})

test('statusOf accepts a full and a 7-character commit id as a stamp', () => {
  for (const change of [true, false]) {
    const r = revisionFixture({ change })
    for (const verified of [r.base, r.base.slice(0, 7)]) {
      const want = change ? { state: 'stale', changed: ['src/a.ts'] } : { state: 'current' }
      assert.deepEqual(r.status(verified), want, verified)
    }
  }
})

test('statusOf flags an empty sources list rather than diffing the whole repo', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', `# Doc\n\n<!-- docs-sync:\n  sources:\n  verified: ${base}\n-->\n`)
  r.commit('doc with no sources')

  assert.deepEqual(statusOf(r.dir, trackedDocs(r.dir)[0]), { state: 'no-sources' })
})

test('slugify matches GitHub heading anchors', () => {
  assert.equal(slugify("Find or bootstrap the repo's checker"), 'find-or-bootstrap-the-repos-checker')
  assert.equal(slugify('Task 4: Reports & exit codes'), 'task-4-reports--exit-codes')
})

test('slugify anchors a heading containing a markdown link by its link text', () => {
  // GitHub parses the markdown first: the anchor comes from the rendered text,
  // so the URL never contributes characters to the slug.
  assert.equal(slugify('Core pipeline ([packages/core](../packages/core/))'), 'core-pipeline-packagescore')
  assert.equal(slugify('Comparator ([indexComparison.ts](../src/indexComparison.ts))'), 'comparator-indexcomparisonts')
})

test('slugify reads a link as the link parser does: balanced parentheses, and no link without a valid target', () => {
  assert.equal(slugify('[x](a(b).md)'), 'x')
  assert.equal(slugify('See [a](x y)'), 'see-ax-y')
  assert.equal(slugify('[a]()'), 'a')
})

test('slugify keeps non-ASCII letters and numbers, as GitHub does', () => {
  assert.equal(slugify('Café'), 'café')
  assert.equal(slugify('Über die Größe'), 'über-die-größe')
  assert.equal(slugify('日本語 ok'), '日本語-ok')
  assert.equal(slugify('snake_case & ü'), 'snake_case--ü')
})

test('a heading is trimmed before characters are removed, as GitHub does; a closing # run is dropped from a # heading only', () => {
  assert.equal(slugify('🚀 Getting started'), '-getting-started')
  assert.equal(slugify('Done ✅'), 'done-')
  assert.deepEqual(headingsOf('#   Title  \n  Two  \n==='), ['title', 'two'])
  assert.deepEqual(headingsOf('# Title ##\n# Title ##  \n# a # #\n# b \\#\n# c#\nd #\n---\n'), ['title', 'title-1', 'a-', 'b-', 'c', 'd-'])
})

test('headingsOf reads a CRLF doc the same as its LF copy, fenced # lines left out', () => {
  const lf = '# t\n\n```sh\n# one\n\n# two\n[x](nope.md)\n```\n#\n## 🚀 Go ##\n'
  assert.deepEqual(headingsOf(lf), ['t', '-go'])
  assert.deepEqual(headingsOf(lf.replace(/\n/g, '\r\n')), ['t', '-go'])
})

test('checkLinks matches the anchor GitHub gives a heading that starts with an emoji', () => {
  const r = repoFixture()
  const text = '# Doc\n\n## 🚀 Getting started\n\n[ok](#-getting-started)\n[bad](#getting-started)\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', text), [{ line: 6, target: '#getting-started', reason: 'no such heading in this doc' }])
})

test('checkLinks follows a target with balanced parentheses, and the outer target of a linked image', () => {
  const r = repoFixture()
  r.write('app/(app)/page.tsx', '')
  r.write('b.svg', '')
  const text = '# Doc\n\n[p](app/(app)/page.tsx)\n[![ci](b.svg)](docs/ci.md)\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', text), [{ line: 4, target: 'docs/ci.md', reason: 'no such file' }])
})

// The anchors GitHub gives, case by case; md-links.test.mjs holds the links of the same cases.
for (const { name, markdown, slugs: recorded, ids = [], ours } of GITHUB_CASES) {
  if (!recorded) continue
  test(`headingsOf and anchorsOf give the anchors GitHub gives: ${name}`, () => {
    const slugs = ours?.slugs ?? recorded
    for (const text of [markdown, markdown.replace(/\n/g, '\r\n')]) {
      assert.deepEqual(headingsOf(text), slugs, JSON.stringify(text))
      assert.deepEqual(anchorsOf(text), new Set([...slugs, ...(ours?.ids ?? ids)]), JSON.stringify(text))
    }
  })
}

// GitHub shows a name that HTML does not have as written, so it is not in the table: an entity we do not know gives nothing (see `ENTITIES`).
test('an unknown entity gives nothing, also when its name is one that every object has', () => {
  for (const name of ['copy', 'nosuch', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.deepEqual(headingsOf(`# a &${name}; b`), ['a--b'], name)
    assert.deepEqual(anchorsOf(`para &${name}; x <a id="in"></a>\n\n<div>&${name};</div>\n`), new Set(['in']), name)
  }
})

test('headingsOf reads no heading in frontmatter', () => {
  assert.deepEqual(headingsOf('---\n# note\ntitle: x\n---\n\n# Doc\n'), ['doc'])
})

test('checkLinks accepts an anchor to any spelling of id, and of name on an <a>, here and in another file', () => {
  const r = repoFixture()
  const live = [
    '<a id="foo"></a>', "<a id='foo'></a>", '<a id=foo></a>', '<a name="foo"></a>', "<A NAME='foo'>x</A>", '<a class="x"\n   name=foo>', '<div id="foo">',
    '<div>\n<p id="foo">\n</div>', 'text <span id="foo">x</span>', '## Head <a id="foo"></a>', '- <a id="foo"></a>',
  ]
  const dead = [
    '```\n<a id="foo"></a>\n```', '- a\n\n  ~~~\n  <a id="foo"></a>\n  ~~~', '    <a id="foo"></a>', '`<a id="foo"></a>`', '## Head `<a id="foo"></a>`',
    '<!-- <a id="foo"></a> -->', '<!--\n\n<a id="foo"></a>\n-->', 'text <!-- <a id="foo"></a> --> text', '<span name="foo"></span>', '<a id="Foo"></a>',
    '<a data-id="foo"></a>', '\\<a id="foo"></a>',
  ]
  for (const doc of [...live, ...dead]) {
    r.write('docs/other.md', `${doc}\n`)
    const reasons = checkLinks(r.dir, 'README.md', `[x](#foo) [y](docs/other.md#foo)\n\n${doc}\n`).map((d) => d.reason)
    assert.deepEqual(reasons, live.includes(doc) ? [] : ['no such heading in this doc', 'no such heading in the target doc'], doc)
  }
})

test('checkLinks: a heading with emphasis is reached by its rendered text, not by its source', () => {
  const r = repoFixture()
  assert.deepEqual(checkLinks(r.dir, 'README.md', '## _Foo_ bar\n\n[ok](#foo-bar)\n[bad](#_foo_-bar)\n'), [
    { line: 4, target: '#_foo_-bar', reason: 'no such heading in this doc' },
  ])
})

// In a child process, because only killing it ends a scan that has become quadratic. `skills/audit/test/linear-scan.test.mjs` holds the larger inputs.
// The list markers are 100 KB, not 1 MB: coverage makes the block parser about 10 times slower, and `tests-sync` runs this suite with it on.
test('anchorsOf reads up to 1 MB of hostile Markdown within 2 s', () => {
  const script = `
    const { anchorsOf } = await import(${JSON.stringify(new URL('./provenance.mjs', import.meta.url).href)})
    const ticks = []
    for (let n = 1, size = 0; size < 1_000_000; size += n + 1, n++) ticks.push('\`'.repeat(n))
    const inputs = {
      '[': '['.repeat(1_000_000),
      '<a': '<a'.repeat(500_000),
      _: '_'.repeat(1_000_000),
      'a _': 'a _'.repeat(333_000),
      'backticks of growing length': ticks.join('a'),
      'list markers and blank lines': '- '.repeat(10_000) + 'a' + '\\n'.repeat(80_000),
    }
    const slow = []
    for (const [name, text] of Object.entries(inputs)) {
      for (const doc of ['# ' + text, text]) {
        const start = performance.now()
        anchorsOf(doc)
        if (performance.now() - start >= 2000) slow.push(name)
      }
    }
    console.log(JSON.stringify(slow))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 24_000, killSignal: 'SIGKILL' })
  assert.equal(r.signal, null, 'still running after 24 s')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), [])
})

test('headingsOf suffixes a repeated slug -1, -2, as GitHub does', () => {
  assert.deepEqual(headingsOf('# Doc\n\n## Notes\n\n## Notes\n\n## Notes\n'), ['doc', 'notes', 'notes-1', 'notes-2'])
  // The suffixed slug is itself taken, so the counter moves past it.
  assert.deepEqual(headingsOf('## A\n\n## A-1\n\n## A\n'), ['a', 'a-1', 'a-2'])
})

test('headingsOf: three equal headings, and one whose suffixed slug is taken by a real heading', () => {
  assert.deepEqual(headingsOf('# a\n# a\n# a\n'), ['a', 'a-1', 'a-2'])
  assert.deepEqual(headingsOf('# a\n# a-1\n# a\n'), ['a', 'a-1', 'a-2'])
})

test('checkLinks resolves a non-ASCII anchor and the second of two same-named headings', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  const text = '# Doc\n\n## Café\n\n## Notes\n\n## Notes\n\nSee [c](#café), [n](#notes-1) and [x](#notes-2).\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', text), [{ line: 9, target: '#notes-2', reason: 'no such heading in this doc' }])
})

// GitHub resolves `#%C3%BCberblick` and `#überblick` to the same heading; the anchor was once compared still percent-encoded, so it never matched.
test('checkLinks resolves a percent-encoded non-ASCII anchor, in this doc and in another', () => {
  const r = repoFixture()
  r.write('docs/other.md', '# Other\n\n## Überblick\n')
  r.commit('init')
  const text = '# Doc\n\n## Überblick\n\nSee [u](#%C3%BCberblick) and [o](docs/other.md#%C3%BCberblick).\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', text), [])
})

test('checkLinks still reports a malformed percent-escape anchor to a missing heading, with the target as written', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'README.md', '# Doc\n\nSee [m](#%E0%A4%A).\n'), [
    { line: 3, target: '#%E0%A4%A', reason: 'no such heading in this doc' },
  ])
})

test('checkLinks reports a used definition once, on its own line, however often it is used; an unused one is no link', () => {
  const r = repoFixture()
  assert.deepEqual(checkLinks(r.dir, 'README.md', '[a][r] and [r]\n\n[r]: gone.md\n[s]: gone2.md\n'), [{ line: 3, target: 'gone.md', reason: 'no such file' }])
})

test('checkLinks reports a dead <img src> and <a href>, and no link that stands only in a comment', () => {
  const r = repoFixture()
  assert.deepEqual(checkLinks(r.dir, 'README.md', '<!--\n[x](gone.md)\n-->\n\na <!-- [y](gone.md) --> b\n'), [])
  assert.deepEqual(checkLinks(r.dir, 'README.md', '<p>\n<img src="gone.png">\n</p>\n\nx <a href="#nope">y</a>\n'), [
    { line: 2, target: 'gone.png', reason: 'no such file' },
    { line: 5, target: '#nope', reason: 'no such heading in this doc' },
  ])
})

test('checkLinks accepts a link to a file that exists', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [a](src/a.ts).\n'), [])
})

test('checkLinks reports a link to a file that does not exist', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')
  const dead = checkLinks(r.dir, 'README.md', 'See [b](src/b.ts).\n')
  assert.equal(dead.length, 1)
  assert.equal(dead[0].target, 'src/b.ts')
  assert.equal(dead[0].line, 1)
})

test('checkLinks ignores a trailing line number on the target', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [a:12](src/a.ts:12).\n'), [])
})

test('checkLinks resolves a target relative to the repo root as well as the doc', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'docs/guide.md', 'See [a](src/a.ts).\n'), [])
})

test('checkLinks skips external targets', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  const text = 'See [site](https://example.com) and [mail](mailto:a@example.com).\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', text), [])
})

test('checkLinks accepts an anchor that matches a heading in the target doc', () => {
  const r = repoFixture()
  r.write('docs/guide.md', '# Guide\n\n## Money rules\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [rules](docs/guide.md#money-rules).\n'), [])
})

test('checkLinks judges two anchors into one target doc each on its own', () => {
  const r = repoFixture()
  r.write('docs/guide.md', '# Guide\n\n## Money rules\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'README.md', '[a](docs/guide.md#cash-rules) [b](docs/guide.md#money-rules)\n'), [
    { line: 1, target: 'docs/guide.md#cash-rules', reason: 'no such heading in the target doc' },
  ])
})

test('checkLinks reports an anchor with no matching heading', () => {
  const r = repoFixture()
  r.write('docs/guide.md', '# Guide\n\n## Money rules\n')
  r.commit('init')
  const dead = checkLinks(r.dir, 'README.md', 'See [rules](docs/guide.md#cash-rules).\n')
  assert.equal(dead.length, 1)
  assert.match(dead[0].reason, /heading/)
})

test('checkLinks leaves an anchor on a non-markdown target alone: a source link with a line anchor stays live', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('docs/notes.txt', 'plain\n')
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [a](src/a.ts#L12) and [notes](docs/notes.txt#top).\n'), [])
})

test('checkLinks checks a same-doc anchor against the doc itself', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  const text = '# Doc\n\n## Money\n\nSee [money](#money) and [gone](#nowhere).\n'
  const dead = checkLinks(r.dir, 'README.md', text)
  assert.equal(dead.length, 1)
  assert.equal(dead[0].target, '#nowhere')
})

test('checkLinks agrees with md-links: a leading / is the repo root, <…> is unwrapped, %-escapes decode, code spans are not links', () => {
  const r = repoFixture()
  r.write('docs/overview.md', '# Overview\n')
  r.write('docs/subsystems/board.md', '# Board\n')
  const text = '[a](/docs/overview.md) [b](<subsystems/board.md>) [c](overview%2Emd)\n\n`[types](shared/types.ts)`\n'
  r.write('docs/x.md', text)
  r.commit('init')
  assert.deepEqual(checkLinks(r.dir, 'docs/x.md', text), [])
})

test('checkLinks reads a target as a URL: the query is cut, every escape decodes, and a line of the source view is no heading', () => {
  const r = repoFixture()
  r.write('README.md', '# T\n')
  r.write('C#.md', '# C\n')
  r.commit('init')
  const live = '[a](C%23.md) [b](README.md?plain=1#L10) ![c](README.md?raw=true) [d](README.md?plain=1#t)\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', live), [])

  for (const [target, reason] of [
    ['gone.md?raw=true', 'no such file'],
    ['what%3F.md', 'no such file'],
    ['README.md#L10', 'no such heading in the target doc'],
    ['README.md?plain=1#nope', 'no such heading in the target doc'],
    ['%2e%2e%2fx.md', 'outside the repo'],
  ]) {
    assert.deepEqual(checkLinks(r.dir, 'README.md', `[a](${target})\n`), [{ line: 1, target, reason }], target)
  }
})

test('checkLinks skips links inside a fenced block, and a # line inside one is not a heading', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  const text = '# Doc\n\n```sh\n# comment\n[x](nope.md)\n```\n\nSee [c](#comment).\n'
  const dead = checkLinks(r.dir, 'README.md', text)
  assert.deepEqual(dead, [{ line: 8, target: '#comment', reason: 'no such heading in this doc' }])
})

test('checkLinks reports a missing file, keeping the raw target and its line', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  const dead = checkLinks(r.dir, 'docs/x.md', 'one\n[n](#nope) [m](<gone file.md#h> "t")\n')
  assert.deepEqual(dead, [
    { line: 2, target: '#nope', reason: 'no such heading in this doc' },
    { line: 2, target: 'gone file.md#h', reason: 'no such file' },
  ])
})

test('checkLinks resolves an anchor to a heading that holds inline code (the span is part of the slug)', () => {
  const r = repoFixture()
  r.write('docs/run-json.md', '# Run\n\n## `state`\n\n## The `foo` option\n\n```sh\n# not a heading\n```\n')
  r.commit('init')
  const text = '[s](run-json.md#state) [f](run-json.md#the-foo-option) [n](run-json.md#not-a-heading)\n'
  assert.deepEqual(checkLinks(r.dir, 'docs/x.md', text), [
    { line: 1, target: 'run-json.md#not-a-heading', reason: 'no such heading in the target doc' },
  ])
})

test('checkLinks skips links with an RFC 3986 scheme holding a digit, +, - or .', () => {
  const r = repoFixture()
  r.write('README.md', '# R\n')
  r.commit('init')
  const text = '[r](git+ssh://host/repo.git) [s](ms-settings:display) [t](x-man-page://ls) [u](s3://bucket/key) [v](a.b:x)\n'
  assert.deepEqual(checkLinks(r.dir, 'README.md', text), [])
})

const SCRIPT = fileURLToPath(new URL('./provenance.mjs', import.meta.url))
const run = (...args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' })

test('the report names each doc, its state and what changed', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts'], base))
  r.write('GUIDE.md', docWith(['src/a.ts']))
  r.write('src/a.ts', 'export const a = 2\n')
  r.commit('change a')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /README\.md\s+stale/)
  assert.match(out.stdout, /src\/a\.ts/)
  assert.match(out.stdout, /GUIDE\.md\s+unstamped/)
})

// /docs-sync's SKILL.md reads this exact line as "the repo has never been set up" and bootstraps it, so the wording and the exit code are a contract.
test('a git repo with no stamped doc and no plan reports nothing tracked yet and exits 0', () => {
  const r = repoFixture()
  r.write('README.md', '# Plain readme, no docs-sync block\n')
  r.write('src/a.ts', 'export const a = 1\n')
  r.commit('init')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 0)
  assert.equal(out.stderr, '')
  assert.equal(out.stdout, 'no docs carry a docs-sync block — nothing is tracked yet\n')
})

// git reads the index for ls-files and not for `rev-parse --is-inside-work-tree`, so a corrupt one fails only the listing.
function corruptIndex(r) {
  fs.writeFileSync(path.join(r.dir, '.git/index'), 'not an index')
  assert.equal(provenance.git(r.dir, ['rev-parse', '--is-inside-work-tree']), 'true')
  assert.equal(provenance.git(r.dir, ['ls-files']), null)
}

test('a listing git fails is read as no docs, not as a crash', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')
  assert.deepEqual(lsFiles(r.dir, ['*.md']), ['README.md'])
  const failing = (repo, args) => (args[0] === 'ls-files' ? null : provenance.git(repo, args))
  assert.deepEqual(lsFiles(r.dir, ['*.md'], failing), [])
  assert.deepEqual(trackedDocs(r.dir, failing), [])
})

// This pins what the CLI answers today, not what it should answer: the repo does hold a stamped doc.
test('CLI: a corrupt index without a plan reads as nothing tracked yet and exits 0', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')
  corruptIndex(r)

  const out = run('--repo', r.dir)
  assert.equal(out.stderr, '')
  assert.equal(out.status, 0)
  assert.equal(out.stdout, 'no docs carry a docs-sync block — nothing is tracked yet\n')
})

test('CLI: a corrupt index with a plan reports every planned doc as untracked and exits 1', () => {
  const r = greenPlanRepo()
  corruptIndex(r)

  const out = run('--repo', r.dir)
  assert.equal(out.stderr, '')
  assert.equal(out.status, 1)
  assert.match(out.stdout, /planned-untracked: docs\/overview\.md/)
})

test('a stamped doc without a plan is reported, not "nothing tracked yet"', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')

  const out = run('--repo', r.dir)
  assert.doesNotMatch(out.stdout, /nothing is tracked yet/)
  assert.match(out.stdout, /plan: none \(legacy mode/)
})

test('a dead link exits 1', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('README.md', '# Doc\n\nSee [b](src/b.ts).\n\n' + renderStamp({ sources: ['src/a.ts'] }))
  r.commit('init')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /src\/b\.ts/)
})

// SKILL.md has the script run from the skill's own directory, which may be reached through a symlink (e.g. `~/.claude/skills`).
// The entry guard once compared that argv path with import.meta.url's real path, never matched, and skipped main(): no output, exit 0 — a
// repo full of drift read as clean. Invoking through a symlink must run the report exactly as invoking the file does.
test('invoked through a symlink, the report still runs and a dead link still exits 1', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('README.md', '# Doc\n\nSee [b](src/b.ts).\n\n' + renderStamp({ sources: ['src/a.ts'] }))
  r.commit('init')
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-link-'))
  const link = path.join(linkDir, 'tools')
  fs.symlinkSync(path.dirname(SCRIPT), link, 'dir')

  const out = spawnSync('node', [path.join(link, 'provenance.mjs'), '--repo', r.dir], { encoding: 'utf8' })
  assert.equal(out.status, 1)
  assert.match(out.stdout, /docs-sync — 1 doc\(s\) tracked/)
  assert.match(out.stdout, /src\/b\.ts/)
})

test('staleness alone exits 0', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts'], base))
  r.write('src/a.ts', 'export const a = 2\n')
  r.commit('change a')

  assert.equal(run('--repo', r.dir).status, 0)
})

test('--stamp writes HEAD into one doc and makes it current', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('README.md', docWith(['src/a.ts']))
  r.write('GUIDE.md', docWith(['src/a.ts']))
  const head = r.commit('init')

  assert.equal(run('--repo', r.dir, '--stamp', 'README.md').status, 0)

  const readme = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8')
  assert.equal(parseStamp(readme).verified, head)
  const guide = fs.readFileSync(path.join(r.dir, 'GUIDE.md'), 'utf8')
  assert.equal(parseStamp(guide).verified, null)
})

test('--stamp through a symlink stamps the target and keeps the link', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'one\n')
  r.write('docs/real.md', docWith(['src/a.ts'], 'abc1234'))
  fs.symlinkSync('docs/real.md', path.join(r.dir, 'README.md'))
  const head = r.commit('init')
  const out = run('--repo', r.dir, '--stamp', 'README.md')
  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.lstatSync(path.join(r.dir, 'README.md')).isSymbolicLink(), true)
  assert.equal(fs.readlinkSync(path.join(r.dir, 'README.md')), 'docs/real.md')
  assert.ok(fs.readFileSync(path.join(r.dir, 'docs/real.md'), 'utf8').includes(head.slice(0, 7)))
})

test("--stamp keeps the doc's permission bits, whatever the umask", () => {
  const r = repoFixture()
  r.write('src/a.ts', 'one\n')
  r.write('README.md', docWith(['src/a.ts'], 'abc1234'))
  const head = r.commit('init')
  const doc = path.join(r.dir, 'README.md')
  for (const mode of [0o755, 0o600, 0o664]) {
    fs.writeFileSync(doc, docWith(['src/a.ts'], 'abc1234'))
    fs.chmodSync(doc, mode)
    const out = spawnSync('sh', ['-c', 'umask 077; exec "$@"', 'sh', process.execPath, SCRIPT, '--repo', r.dir, '--stamp', 'README.md'], { encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
    assert.equal(fs.statSync(doc).mode & 0o7777, mode)
    assert.ok(fs.readFileSync(doc, 'utf8').includes(head.slice(0, 7)))
  }
})

test('--stamp-all is not a flag and does not quietly do nothing', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')

  const out = run('--repo', r.dir, '--stamp-all')
  assert.equal(out.status, 2)
  assert.match(out.stderr, /unknown argument/)
})

test('a value flag given no value is refused and touches no doc', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts']))
  r.write('OLD.md', legacyDoc(['src/a.ts'], base))
  r.commit('docs')
  const docs = () => ['README.md', 'OLD.md'].map((p) => fs.readFileSync(path.join(r.dir, p), 'utf8'))
  const before = docs()

  const cases = [
    ['--stamp', ['--repo', r.dir, '--stamp']],
    ['--migrate', ['--repo', r.dir, '--migrate']],
    ['--repo', ['--repo']],
    ['--stamp', ['--stamp', '--repo', r.dir]],
  ]
  for (const [flag, args] of cases) {
    const out = spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', cwd: r.dir })
    assert.equal(out.status, 2, args.join(' '))
    assert.match(out.stderr, new RegExp(`^missing value for ${flag}\nusage:`), args.join(' '))
    assert.deepEqual(docs(), before, args.join(' '))
  }
})

// --- the legacy shape, and moving off it ---------------------------------------

test('trackedDocs reads a legacy and a canonical doc side by side', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('OLD.md', legacyDoc(['src/a.ts'], base))
  r.write('NEW.md', docWith(['src/a.ts'], base))
  r.commit('docs')

  const docs = trackedDocs(r.dir)
  assert.deepEqual(docs.map((d) => d.path), ['NEW.md', 'OLD.md'])
  assert.deepEqual(docs.map((d) => statusOf(r.dir, d).state), ['current', 'current'])
})

test('--stamp converts a legacy doc as it stamps it', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('README.md', legacyDoc(['src/a.ts'], null, 'readme'))
  const head = r.commit('init')

  assert.equal(run('--repo', r.dir, '--stamp', 'README.md').status, 0)

  const out = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8')
  assert.ok(!out.includes('---'))
  assert.ok(out.endsWith('-->\n'))
  assert.deepEqual(parseStamp(out), { sources: ['src/a.ts'], kind: 'readme', verified: head })
})

test('--migrate moves the stamp and leaves the baseline exactly where it was', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', legacyDoc(['src/a.ts'], base, 'readme'))
  r.commit('doc')

  const out = run('--repo', r.dir, '--migrate', 'README.md')
  assert.equal(out.status, 0)
  assert.match(out.stdout, /moved the stamp to the bottom of README\.md/)

  const text = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8')
  assert.ok(!text.includes('---'))
  assert.deepEqual(parseStamp(text), { sources: ['src/a.ts'], kind: 'readme', verified: base })
  assert.equal(statusOf(r.dir, trackedDocs(r.dir)[0]).state, 'current')
})

test('--migrate is a no-op on a doc already in the canonical shape', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', docWith(['src/a.ts'], base))
  r.commit('doc')
  const before = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8')

  const out = run('--repo', r.dir, '--migrate', 'README.md')
  assert.equal(out.status, 0)
  assert.match(out.stdout, /already carries a comment stamp/)
  assert.equal(fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8'), before)
})

test('--migrate-all converts every legacy doc and counts what it touched', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('A.md', legacyDoc(['src/a.ts'], base))
  r.write('B.md', legacyDoc(['src/a.ts'], base))
  r.write('C.md', docWith(['src/a.ts'], base))
  r.commit('docs')

  const out = run('--repo', r.dir, '--migrate-all')
  assert.equal(out.status, 0)
  assert.match(out.stdout, /2 of 3 doc\(s\) converted/)
  for (const rel of ['A.md', 'B.md', 'C.md']) {
    const text = fs.readFileSync(path.join(r.dir, rel), 'utf8')
    assert.ok(!text.includes('---'), rel)
    assert.equal(parseStamp(text).verified, base)
  }
})

test('--migrate and --migrate-all outside a git repository exit 2 and convert nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-nogit-'))
  const doc = path.join(dir, 'README.md')
  const body = legacyDoc(['src/a.ts'], 'abc1234')
  fs.writeFileSync(doc, body)
  for (const args of [['--migrate-all'], ['--migrate', 'README.md']]) {
    const out = spawnSync('node', [SCRIPT, '--repo', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
    })
    assert.equal(out.status, 2, args.join(' '))
    assert.match(out.stderr, /^not a git repository: /, args.join(' '))
    assert.equal(out.stdout, '', args.join(' '))
    assert.equal(fs.readFileSync(doc, 'utf8'), body, args.join(' '))
  }
})

// --- kind in the stamp -------------------------------------------------------

function kindDoc(sources, kind, verified) {
  return `# Doc\n\n` + renderStamp({ sources, kind, verified })
}

test('parseStamp reads a kind', () => {
  const meta = parseStamp(kindDoc(['src/a.ts'], 'subsystem', 'abc1234'))
  assert.equal(meta.kind, 'subsystem')
  assert.deepEqual(meta.sources, ['src/a.ts'])
  assert.equal(meta.verified, 'abc1234')
})

test('parseStamp omits the kind key entirely when absent', () => {
  // deepEqual under strict mode: {kind: undefined} would not equal this shape.
  assert.deepEqual(parseStamp(TRACKED), {
    sources: ['server/src/utils/money.ts', 'server/src/services/parser/'],
    verified: '3f2a1bc',
  })
})

test('writeVerified preserves a kind line inside the block', () => {
  const out = writeVerified(kindDoc(['src/a.ts'], 'workflow'), 'beefcafe')
  const meta = parseStamp(out)
  assert.equal(meta.kind, 'workflow')
  assert.equal(meta.verified, 'beefcafe')
})

// --- plan file parsing --------------------------------------------------------

const PLAN_FULL = `# layout contract
docs-sync-plan: 1
layout: standard-1
docs:
  - path: docs/overview.md
    kind: overview
  - path: docs/subsystems/parser.md
    kind: subsystem
    note: bank statement parsing end to end
out-of-scope:
  - path: docs/plans/
    reason: records of a moment
`

test('parsePlan reads version, layout, docs and out-of-scope', () => {
  const plan = parsePlan(PLAN_FULL)
  assert.equal(plan.version, 1)
  assert.equal(plan.layout, 'standard-1')
  assert.deepEqual(plan.docs, [
    { path: 'docs/overview.md', kind: 'overview' },
    { path: 'docs/subsystems/parser.md', kind: 'subsystem', note: 'bank statement parsing end to end' },
  ])
  assert.deepEqual(plan.outOfScope, [{ path: 'docs/plans/', reason: 'records of a moment' }])
})

test('parsePlan skips comments and blank lines', () => {
  const plan = parsePlan('# a\n\ndocs-sync-plan: 1\n\n# b\nlayout: standard-1\n')
  assert.equal(plan.layout, 'standard-1')
})

test('parsePlan throws on an unknown top-level key, naming the line', () => {
  assert.throws(() => parsePlan('docs-sync-plan: 1\nlayout: standard-1\nextras: yes\n'), /plan:3/)
})

test('parsePlan throws on tab indentation', () => {
  assert.throws(() => parsePlan('docs-sync-plan: 1\nlayout: standard-1\ndocs:\n\t- path: a.md\n'), /tabs/)
})

test('parsePlan throws on a duplicate path across both lists', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: docs/overview.md\n    kind: overview\nout-of-scope:\n  - path: docs/overview.md\n    reason: also here\n`
  assert.throws(() => parsePlan(text), /duplicate path/)
})

test('parsePlan throws on each misplaced line, naming the rule', () => {
  const HEAD = 'docs-sync-plan: 1\nlayout: standard-1\n'
  const cases = [
    ['docs: inline', `${HEAD}docs: a.md\n`, /plan:3.*docs: takes no inline value/],
    ['path outside a list', `${HEAD}  - path: a.md\n`, /plan:3.*list item outside docs: or out-of-scope:/],
    ['path under overlap-ok', `${HEAD}overlap-ok:\n  - path: a.md\n`, /plan:4.*overlap-ok items are `- pair: a ~ b`, not paths/],
    ['pair outside overlap-ok', `${HEAD}docs:\n  - pair: a.md ~ b.md\n`, /plan:4.*pair: belongs to overlap-ok items/],
    ['reason on a docs item', `${HEAD}docs:\n  - path: a.md\n    reason: why\n`, /plan:5.*reason: belongs to out-of-scope items/],
    ['kind on an out-of-scope item', `${HEAD}out-of-scope:\n  - path: a.md\n    kind: guide\n`, /plan:5.*kind: belongs to docs items/],
    ['note on an overlap-ok item', `${HEAD}overlap-ok:\n  - pair: a.md ~ b.md\n    note: x\n`, /plan:5.*note: belongs to docs items/],
    ['no layout', 'docs-sync-plan: 1\ndocs:\n  - path: a.md\n    kind: overview\n', /plan: layout is required/],
  ]
  for (const [name, text, re] of cases) assert.throws(() => parsePlan(text), re, name)
})

test('parsePlan reads a CRLF plan, spaces around its values included, as its LF copy', () => {
  const text = PLAN_FULL.replace('layout: standard-1', 'layout:   standard-1  ').replace('kind: overview', 'kind:  overview  ')
  assert.deepEqual(parsePlan(text), parsePlan(PLAN_FULL))
  assert.deepEqual(parsePlan(text.replaceAll('\n', '\r\n')), parsePlan(PLAN_FULL))
})

test('parsePlan takes no field value of spaces alone and no top-level value with a space or a line break inside', () => {
  const ITEM = 'docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: a.md\n'
  for (const [name, text, at] of [
    ['a note of spaces', `${ITEM}    note:${' '.repeat(5)}\n`, 5],
    ['a note with nothing after the colon', `${ITEM}    note:\n`, 5],
    ['a top-level value with a space', 'docs-sync-plan: 1\ndocs: b c\n', 2],
    ...['\r', '\u2028', '\u2029'].map((br) => [`a note with ${JSON.stringify(br)} inside`, `${ITEM}    note: a${br}b\n`, 5]),
  ]) assert.throws(() => parsePlan(text), { message: new RegExp(`^plan:${at}: unrecognized line: `) }, name)
})

test('--stamp outside a git repository exits 2 and leaves the doc byte-identical', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-nogit-'))
  const doc = path.join(dir, 'README.md')
  const body = docWith(['src/a.ts'])
  fs.writeFileSync(doc, body)
  const r = spawnSync('node', [SCRIPT, '--repo', dir, '--stamp', 'README.md'], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
  })
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /not a git repository/)
  assert.equal(fs.readFileSync(doc, 'utf8'), body)
})

test('--stamp in a repository with no commit exits 2, says so, and leaves the doc byte-identical', () => {
  const r = repoFixture()
  const body = docWith(['src/a.ts'])
  r.write('README.md', body)
  const out = run('--repo', r.dir, '--stamp', 'README.md')
  assert.equal(out.status, 2, out.stderr)
  assert.equal(out.stderr, `no commit to stamp against yet: ${r.dir}\n`)
  assert.equal(fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8'), body)
})

test('parsePlan throws on an unknown kind', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: a.md\n    kind: essay\n`
  assert.throws(() => parsePlan(text), /unknown kind/)
})

test('parsePlan throws when an out-of-scope entry has no reason', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\nout-of-scope:\n  - path: docs/plans/\n`
  assert.throws(() => parsePlan(text), /no reason/)
})

const PLAN_OVERLAP = `docs-sync-plan: 1
layout: standard-1
docs:
  - path: docs/subsystems/a.md
    kind: subsystem
  - path: docs/subsystems/b.md
    kind: subsystem
overlap-ok:
  - pair: docs/subsystems/a.md ~ docs/subsystems/b.md
    reason: same files, different register
`

test('parsePlan reads an overlap-ok pair', () => {
  const plan = parsePlan(PLAN_OVERLAP)
  assert.deepEqual(plan.overlapOk, [
    {
      pair: ['docs/subsystems/a.md', 'docs/subsystems/b.md'],
      reason: 'same files, different register',
    },
  ])
})

test('parsePlan throws when an overlap-ok pair has no reason', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\noverlap-ok:\n  - pair: docs/a.md ~ docs/b.md\n`
  assert.throws(() => parsePlan(text), /no reason/)
})

test('parsePlan throws on an overlap-ok pair that names one doc twice', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\noverlap-ok:\n  - pair: docs/a.md ~ docs/a.md\n    reason: nope\n`
  assert.throws(() => parsePlan(text), /two different docs/)
})

test('parsePlan throws on a malformed overlap-ok pair, naming the line', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\noverlap-ok:\n  - pair: docs/a.md docs/b.md\n    reason: no tilde\n`
  assert.throws(() => parsePlan(text), /plan:4/)
})

// A pair naming a doc that is not planned is a typo that would otherwise
// suppress nothing, silently — the failure mode the whole plan file exists to
// prevent.
test('parsePlan throws on an overlap-ok pair naming an unplanned doc', () => {
  const text = `docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: docs/subsystems/a.md\n    kind: subsystem\noverlap-ok:\n  - pair: docs/subsystems/a.md ~ docs/subsystems/ghost.md\n    reason: typo\n`
  assert.throws(() => parsePlan(text), /not in the plan/)
})

test('parsePlan throws when the version key is missing', () => {
  assert.throws(() => parsePlan('layout: standard-1\n'), /docs-sync-plan must be 1/)
})

// --- path coverage and overlap ------------------------------------------------

test('coversPath contains at path boundaries only', () => {
  assert.ok(coversPath('src', 'src/lib/a.ts'))
  assert.ok(coversPath('src/a.ts', 'src/a.ts'))
  assert.ok(!coversPath('src/li', 'src/lib'))
  assert.ok(!coversPath('src/lib', 'src/li'))
})

const seamDoc = (p, kind, sources) => ({ path: p, meta: { sources, verified: null, kind } })

test('overlapWarnings flags two seam docs with identical sources', () => {
  const warnings = overlapWarnings([
    seamDoc('docs/subsystems/a.md', 'subsystem', ['server/x.ts', 'client/y.ts']),
    seamDoc('docs/subsystems/b.md', 'subsystem', ['server/x.ts', 'client/y.ts']),
  ])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /2\/2 and 2\/2/)
})

test('overlapWarnings judges a workflow doc like a subsystem doc, against either kind', () => {
  for (const [kind, file] of [['subsystem', 'docs/subsystems/b.md'], ['workflow', 'docs/workflows/b.md']]) {
    assert.deepEqual(overlapWarnings([seamDoc('docs/workflows/a.md', 'workflow', ['server/x.ts']), seamDoc(file, kind, ['server/x.ts'])]), [
      `docs/workflows/a.md ~ ${file} share 1/1 and 1/1 sources`,
    ])
  }
})

test('overlapWarnings stays quiet when only one source of many is shared', () => {
  const warnings = overlapWarnings([
    seamDoc('docs/subsystems/a.md', 'subsystem', ['shared/types.ts', 'server/a.ts', 'server/b.ts']),
    seamDoc('docs/subsystems/b.md', 'subsystem', ['shared/types.ts', 'client/c.ts', 'client/d.ts']),
  ])
  assert.deepEqual(warnings, [])
})

// Each pair is judged in both orders: the two docs' sources are normalized and counted separately.
const overlapBothWays = (a, b) => {
  const docs = [seamDoc('docs/subsystems/a.md', 'subsystem', a), seamDoc('docs/subsystems/b.md', 'subsystem', b)]
  return [overlapWarnings(docs), overlapWarnings([...docs].reverse())]
}

test('overlapWarnings counts a directory source as sharing the files under it', () => {
  assert.deepEqual(overlapBothWays(['server/src/rows/'], ['server/src/rows/a.ts', 'server/src/rows/b.ts']), [
    ['docs/subsystems/a.md ~ docs/subsystems/b.md share 1/1 and 2/2 sources'],
    ['docs/subsystems/b.md ~ docs/subsystems/a.md share 2/2 and 1/1 sources'],
  ])
})

test('overlapWarnings reads a ./ source as the same path without it', () => {
  assert.deepEqual(overlapBothWays(['./server/x.ts'], ['server/x.ts']), [
    ['docs/subsystems/a.md ~ docs/subsystems/b.md share 1/1 and 1/1 sources'],
    ['docs/subsystems/b.md ~ docs/subsystems/a.md share 1/1 and 1/1 sources'],
  ])
})

test('overlapWarnings stays quiet when only the narrow doc shares half its sources', () => {
  assert.deepEqual(overlapBothWays(['server/x.ts'], ['server/x.ts', 'server/a.ts', 'server/b.ts', 'server/c.ts']), [[], []])
})

test('overlapWarnings suppresses a pair the plan declares overlap-ok', () => {
  const docs = [
    seamDoc('docs/subsystems/a.md', 'subsystem', ['server/x.ts', 'client/y.ts']),
    seamDoc('docs/subsystems/b.md', 'subsystem', ['server/x.ts', 'client/y.ts']),
  ]
  const plan = parsePlan(PLAN_OVERLAP)
  assert.deepEqual(overlapWarnings(docs, plan), [])
  // Order in the plan must not matter — the relation is symmetric.
  const flipped = { ...plan, overlapOk: [{ pair: ['docs/subsystems/b.md', 'docs/subsystems/a.md'], reason: 'r' }] }
  assert.deepEqual(overlapWarnings(docs, flipped), [])
})

test('overlapWarnings still flags a pair the plan does not declare', () => {
  const docs = [
    seamDoc('docs/subsystems/a.md', 'subsystem', ['server/x.ts', 'client/y.ts']),
    seamDoc('docs/subsystems/c.md', 'subsystem', ['server/x.ts', 'client/y.ts']),
  ]
  assert.equal(overlapWarnings(docs, parsePlan(PLAN_OVERLAP)).length, 1)
})

test('overlapWarnings without a plan is unchanged (legacy mode)', () => {
  const docs = [
    seamDoc('docs/subsystems/a.md', 'subsystem', ['server/x.ts']),
    seamDoc('docs/subsystems/b.md', 'subsystem', ['server/x.ts']),
  ]
  assert.equal(overlapWarnings(docs).length, 1)
  assert.equal(overlapWarnings(docs, null).length, 1)
})

test('overlapWarnings exempts front-door kinds and kindless docs', () => {
  const warnings = overlapWarnings([
    seamDoc('docs/overview.md', 'overview', ['src/']),
    seamDoc('README.md', 'readme', ['src/']),
    { path: 'docs/legacy.md', meta: { sources: ['src/'], verified: null } },
    seamDoc('docs/subsystems/a.md', 'subsystem', ['src/']),
  ])
  assert.deepEqual(warnings, [])
})

// --- kind violations ------------------------------------------------------------

test('kindViolations flags a subsystem outside its directory', () => {
  const v = kindViolations([seamDoc('docs/felt-board.md', 'subsystem', ['src/'])], null)
  assert.equal(v.length, 1)
  assert.match(v[0], /kind-mismatch: docs\/felt-board\.md/)
})

test('kindViolations rejects a nested child of the kind directory', () => {
  const v = kindViolations([seamDoc('docs/subsystems/x/y.md', 'subsystem', ['src/'])], null)
  assert.match(v[0], /direct child/)
})

test('kindViolations flags a lone overview or readme outside its fixed location', () => {
  const cases = [
    ['overview', 'docs/intro.md', 'docs/overview.md'],
    ['readme', 'docs/README.md', 'README.md'],
  ]
  for (const [kind, wrong, home] of cases) {
    assert.deepEqual(kindViolations([seamDoc(home, kind, ['src/'])], null), [], kind)
    assert.deepEqual(kindViolations([seamDoc(wrong, kind, ['src/'])], null), [
      `kind-mismatch: ${wrong} declares ${kind} but the ${kind} lives at ${home}`,
    ])
  }
})

test('kindViolations flags two overviews', () => {
  const v = kindViolations(
    [seamDoc('docs/overview.md', 'overview', ['src/']), seamDoc('docs/other.md', 'overview', ['src/'])],
    null,
  )
  assert.ok(v.some((x) => x.startsWith('duplicate-overview')))
})

test('kindViolations flags two indexes, each at a path an index may have', () => {
  const v = kindViolations([seamDoc('CLAUDE.md', 'index', ['src/']), seamDoc('AGENTS.md', 'index', ['src/'])], null)
  assert.deepEqual(v, ['duplicate-index: CLAUDE.md, AGENTS.md — at most one doc may declare index'])
})

test('kindViolations flags two readmes', () => {
  const v = kindViolations([seamDoc('README.md', 'readme', ['src/']), seamDoc('docs/README.md', 'readme', ['src/'])], null)
  assert.ok(v.includes('duplicate-readme: README.md, docs/README.md — at most one doc may declare readme'), v.join('\n'))
})

test('kindViolations accepts an index at .claude/CLAUDE.md and rejects it elsewhere', () => {
  assert.deepEqual(kindViolations([seamDoc('.claude/CLAUDE.md', 'index', ['package.json'])], null), [])
  const v = kindViolations([seamDoc('docs/index.md', 'index', ['package.json'])], null)
  assert.match(v[0], /declares index/)
})

test('kindViolations flags a kindless doc only when a plan exists', () => {
  const doc = { path: 'docs/legacy.md', meta: { sources: ['src/'], verified: null } }
  assert.deepEqual(kindViolations([doc], null), [])
  const v = kindViolations([doc], { docs: [], outOfScope: [] })
  assert.match(v[0], /kindless/)
})

// --- plan drift -------------------------------------------------------------------

function planOf(docs, outOfScope = []) {
  return { version: 1, layout: 'standard-1', docs, outOfScope }
}

test('planDrift reports each disagreement between tree and contract', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'overview'))
  r.write('docs/rogue.md', kindDoc(['src/a.ts'], 'subsystem'))
  r.write('docs/plans/old.md', '# a record\n')
  r.write('NOTES.md', '# stray\n')
  r.commit('init')

  const plan = planOf(
    [
      { path: 'docs/overview.md', kind: 'overview' },
      { path: 'docs/subsystems/missing.md', kind: 'subsystem' },
      { path: 'README.md', kind: 'readme' },
    ],
    [{ path: 'docs/plans/', reason: 'records of a moment' }],
  )
  r.write('README.md', '# no block\n')
  r.commit('add readme without a block')

  const drift = planDrift(r.dir, plan, trackedDocs(r.dir))
  assert.ok(drift.some((d) => d.startsWith('tracked-not-in-plan: docs/rogue.md')))
  assert.ok(drift.some((d) => d.startsWith('planned-missing: docs/subsystems/missing.md')))
  assert.ok(drift.some((d) => d.startsWith('planned-untracked: README.md')))
  assert.ok(drift.some((d) => d.startsWith('unaccounted: NOTES.md')))
  assert.ok(!drift.some((d) => d.includes('docs/plans/old.md')))
  assert.ok(!drift.some((d) => d.startsWith('layout-drift')))
})

test('planDrift never reports a DESIGN.md as unaccounted, in any directory or case', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'overview'))
  r.write('.claude/DESIGN.md', '# visual language\n')
  r.write('client/design.md', '# notes\n')
  r.write('DESIGN-NOTES.md', '# stray\n')
  r.commit('init')

  const drift = planDrift(r.dir, planOf([{ path: 'docs/overview.md', kind: 'overview' }]), trackedDocs(r.dir))
  assert.ok(!drift.some((d) => d.includes('.claude/DESIGN.md')))
  assert.ok(!drift.some((d) => d.includes('client/design.md')))
  assert.ok(drift.some((d) => d.startsWith('unaccounted: DESIGN-NOTES.md')))
})

test('planDrift never reports a file under a .claude directory as unaccounted, at any depth', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'overview'))
  r.write('.claude/rules/board.md', '# rule\n')
  r.write('packages/web/.claude/agents/reviewer.md', '# agent\n')
  r.write('docs/claude.md', '# stray\n')
  r.write('.claude.md', '# stray\n')
  r.commit('init')

  const drift = planDrift(r.dir, planOf([{ path: 'docs/overview.md', kind: 'overview' }]), trackedDocs(r.dir))
  assert.ok(!drift.some((d) => d.includes('.claude/rules/board.md')))
  assert.ok(!drift.some((d) => d.includes('.claude/agents/reviewer.md')))
  assert.ok(drift.some((d) => d.startsWith('unaccounted: docs/claude.md')))
  assert.ok(drift.some((d) => d.startsWith('unaccounted: .claude.md')))
})

test('planDrift still holds a planned doc under .claude to the plan', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('.claude/CLAUDE.md', '# index without a block\n')
  r.commit('init')

  const drift = planDrift(r.dir, planOf([{ path: '.claude/CLAUDE.md', kind: 'index' }]), trackedDocs(r.dir))
  assert.ok(drift.some((d) => d.startsWith('planned-untracked: .claude/CLAUDE.md')))
})

test('planDrift reports kind disagreement, out-of-scope tracking and layout drift', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'subsystem'))
  r.write('docs/plans/tracked.md', kindDoc(['src/a.ts'], 'workflow'))
  r.commit('init')

  const plan = planOf(
    [{ path: 'docs/overview.md', kind: 'overview' }],
    [{ path: 'docs/plans/', reason: 'records of a moment' }],
  )
  plan.layout = 'standard-0'

  const drift = planDrift(r.dir, plan, trackedDocs(r.dir))
  assert.ok(drift.some((d) => d.startsWith('kind-disagree: docs/overview.md')))
  assert.ok(drift.some((d) => d.startsWith('out-of-scope-tracked: docs/plans/tracked.md')))
  assert.ok(drift.some((d) => d.startsWith('layout-drift')))
})

// --- CLI with and without a plan -----------------------------------------------

function greenPlanRepo() {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('code')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'overview', base))
  r.write(
    PLAN_PATH,
    `docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: docs/overview.md\n    kind: overview\n`,
  )
  r.commit('docs')
  return r
}

test('an all-green plan repo exits 0 and names the plan', () => {
  const out = run('--repo', greenPlanRepo().dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /plan: docs\/\.docs-sync\.yml \(standard-1\)/)
})

test('a layout violation exits 1 when a plan exists', () => {
  const r = greenPlanRepo()
  r.write('docs/rogue.md', docWith(['src/a.ts']))
  r.commit('rogue doc')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /tracked-not-in-plan: docs\/rogue\.md/)
})

// A misplaced kind, because it is a violation with or without a plan; `tracked-not-in-plan` needs one.
test('a layout violation without a plan is printed but keeps the legacy contract (exit 0)', () => {
  const r = greenPlanRepo()
  r.write('docs/rogue.md', kindDoc(['src/a.ts'], 'subsystem'))
  r.commit('rogue doc')
  assert.equal(run('--repo', r.dir).status, 1)
  fs.rmSync(path.join(r.dir, PLAN_PATH))
  r.commit('no plan')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /plan: none \(legacy mode/)
  assert.match(out.stdout, /\nlayout: 1 violation\(s\)\n {2}kind-mismatch: docs\/rogue\.md /)
})

test('a malformed plan exits 2 and never downgrades silently', () => {
  const r = greenPlanRepo()
  r.write(PLAN_PATH, 'docs-sync-plan: 9\n')
  r.commit('break the plan')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 2)
  assert.match(out.stderr, /plan error:/)
})

test('a planned doc deleted from the working tree is reported planned-missing, not a crash', () => {
  const r = greenPlanRepo()
  fs.rmSync(path.join(r.dir, 'docs/overview.md'))

  const out = run('--repo', r.dir)
  assert.equal(out.stderr, '')
  assert.equal(out.status, 1)
  assert.match(out.stdout, /planned-missing: docs\/overview\.md/)
  const snap = provenance.snapshot(r.dir)
  assert.ok(snap.violations.includes('planned-missing: docs/overview.md is planned but missing on disk'), snap.violations.join('\n'))
  assert.deepEqual(snap.docs, [])
})

test('an unplanned tracked doc deleted from the working tree is not reported unaccounted', () => {
  const r = greenPlanRepo()
  r.write('docs/stray.md', '# Stray\n')
  r.commit('stray')
  fs.rmSync(path.join(r.dir, 'docs/stray.md'))

  assert.deepEqual(provenance.snapshot(r.dir).violations, [])
})

test('a planned doc with a non-ASCII name is judged under its real path', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('code')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'overview', base))
  r.write('docs/subsystems/café.md', '# Café\n')
  r.write(
    PLAN_PATH,
    `docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: docs/overview.md\n    kind: overview\n  - path: docs/subsystems/café.md\n    kind: subsystem\n`,
  )
  r.commit('docs')

  const snap = provenance.snapshot(r.dir)
  assert.deepEqual(snap.violations.filter((v) => !v.startsWith('planned-untracked: docs/subsystems/café.md')), [])
  assert.deepEqual(snap.docs.map((d) => [d.path, d.state]), [['docs/overview.md', 'current'], ['docs/subsystems/café.md', 'untracked']])
})

// --- the migration claim, encoded permanently -----------------------------------

test('a git mv of the doc keeps its stamp current', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('code')
  r.write('docs/a.md', docWith(['src/a.ts'], base))
  r.commit('doc')
  fs.mkdirSync(path.join(r.dir, 'docs/subsystems'), { recursive: true })
  r.g('mv', 'docs/a.md', 'docs/subsystems/a.md')
  r.commit('move the doc')

  const docs = trackedDocs(r.dir)
  assert.deepEqual(docs.map((d) => d.path), ['docs/subsystems/a.md'])
  assert.deepEqual(statusOf(r.dir, docs[0]), { state: 'current' })
})

// --- the as-is layout -------------------------------------------------------------

const AS_IS_PLAN = `docs-sync-plan: 1
layout: as-is
docs:
  - path: guides/api.md
  - path: docs/notes/flow.md
    kind: workflow
`

function asIsPlanOf(docs, outOfScope = []) {
  return { ...planOf(docs, outOfScope), layout: 'as-is' }
}

const withLayout = (text, id) => text.replace(/^layout: .*$/m, `layout: ${id}`)

test('as-is: parsePlan accepts a kindless doc and omits the kind key', () => {
  const plan = parsePlan(AS_IS_PLAN)
  assert.equal(plan.layout, 'as-is')
  assert.equal(Object.hasOwn(plan.docs[0], 'kind'), false)
  assert.equal(plan.docs[1].kind, 'workflow')
})

test('as-is: the same kindless doc under standard-1 still throws', () => {
  assert.throws(() => parsePlan(withLayout(AS_IS_PLAN, 'standard-1')), /guides\/api\.md has no kind/)
})

test('as-is: a given kind must still be a real one', () => {
  const text = `docs-sync-plan: 1\nlayout: as-is\ndocs:\n  - path: guides/api.md\n    kind: gizmo\n`
  assert.throws(() => parsePlan(text), /has unknown kind gizmo/)
})

test('as-is: a kindless doc under an unknown layout id still throws', () => {
  assert.throws(() => parsePlan(withLayout(AS_IS_PLAN, 'foo')), /has no kind/)
})

function asIsKindRepo() {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('guides/api.md', docWith(['src/a.ts']))
  r.write('docs/notes/arch.md', kindDoc(['src/a.ts'], 'subsystem'))
  r.write('a.md', kindDoc(['src/a.ts'], 'overview'))
  r.write('b.md', kindDoc(['src/a.ts'], 'overview'))
  r.commit('init')
  return r
}
const AS_IS_KIND_DOCS = [
  { path: 'guides/api.md' },
  { path: 'docs/notes/arch.md', kind: 'subsystem' },
  { path: 'a.md', kind: 'overview' },
  { path: 'b.md', kind: 'overview' },
]

test('as-is: kindViolations does not judge placement, kinds or duplicates', () => {
  const r = asIsKindRepo()
  assert.deepEqual(kindViolations(trackedDocs(r.dir), asIsPlanOf(AS_IS_KIND_DOCS)), [])
})

test('as-is: the same docs under standard-1 are judged (the fixture discriminates)', () => {
  const r = asIsKindRepo()
  const v = kindViolations(trackedDocs(r.dir), planOf(AS_IS_KIND_DOCS))
  assert.ok(v.some((x) => x.startsWith('kindless: guides/api.md')))
  assert.ok(v.some((x) => x.startsWith('kind-mismatch: docs/notes/arch.md')))
  assert.ok(v.some((x) => x.startsWith('duplicate-overview')))
})

test('as-is: planDrift reports no kind-disagree and no unaccounted', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('guides/api.md', kindDoc(['src/a.ts'], 'subsystem'))
  r.write('NOTES.md', '# stray\n')
  r.commit('init')

  const drift = planDrift(r.dir, asIsPlanOf([{ path: 'guides/api.md', kind: 'workflow' }]), trackedDocs(r.dir))
  assert.ok(!drift.some((d) => d.startsWith('kind-disagree')))
  assert.ok(!drift.some((d) => d.startsWith('unaccounted')))
})

test('as-is: planDrift still holds the plan and the tree to each other', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('bare.md', '# no stamp block\n')
  r.write('rogue.md', docWith(['src/a.ts']))
  r.write('records/old.md', docWith(['src/a.ts']))
  r.commit('init')

  const plan = asIsPlanOf([{ path: 'gone.md' }, { path: 'bare.md' }], [{ path: 'records/', reason: 'records of a moment' }])
  const drift = planDrift(r.dir, plan, trackedDocs(r.dir))
  assert.ok(drift.some((d) => d.startsWith('planned-missing: gone.md')))
  assert.ok(drift.some((d) => d.startsWith('planned-untracked: bare.md')))
  assert.ok(drift.some((d) => d.startsWith('tracked-not-in-plan: rogue.md')))
  assert.ok(drift.some((d) => d.startsWith('out-of-scope-tracked: records/old.md')))
  assert.ok(!drift.some((d) => d.startsWith('layout-drift')))
})

test('as-is: per-doc states, dead links and the report read the same under both layouts', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('src/b.ts', 'export const b = 1\n')
  const base = r.commit('code')
  r.write('docs/overview.md', kindDoc(['src/a.ts'], 'overview', base))
  r.write('docs/subsystems/a.md', `# A\n\nSee [the guide](../missing.md).\n\n` + renderStamp({ sources: ['src/b.ts'], kind: 'subsystem', verified: base }))
  const planText = `docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: docs/overview.md\n    kind: overview\n  - path: docs/subsystems/a.md\n    kind: subsystem\n`
  r.write(PLAN_PATH, planText)
  r.commit('docs')
  r.write('src/a.ts', 'export const a = 2\n')
  r.commit('change a')

  const snapshot = () => {
    const docs = trackedDocs(r.dir)
    return docs.map((d) => ({ path: d.path, status: statusOf(r.dir, d), links: checkLinks(r.dir, d.path, d.text) }))
  }
  const std = run('--repo', r.dir)
  const stdDocs = snapshot()

  r.write(PLAN_PATH, withLayout(planText, 'as-is'))
  r.commit('as-is')
  const asIs = run('--repo', r.dir)
  const asIsDocs = snapshot()

  assert.equal(std.status, 1)
  assert.equal(asIs.status, 1)
  assert.equal(stdDocs[0].status.state, 'stale')
  assert.equal(stdDocs[1].links.length, 1)
  assert.equal(asIs.stdout.replace('(as-is)', '(standard-1)'), std.stdout)
  assert.deepEqual(asIsDocs, stdDocs)
})

function greenAsIsRepo() {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('code')
  r.write('guides/api.md', docWith(['src/a.ts'], base))
  r.write('NOTES.md', '# stray\n')
  r.write(PLAN_PATH, `docs-sync-plan: 1\nlayout: as-is\ndocs:\n  - path: guides/api.md\n`)
  r.commit('docs')
  return r
}

test('as-is: a green repo with a stray markdown file exits 0', () => {
  const out = run('--repo', greenAsIsRepo().dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /plan: docs\/\.docs-sync\.yml \(as-is\)/)
  assert.doesNotMatch(out.stdout, /^layout:/m)
})

test('as-is: a stamp declaring a bogus kind exits 1 with unknown-kind', () => {
  const r = greenAsIsRepo()
  const head = r.g('rev-parse', 'HEAD').stdout.trim()
  r.write('guides/odd.md', kindDoc(['src/a.ts'], 'gizmo', head))
  r.write(PLAN_PATH, `docs-sync-plan: 1\nlayout: as-is\ndocs:\n  - path: guides/api.md\n  - path: guides/odd.md\n`)
  r.commit('odd doc')

  const out = run('--repo', r.dir)
  assert.equal(out.status, 1)
  assert.match(out.stdout, /unknown-kind: guides\/odd\.md declares gizmo/)
})

for (const id of ['as_is', 'foo']) {
  test(`as-is: an unknown layout id ${id} reports layout-drift and exits 1`, () => {
    const r = greenPlanRepo()
    const plan = planOf([{ path: 'docs/overview.md', kind: 'overview' }])
    plan.layout = id
    const drift = planDrift(r.dir, plan, trackedDocs(r.dir)).filter((d) => d.startsWith('layout-drift'))
    assert.deepEqual(drift, [
      `layout-drift: plan declares layout ${id}, this tool implements standard-1, as-is — run migration or update the skill`,
    ])

    r.write(PLAN_PATH, withLayout(fs.readFileSync(path.join(r.dir, PLAN_PATH), 'utf8'), id))
    r.commit(`layout ${id}`)
    assert.equal(run('--repo', r.dir).status, 1)
  })
}

test('as-is: a near-miss id is not as-is — a kindless doc throws', () => {
  assert.throws(() => parsePlan(withLayout(AS_IS_PLAN, 'as_is')), /guides\/api\.md has no kind/)
})

// --- snapshot(): the report as data ------------------------------------------

// Fixture N9 (plan 2026-12-01-audit-docs-measure): seven planned docs, one in every state the checker knows, plus one out-of-scope file and one
// stray. Commit 1 is the baseline B0, commit 2 adds the docs and the plan, commit 3 moves two sources so the doc watching them reads stale.
const LOST_SHA = '1234567890abcdef1234567890abcdef12345678'
const N9_PLAN = `docs-sync-plan: 1
layout: standard-1
docs:
  - path: README.md
    kind: readme
  - path: CLAUDE.md
    kind: index
  - path: docs/overview.md
    kind: overview
  - path: docs/subsystems/stale.md
    kind: subsystem
  - path: docs/subsystems/unstamped.md
    kind: subsystem
  - path: docs/subsystems/lost.md
    kind: subsystem
  - path: docs/workflows/nosrc.md
    kind: workflow
out-of-scope:
  - path: records/
    reason: dated records, never rewritten
`
const N9_PLANNED = [
  ['README.md', 'readme'],
  ['CLAUDE.md', 'index'],
  ['docs/overview.md', 'overview'],
  ['docs/subsystems/stale.md', 'subsystem'],
  ['docs/subsystems/unstamped.md', 'subsystem'],
  ['docs/subsystems/lost.md', 'subsystem'],
  ['docs/workflows/nosrc.md', 'workflow'],
]
const N9_SORTED = N9_PLANNED.map(([p]) => p).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

function n9Repo() {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('src/b.ts', 'export const b = 1\n')
  r.write('src/c.ts', 'export const c = 1\n')
  const b0 = r.commit('code')
  r.write('docs/overview.md', `# Overview\n\n` + renderStamp({ sources: ['src/a.ts'], kind: 'overview', verified: b0 }))
  r.write('docs/subsystems/stale.md', `# Stale\n\n` + renderStamp({ sources: ['src/b.ts', 'src/c.ts'], kind: 'subsystem', verified: b0 }))
  r.write('docs/subsystems/unstamped.md', `# Unstamped\n\n` + renderStamp({ sources: ['src/b.ts'], kind: 'subsystem' }))
  r.write('docs/subsystems/lost.md', `# Lost\n\n` + renderStamp({ sources: ['src/a.ts'], kind: 'subsystem', verified: LOST_SHA }))
  r.write('docs/workflows/nosrc.md', `# No sources\n\n` + renderStamp({ sources: [], kind: 'workflow', verified: b0 }))
  r.write(
    'README.md',
    `# Readme\n\nSee [the gone doc](docs/gone.md).\n\n## Usage\n\nJump to [nowhere](#no-such-heading).\n\n` +
      renderStamp({ sources: ['src/a.ts'], kind: 'readme', verified: b0 }),
  )
  r.write('CLAUDE.md', '# Claude\n\nNo stamp here.\n')
  r.write('records/old.md', '# Old record\n')
  r.write('notes/stray.md', '# Stray\n')
  r.write(PLAN_PATH, N9_PLAN)
  r.commit('docs')
  r.write('src/b.ts', 'export const b = 2\n')
  r.write('src/c.ts', 'export const c = 2\n')
  r.commit('move b and c')
  return { ...r, b0 }
}

test('snapshot fixture N9: the CLI report is the one captured before snapshot existed', () => {
  const r = n9Repo()
  const out = run('--repo', r.dir)
  const sha7 = r.b0.slice(0, 7)
  const pad = ' '.repeat('docs/subsystems/unstamped.md'.length)
  assert.equal(out.status, 1)
  assert.equal(
    out.stdout,
    [
      'docs-sync — 6 doc(s) tracked, plan: docs/.docs-sync.yml (standard-1)',
      '',
      'README.md                     current',
      'docs/overview.md              current',
      'docs/subsystems/lost.md       baseline-missing',
      `${pad}  baseline ${LOST_SHA} is not an ancestor of HEAD`,
      'docs/subsystems/stale.md      stale',
      `${pad}  baseline ${sha7}`,
      `${pad}  changed: src/b.ts`,
      `${pad}  changed: src/c.ts`,
      'docs/subsystems/unstamped.md  unstamped',
      `${pad}  sources: src/b.ts`,
      'docs/workflows/nosrc.md       no-sources',
      '',
      'layout: 2 violation(s)',
      '  planned-untracked: CLAUDE.md is planned but not tracked (no docs-sync stamp closing the file, or not committed to git)',
      '  unaccounted: notes/stray.md is neither planned nor covered by an out-of-scope entry',
      '',
      'overlap: 1 warning(s)',
      '  docs/subsystems/stale.md ~ docs/subsystems/unstamped.md share 1/2 and 1/1 sources',
      '',
      'links: 2 dead',
      '  README.md:3 -> docs/gone.md (no such file)',
      '  README.md:7 -> #no-such-heading (no such heading in this doc)',
      '',
    ].join('\n'),
  )
})

test('the CLI report asks git about each doc once', () => {
  const r = n9Repo()
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-git-'))
  const log = path.join(bin, 'calls.log')
  const git = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${git}' "$@"\n`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const out = spawnSync(process.execPath, [SCRIPT, '--repo', r.dir], { encoding: 'utf8', env })
  assert.equal(out.stdout, run('--repo', r.dir).stdout)
  const calls = fs.readFileSync(log, 'utf8').split('\n')
  const count = (sub) => calls.filter((c) => c.startsWith(`-C ${r.dir} ${sub} `)).length
  // Four of the six tracked docs carry both a baseline and sources; the one whose baseline is lost is never diffed.
  assert.deepEqual({ mergeBase: count('merge-base'), diff: count('diff') }, { mergeBase: 4, diff: 3 })
})

test('snapshot routes every git call through an injected runner', () => {
  const r = n9Repo()
  const want = provenance.snapshot(r.dir)
  const calls = []
  const realPath = process.env.PATH
  const noGit = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-nogit-'))
  const withPath = (value, fn) => {
    const old = process.env.PATH
    process.env.PATH = value
    try {
      return fn()
    } finally {
      process.env.PATH = old
    }
  }
  const spy = (repo, args) => {
    calls.push(args)
    return withPath(realPath, () => provenance.git(repo, args))
  }
  // Only the injected runner can find git: a call that goes round it throws GitError, where the same answer from the default runner would hide it.
  withPath(noGit, () => {
    assert.throws(() => provenance.snapshot(r.dir), provenance.GitError)
    assert.deepEqual(provenance.snapshot(r.dir, { git: spy }), want)
  })
  assert.ok(calls.some((a) => a[0] === 'merge-base' && a[1] === '--is-ancestor'), 'merge-base did not go through the runner')
  assert.ok(calls.some((a) => a[0] === 'diff' && a[1] === '--name-only'), 'diff did not go through the runner')
  assert.ok(calls.some((a) => a[0] === 'ls-files'), 'ls-files did not go through the runner')
})

test('git past its limit throws a GitError that names ETIMEDOUT, never the null of an ordinary git answer', { timeout: 30_000 }, () => {
  const r = n9Repo()
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-fsmonitor-'))
  const pidFile = path.join(bin, 'pid')
  const monitor = path.join(bin, 'fsmonitor')
  fs.writeFileSync(monitor, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 20\n`, { mode: 0o755 })
  assert.equal(spawnSync('git', ['-C', r.dir, 'config', 'core.fsmonitor', monitor]).status, 0)
  const started = Date.now()
  try {
    assert.throws(() => provenance.git(r.dir, ['status'], { timeoutMs: 1000 }), (e) => e instanceof provenance.GitError && e.message === 'git status: ETIMEDOUT')
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`)
  } finally {
    // The limit ends git, not what git started.
    try {
      process.kill(Number(fs.readFileSync(pidFile, 'utf8')))
    } catch {
      // it never started, or has ended
    }
  }
})

test('snapshot returns the plan as data', () => {
  const r = n9Repo()
  assert.deepEqual(provenance.snapshot(r.dir).plan, {
    layout: 'standard-1',
    docs: N9_PLANNED.map(([p, kind]) => ({ path: p, kind })),
    outOfScope: ['records/'],
  })
})

test('snapshot lists every planned doc with its state, stamp fields and dead links', () => {
  const r = n9Repo()
  const { docs } = provenance.snapshot(r.dir)
  assert.deepEqual(docs.map((d) => d.path), N9_SORTED)
  const by = Object.fromEntries(docs.map((d) => [d.path, d]))
  assert.deepEqual(
    Object.fromEntries(docs.map((d) => [d.path, d.state])),
    {
      'CLAUDE.md': 'untracked',
      'README.md': 'current',
      'docs/overview.md': 'current',
      'docs/subsystems/lost.md': 'baseline-missing',
      'docs/subsystems/stale.md': 'stale',
      'docs/subsystems/unstamped.md': 'unstamped',
      'docs/workflows/nosrc.md': 'no-sources',
    },
  )
  assert.deepEqual(by['docs/subsystems/stale.md'].changed, ['src/b.ts', 'src/c.ts'])
  assert.equal(by['docs/subsystems/stale.md'].verified, r.b0)
  assert.equal(Object.hasOwn(by['docs/subsystems/unstamped.md'], 'verified'), false)
  assert.deepEqual(by['docs/subsystems/unstamped.md'].sources, ['src/b.ts'])
  assert.equal(by['docs/subsystems/lost.md'].verified, LOST_SHA)
  assert.deepEqual(by['docs/workflows/nosrc.md'].sources, [])
  assert.deepEqual(by['README.md'].deadLinks, [
    { line: 3, target: 'docs/gone.md', reason: 'no such file' },
    { line: 7, target: '#no-such-heading', reason: 'no such heading in this doc' },
  ])
  assert.deepEqual(by['CLAUDE.md'], { path: 'CLAUDE.md', kind: 'index', state: 'untracked', sources: [], deadLinks: [], lines: 3 })
  assert.deepEqual(docs.filter((d) => Object.hasOwn(d, 'changed')).map((d) => d.path), ['docs/subsystems/stale.md'])
  assert.equal(by['docs/subsystems/stale.md'].kind, 'subsystem')
})

test('snapshot returns the layout lines and overlap warnings the report prints', () => {
  const r = n9Repo()
  const plan = parsePlan(fs.readFileSync(path.join(r.dir, PLAN_PATH), 'utf8'))
  const d = trackedDocs(r.dir)
  const snap = provenance.snapshot(r.dir)
  assert.deepEqual(snap.violations, [...kindViolations(d, plan), ...planDrift(r.dir, plan, d)])
  assert.equal(snap.violations.length, 2)
  assert.ok(snap.violations.some((l) => l.startsWith('planned-untracked: CLAUDE.md')))
  assert.ok(snap.violations.some((l) => l.startsWith('unaccounted: notes/stray.md')))
  assert.deepEqual(snap.overlaps, overlapWarnings(d, plan))
  assert.equal(snap.overlaps.length, 1)
})

test('snapshot has no entry for a planned doc git does not track, and keeps its planned-untracked line', () => {
  const r = n9Repo()
  r.write('docs/subsystems/wip.md', `# WIP\n\n` + renderStamp({ sources: ['src/a.ts'], kind: 'subsystem', verified: r.b0 }))
  r.write(PLAN_PATH, N9_PLAN.replace('out-of-scope:', '  - path: docs/subsystems/wip.md\n    kind: subsystem\nout-of-scope:'))
  r.g('add', PLAN_PATH)
  r.g('commit', '-q', '-m', 'plan wip')
  const snap = provenance.snapshot(r.dir)
  assert.equal(snap.docs.some((d) => d.path === 'docs/subsystems/wip.md'), false)
  assert.ok(snap.violations.some((l) => l.startsWith('planned-untracked: docs/subsystems/wip.md')))
})

test('snapshot without a plan file: plan is null and the stamped docs are still listed', () => {
  const r = n9Repo()
  const before = Object.fromEntries(provenance.snapshot(r.dir).docs.map((d) => [d.path, d.state]))
  r.g('rm', '-q', PLAN_PATH)
  r.g('commit', '-q', '-m', 'drop plan')
  const snap = provenance.snapshot(r.dir)
  assert.equal(snap.plan, null)
  assert.deepEqual(snap.docs.map((d) => d.path), N9_SORTED.filter((p) => p !== 'CLAUDE.md'))
  for (const d of snap.docs) assert.equal(d.state, before[d.path])
})

test('snapshot throws on a malformed plan, as readPlan does', () => {
  const r = n9Repo()
  r.write(PLAN_PATH, N9_PLAN.replace('docs-sync-plan: 1', 'docs-sync-plan: 9'))
  r.commit('bad plan')
  assert.throws(() => provenance.snapshot(r.dir), /docs-sync-plan must be 1/)
})

test('snapshot reads only: the index and the working tree are unchanged', () => {
  const r = n9Repo()
  const state = () => [r.g('status', '--porcelain').stdout, r.g('write-tree').stdout]
  const before = state()
  provenance.snapshot(r.dir)
  assert.deepEqual(state(), before)
})

test('snapshot outside a git work tree is empty, whatever is on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-nogit-'))
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs/overview.md'), `# O\n\n` + renderStamp({ sources: ['src/a.ts'], kind: 'overview', verified: 'abc1234' }))
  fs.writeFileSync(path.join(dir, PLAN_PATH), N9_PLAN)
  assert.deepEqual(provenance.snapshot(dir), { plan: null, docs: [], overlaps: [], violations: [] })
})

// Both once threw out of main(): a stack trace on exit 1, the code that means "dead links found".
test('--stamp on a missing doc exits 2 with one clear line, not a stack trace', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')
  const out = run('--repo', r.dir, '--stamp', 'docs/missing.md')
  assert.equal(out.status, 2, out.stderr)
  assert.equal(out.stderr, 'cannot read docs/missing.md: no such file\n')
  assert.equal(out.stdout, '')
})

test('--stamp on an unstamped doc exits 2 with one clear line and leaves it byte-identical', () => {
  const r = repoFixture()
  const body = '# Plain\n\nNo stamp here.\n'
  r.write('docs/plain.md', body)
  r.commit('init')
  const out = run('--repo', r.dir, '--stamp', 'docs/plain.md')
  assert.equal(out.status, 2, out.stderr)
  assert.equal(out.stderr, 'docs/plain.md: doc is not tracked by docs-sync\n')
  assert.equal(out.stdout, '')
  assert.equal(fs.readFileSync(path.join(r.dir, 'docs/plain.md'), 'utf8'), body)
})

test('--migrate on a missing doc exits 2 with one clear line, not a stack trace', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')
  const out = run('--repo', r.dir, '--migrate', 'docs/missing.md')
  assert.equal(out.status, 2, out.stderr)
  assert.equal(out.stderr, 'docs/missing.md: cannot read: no such file\n')
  assert.equal(out.stdout, '')
})

test('--migrate on an unstamped doc exits 2 with one clear line and leaves it byte-identical', () => {
  const r = repoFixture()
  const body = '# Plain\n\nNo stamp here.\n'
  r.write('docs/plain.md', body)
  r.commit('init')
  const out = run('--repo', r.dir, '--migrate', 'docs/plain.md')
  assert.equal(out.status, 2, out.stderr)
  assert.equal(out.stderr, 'docs/plain.md: doc is not tracked by docs-sync\n')
  assert.equal(out.stdout, '')
  assert.equal(fs.readFileSync(path.join(r.dir, 'docs/plain.md'), 'utf8'), body)
})

test('report mode outside a git repository exits 2 instead of reporting nothing tracked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-nogit-'))
  fs.writeFileSync(path.join(dir, 'README.md'), docWith(['src/a.ts']))
  const r = spawnSync('node', [SCRIPT, '--repo', dir], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
  })
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /not a git repository/)
  assert.equal(r.stdout, '')
})

test('checkLinks keeps a ../ link that resolves inside the repo live, and still checks its anchor', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-in-'))
  const repo = path.join(parent, 'repo')
  fs.mkdirSync(path.join(repo, 'docs', 'subsystems'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'docs', 'overview.md'), '# Overview\n\n## Doc map\n')
  // The same name beside the repo must not be what makes it live.
  fs.writeFileSync(path.join(parent, 'overview.md'), '# Outside\n')
  assert.deepEqual(checkLinks(repo, 'docs/subsystems/a.md', 'See [o](../overview.md) and [m](../overview.md#doc-map).\n'), [])
  assert.deepEqual(checkLinks(repo, 'docs/subsystems/a.md', 'See [m](../overview.md#nope).\n'), [
    { line: 1, target: '../overview.md#nope', reason: 'no such heading in the target doc' },
  ])
})

test('checkLinks calls a link that resolves above the repo root dead, even when the file exists on this disk', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-out-'))
  const repo = path.join(parent, 'repo')
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(parent, 'sibling'))
  fs.writeFileSync(path.join(parent, 'sibling', 'README.md'), '# Sibling\n')
  assert.deepEqual(checkLinks(repo, 'README.md', 'See [s](../sibling/README.md).\n'), [
    { line: 1, target: '../sibling/README.md', reason: 'outside the repo' },
  ])
  assert.deepEqual(checkLinks(repo, 'docs/guide.md', 'See [s](../../sibling/README.md).\n'), [
    { line: 1, target: '../../sibling/README.md', reason: 'outside the repo' },
  ])
})

// ---------------------------------------------------------------------------
// Prose-line budgets
const PLAN_HEAD = 'docs-sync-plan: 1\nlayout: standard-1\ndocs:\n  - path: docs/a.md\n    kind: subsystem\n'

test('BUDGETS holds the per-kind caps and is frozen', () => {
  assert.deepEqual({ ...BUDGETS }, { overview: 150, workflow: 200, subsystem: 300, readme: 300 })
  assert.ok(Object.isFrozen(BUDGETS))
})

test('proseLines stops before the line opening the closing stamp', () => {
  const body = Array.from({ length: 424 }, (_, i) => `line ${i + 1}`)
  const stamp = ['<!-- docs-sync:', '  sources:', '    - a.ts', '  verified: abc1234', '-->']
  const text = [...body, ...stamp, ''].join('\n')
  assert.equal(text.split('\n').length - 1, 429)
  assert.equal(proseLines(text), 424)
})

test('proseLines counts every line of an unstamped doc and ignores the trailing newline', () => {
  assert.equal(proseLines('a\nb\n'), 2)
  assert.equal(proseLines('a\nb'), 2)
})

test('proseLines counts the lines after a legacy frontmatter stamp', () => {
  assert.equal(proseLines('---\ndocs-sync:\n  sources:\n    - x\n---\n# T\nbody\n'), 2)
})

test('proseLines is not cut short by a stamp quoted in the body', () => {
  const text = '# T\n```\n<!-- docs-sync:\n  sources:\n    - x\n-->\n```\nmore\n'
  assert.equal(proseLines(text), 8)
})

test('budgetOf gives the kind cap and null for index', () => {
  assert.deepEqual(budgetOf({ kind: 'subsystem' }), { max: 300, kind: 'subsystem' })
  assert.equal(budgetOf({ kind: 'index' }), null)
})

test('budgetOf falls back to the stamp kind under as-is only', () => {
  assert.deepEqual(budgetOf(undefined, 'workflow', 'as-is'), { max: 200, kind: 'workflow' })
  assert.deepEqual(budgetOf({}, 'workflow', 'as-is'), { max: 200, kind: 'workflow' })
  assert.equal(budgetOf({}, 'workflow', 'standard-1'), null)
})

test('budgetOf: the plan kind wins over the stamp kind', () => {
  assert.deepEqual(budgetOf({ kind: 'workflow' }, 'subsystem', 'standard-1'), { max: 200, kind: 'workflow' })
})

test('budgetOf: an explicit budget replaces the cap and carries its reason', () => {
  assert.deepEqual(budgetOf({ kind: 'subsystem', budget: 600, budgetReason: 'r' }), { max: 600, kind: 'subsystem', reason: 'r' })
  assert.deepEqual(budgetOf({ budget: 90, budgetReason: 'r' }, undefined, 'as-is'), { max: 90, reason: 'r' })
  assert.deepEqual(budgetOf({ kind: 'index', budget: 500, budgetReason: 'r' }), { max: 500, kind: 'index', reason: 'r' })
})

test('parsePlan reads budget and budget-reason on a docs item', () => {
  const plan = parsePlan(`${PLAN_HEAD}    budget: 600\n    budget-reason: long contract\n`)
  assert.equal(plan.docs[0].budget, 600)
  assert.equal(plan.docs[0].budgetReason, 'long contract')
})

test('parsePlan requires budget and budget-reason together', () => {
  // Each half names its own missing key, so a plan author is told the right fix.
  assert.throws(() => parsePlan(`${PLAN_HEAD}    budget: 600\n`), /has budget but no budget-reason$/)
  assert.throws(() => parsePlan(`${PLAN_HEAD}    budget-reason: why\n`), /has budget-reason but no budget$/)
})

test('parsePlan rejects a budget that is not a positive integer', () => {
  for (const bad of ['0', '-3', '1.5', 'abc']) {
    assert.throws(() => parsePlan(`${PLAN_HEAD}    budget: ${bad}\n    budget-reason: r\n`), /budget/, bad)
  }
})

test('parsePlan rejects budget on an out-of-scope item and reason on a docs item', () => {
  assert.throws(() => parsePlan('docs-sync-plan: 1\nlayout: standard-1\nout-of-scope:\n  - path: x/\n    reason: r\n    budget: 5\n'), /belongs to docs items/)
  assert.throws(() => parsePlan(`${PLAN_HEAD}    reason: r\n`), /belongs to out-of-scope/)
})

// --- budget in the snapshot and the CLI report ------------------------------------

// A planned repo whose docs hold exactly the given prose-line counts. `docs` is [path, kind, lines, planExtra?, stamped?]; a stamped doc carries a stamp
// after its prose (which the count excludes), an unstamped one is plain markdown the plan lists.
function budgetRepo(docs) {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('code')
  let plan = 'docs-sync-plan: 1\nlayout: standard-1\ndocs:\n'
  for (const [p, kind, n, extra = '', stamped = true] of docs) {
    const body = Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n'
    r.write(p, stamped ? body + renderStamp({ sources: ['src/a.ts'], kind, verified: base }) : body)
    plan += `  - path: ${p}\n    kind: ${kind}\n${extra}`
  }
  r.write(PLAN_PATH, plan)
  r.commit('docs')
  return r
}
const entryOf = (r, p) => provenance.snapshot(r.dir).docs.find((d) => d.path === p)

test('snapshot: a subsystem doc one prose line over its cap is overBudget', () => {
  const e = entryOf(budgetRepo([['docs/subsystems/s.md', 'subsystem', 301]]), 'docs/subsystems/s.md')
  assert.equal(e.lines, 301)
  assert.deepEqual(e.budget, { max: 300, kind: 'subsystem' })
  assert.equal(e.overBudget, true)
})

test('snapshot: exactly the cap is not over budget', () => {
  const e = entryOf(budgetRepo([['docs/subsystems/s.md', 'subsystem', 300]]), 'docs/subsystems/s.md')
  assert.equal(e.lines, 300)
  assert.deepEqual(e.budget, { max: 300, kind: 'subsystem' })
  assert.equal(Object.hasOwn(e, 'overBudget'), false)
})

test('snapshot: a planned index doc has lines but no budget and no overBudget', () => {
  const e = entryOf(budgetRepo([['CLAUDE.md', 'index', 400]]), 'CLAUDE.md')
  assert.equal(e.lines, 400)
  assert.equal(Object.hasOwn(e, 'budget'), false)
  assert.equal(Object.hasOwn(e, 'overBudget'), false)
})

test('snapshot: a plan budget with a reason replaces the kind cap and carries the reason', () => {
  const r = budgetRepo([['docs/subsystems/s.md', 'subsystem', 350, '    budget: 400\n    budget-reason: big on purpose\n']])
  const e = entryOf(r, 'docs/subsystems/s.md')
  assert.equal(e.lines, 350)
  assert.deepEqual(e.budget, { max: 400, kind: 'subsystem', reason: 'big on purpose' })
  assert.equal(Object.hasOwn(e, 'overBudget'), false)
  assert.deepEqual(provenance.snapshot(r.dir).plan.docs, [{ path: 'docs/subsystems/s.md', kind: 'subsystem', budget: 400, budgetReason: 'big on purpose' }])
})

test('snapshot: an untracked planned doc is read from disk and measured', () => {
  const e = entryOf(budgetRepo([['docs/overview.md', 'overview', 160, '', false]]), 'docs/overview.md')
  assert.equal(e.state, 'untracked')
  assert.equal(e.lines, 160)
  assert.deepEqual(e.budget, { max: 150, kind: 'overview' })
  assert.equal(e.overBudget, true)
})

test('snapshot: a planned doc missing on disk has no entry; an unplanned tracked doc gets no budget fields', () => {
  const r = budgetRepo([['docs/overview.md', 'overview', 10]])
  r.write('docs/extra.md', 'x\n'.repeat(500) + renderStamp({ sources: ['src/a.ts'], kind: 'subsystem' }))
  r.write(PLAN_PATH, fs.readFileSync(path.join(r.dir, PLAN_PATH), 'utf8') + '  - path: docs/missing.md\n    kind: subsystem\n')
  r.commit('more')
  const docs = provenance.snapshot(r.dir).docs
  assert.equal(docs.some((d) => d.path === 'docs/missing.md'), false)
  const extra = docs.find((d) => d.path === 'docs/extra.md')
  for (const k of ['lines', 'budget', 'overBudget']) assert.equal(Object.hasOwn(extra, k), false)
})

test('CLI: an over-budget doc prints a budget section and does not change the exit code', () => {
  const r = budgetRepo([['docs/subsystems/s.md', 'subsystem', 301]])
  const out = run('--repo', r.dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /\nbudget: 1 over\n  docs\/subsystems\/s\.md 301\/300 prose lines\n/)
})

test('CLI: two docs sharing their sources print an overlap section and do not change the exit code', () => {
  const r = budgetRepo([['docs/subsystems/s.md', 'subsystem', 10], ['docs/subsystems/t.md', 'subsystem', 10]])
  const out = run('--repo', r.dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /\noverlap: 1 warning\(s\)\n {2}docs\/subsystems\/s\.md ~ docs\/subsystems\/t\.md share 1\/1 and 1\/1 sources\n/)
})

test('CLI: an exempt doc over its raised cap names the reason', () => {
  const r = budgetRepo([['docs/subsystems/s.md', 'subsystem', 401, '    budget: 400\n    budget-reason: big on purpose\n']])
  const out = run('--repo', r.dir)
  assert.equal(out.status, 0)
  assert.match(out.stdout, /  docs\/subsystems\/s\.md 401\/400 prose lines — exempt: big on purpose\n/)
})

test('CLI: an over-budget planned doc without a stamp is in the budget section, and is no tracked doc', () => {
  const out = run('--repo', budgetRepo([['docs/overview.md', 'overview', 160, '', false], ['docs/subsystems/s.md', 'subsystem', 10]]).dir)
  assert.match(out.stdout, /^docs-sync — 1 doc\(s\) tracked, /)
  assert.match(out.stdout, /\nbudget: 1 over\n  docs\/overview\.md 160\/150 prose lines\n/)
  assert.doesNotMatch(out.stdout, /^docs\/overview\.md/m)
  assert.match(out.stdout, /^docs\/subsystems\/s\.md  current$/m)
})

test('CLI: no budget section when nothing is over', () => {
  const out = run('--repo', budgetRepo([['docs/subsystems/s.md', 'subsystem', 300]]).dir)
  assert.doesNotMatch(out.stdout, /budget:/)
})

// CRLF docs (a checkout with core.autocrlf=true): read the same as their LF copy, and every write keeps the doc's own line ending.
const crlf = (text) => text.replace(/\n/g, '\r\n')
const hasBareLf = (text) => /(^|[^\r])\n/.test(text)

test('parseStamp reads a CRLF comment stamp the same as its LF copy', () => {
  assert.deepEqual(parseStamp(crlf(TRACKED)), parseStamp(TRACKED))
  assert.deepEqual(parseStamp(crlf(TRACKED)), META)
  const withKind = `# Doc\n\n` + renderStamp({ sources: ['src/a.ts'], kind: 'subsystem', verified: 'abc1234' })
  assert.deepEqual(parseStamp(crlf(withKind)), { sources: ['src/a.ts'], kind: 'subsystem', verified: 'abc1234' })
})

test('parseStamp reads a CRLF legacy frontmatter stamp the same as its LF copy', () => {
  assert.deepEqual(parseStamp(crlf(LEGACY)), parseStamp(LEGACY))
  assert.deepEqual(parseStamp(crlf(LEGACY)), META)
})

test('writeVerified on a CRLF doc writes the new baseline and leaves no bare LF', () => {
  const out = writeVerified(crlf(TRACKED), 'aaaaaaa')
  assert.equal(hasBareLf(out), false)
  assert.equal(parseStamp(out).verified, 'aaaaaaa')
  assert.equal(out, crlf(writeVerified(TRACKED, 'aaaaaaa')))
  const converted = writeVerified(crlf(LEGACY), 'bbbbbbb')
  assert.equal(hasBareLf(converted), false)
  assert.equal(parseStamp(converted).verified, 'bbbbbbb')
})

test('migrateStamp on a CRLF legacy doc returns all-CRLF text with a canonical stamp and the same baseline', () => {
  const out = migrateStamp(crlf(LEGACY))
  assert.equal(hasBareLf(out), false)
  assert.ok(findStamp(out))
  assert.deepEqual(parseStamp(out), META)
  assert.equal(migrateStamp(crlf(TRACKED)), null)
})

test('proseLines counts a CRLF doc the same as its LF copy', () => {
  assert.equal(proseLines(crlf(TRACKED)), proseLines(TRACKED))
  assert.equal(proseLines(crlf(LEGACY)), proseLines(LEGACY))
  const unstamped = '# A\n\nline\n'
  assert.equal(proseLines(crlf(unstamped)), proseLines(unstamped))
})

test('CLI: a CRLF stamped doc is tracked, and --stamp keeps it CRLF', () => {
  const r = repoFixture()
  r.write('src/a.ts', 'export const a = 1\n')
  const base = r.commit('init')
  r.write('README.md', crlf(docWith(['src/a.ts'], base)))
  r.write('src/a.ts', 'export const a = 2\n')
  r.commit('change a')

  const report = run('--repo', r.dir)
  assert.equal(report.status, 0)
  assert.match(report.stdout, /README\.md\s+stale/)

  const stamped = run('--repo', r.dir, '--stamp', 'README.md')
  assert.equal(stamped.status, 0, stamped.stderr)
  const text = fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8')
  assert.equal(hasBareLf(text), false)
  assert.equal(parseStamp(text).verified, r.g('rev-parse', 'HEAD').stdout.trim())
  assert.match(run('--repo', r.dir).stdout, /README\.md\s+current/)
})

// A git that cannot run, or whose output overflows the buffer, is an environment error: exit 2 with one line, never a stack trace on exit 1 ("dead links").
test('the report and --stamp exit 2 with one docs-sync line when git cannot be run', () => {
  const r = repoFixture()
  r.write('README.md', docWith(['src/a.ts']))
  r.commit('init')
  const env = { ...process.env, PATH: '' }
  for (const args of [['--repo', r.dir], ['--repo', r.dir, '--stamp', 'README.md']]) {
    const out = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env })
    assert.equal(out.status, 2, out.stderr)
    assert.match(out.stderr, /^docs-sync: git rev-parse: ENOENT/)
    assert.equal(out.stderr.split('\n').filter(Boolean).length, 1, out.stderr)
  }
})

// An audited checkout is untrusted and git stores symlinks: a plan or link target that is one must never bring another file's text, or a device, in.
for (const [name, plant] of [
  ['the plan file', (r, secret) => { fs.mkdirSync(path.join(r.dir, 'docs')); fs.symlinkSync(secret, path.join(r.dir, PLAN_PATH)) }],
  ['its docs folder', (r, secret) => fs.symlinkSync(path.dirname(secret), path.join(r.dir, 'docs'))],
]) {
  test(`readPlan refuses a symlink at ${name}, and its error holds none of the target's text`, () => {
    const r = repoFixture()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'))
    const secret = path.join(outside, path.basename(PLAN_PATH))
    fs.writeFileSync(secret, 'db.example:5432:app:alice:not-a-real-value\n')
    plant(r, secret)
    assert.throws(() => provenance.readPlan(r.dir), (err) => {
      assert.match(err.message, /^cannot read docs\/\.docs-sync\.yml: not a regular file in the repo$/)
      assert.doesNotMatch(err.message, /not-a-real-value|outside-/)
      return true
    })
  })
}

test('readPlan refuses a symlink to a file inside the repo too: it may be an untracked local one', () => {
  const r = repoFixture()
  r.write('.env', 'TOKEN=not-a-real-value\n')
  fs.mkdirSync(path.join(r.dir, 'docs'))
  fs.symlinkSync('../.env', path.join(r.dir, PLAN_PATH))
  assert.throws(() => provenance.readPlan(r.dir), /: not a regular file in the repo$/)
})

test('checkLinks reads no anchor target outside the repo: a symlinked .md is reported, its headings never matched', () => {
  const r = repoFixture()
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')), 'x.md')
  fs.writeFileSync(outside, '# Money\n')
  fs.symlinkSync(outside, path.join(r.dir, 'x.md'))
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [x](x.md#money).\n'), [{ line: 1, target: 'x.md#money', reason: 'outside the repo' }])
})

test('checkLinks reports an anchor target that is not a file instead of reading it', () => {
  const r = repoFixture()
  fs.mkdirSync(path.join(r.dir, 'x.md'))
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [x](x.md#a).\n'), [{ line: 1, target: 'x.md#a', reason: 'not a file' }])
})

test('checkLinks still follows a symlinked .md that stays inside the repo', () => {
  const r = repoFixture()
  r.write('docs/guide.md', '# Guide\n')
  fs.symlinkSync('docs/guide.md', path.join(r.dir, 'GUIDE.md'))
  assert.deepEqual(checkLinks(r.dir, 'README.md', 'See [g](GUIDE.md#guide).\n'), [])
})

test('a tracked doc that is a symlink out of the repo is not read; one that stays inside still is', () => {
  const r = repoFixture()
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')), 'notes.md')
  fs.writeFileSync(outside, docWith(['src/a.ts']))
  r.write('src/a.ts', 'export const a = 1\n')
  r.write('AGENTS.md', docWith(['src/a.ts']))
  fs.symlinkSync('AGENTS.md', path.join(r.dir, 'CLAUDE.md'))
  fs.symlinkSync(outside, path.join(r.dir, 'NOTES.md'))
  r.commit('docs')
  assert.deepEqual(provenance.trackedDocs(r.dir).map((d) => d.path).sort(), ['AGENTS.md', 'CLAUDE.md'])
})
