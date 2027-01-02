import fs, { chmodSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { memoSize, readRow, readRows } from '../../server/src/records/reader';
import { loadSkill, REPO_ROOT, type Skill } from '../../server/src/skill/skill';
import { baseRun, makeHome, makeRepo, runAt } from '../fixtures';

const entry = (path: string) => ({ id: 'x', path, scope: '.', name: 'n', registeredAt: 'x', updatedAt: 'x' });

describe('readRow', () => {
  let skill: Skill;
  let root: string;
  beforeAll(async () => {
    skill = await loadSkill();
  });
  beforeEach(() => {
    root = makeHome();
  });
  const read = (path: string) => readRow(entry(path), skill);

  it('reads the three name shapes only: a number in both positions is neither read, unreadable nor an md-only report', () => {
    const path = makeRepo(root, 'r', [
      { file: '2026-11-30-audit.json', run: runAt('20261130T090000-aaaaaaa') },
      { file: '2026-11-30-audit-2.json', run: runAt('20261130T100000-bbbbbbb') },
      { file: '2026-11-30-2-audit.json', run: runAt('20261130T110000-ccccccc') },
      { file: '2026-11-30-2-audit-3.json', run: runAt('20261130T120000-ddddddd') },
      { file: '2026-11-30-2-audit-3.md', raw: '# not a report' }
    ]);
    const row = read(path);
    expect(row.runs.map((r) => r.file)).toEqual(['2026-11-30-audit.json', '2026-11-30-audit-2.json', '2026-11-30-2-audit.json']);
    expect(row.unreadable).toEqual([]);
    expect(row.mdOnly).toBe(0);
  });

  it('latest and prior follow runId, not -N order', () => {
    const path = makeRepo(root, 'r', [
      { file: '2026-11-30-audit.json', run: runAt('20261130T150000-aaaaaaa') },
      { file: '2026-11-30-audit-2.json', run: runAt('20261130T090000-bbbbbbb') }
    ]);
    expect(read(path).runs.map((r) => r.run.runId)).toEqual(['20261130T090000-bbbbbbb', '20261130T150000-aaaaaaa']);
  });

  it('same-day -audit-2 and merged -2-audit both read', () => {
    const path = makeRepo(root, 'r', [
      { file: '2026-11-30-audit-2.json', run: runAt('20261130T090000-bbbbbbb') },
      { file: '2026-11-30-2-audit.json', run: runAt('20261130T100000-ccccccc') }
    ]);
    expect(read(path).runs).toHaveLength(2);
  });

  it('run day from filename', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: { ...baseRun(), date: '2026-11-29' } }]);
    const [r] = read(path).runs;
    expect(r.runDay).toBe('2026-11-30');
    expect(r.file).toBe('2026-11-30-audit.json');
  });

  it('schema 2 is unreadable with cause', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-28-audit.json', run: { ...baseRun(), schema: 2 } }]);
    const row = read(path);
    expect(row.unreadable).toEqual([{ file: '2026-11-28-audit.json', cause: 'schema 2 — board knows 1' }]);
    expect(row.runs).toEqual([]);
    expect(row.state).toBe('no-run-record');
  });

  it('invalid JSON / null / array', () => {
    const path = makeRepo(root, 'r', [
      { file: '2026-11-03-audit.json', raw: '[1]' },
      { file: '2026-11-01-audit.json', raw: '{nope' },
      { file: '2026-11-02-audit.json', raw: 'null' }
    ]);
    expect(read(path).unreadable).toEqual([
      { file: '2026-11-01-audit.json', cause: 'invalid JSON' },
      { file: '2026-11-02-audit.json', cause: 'run.json is not an object' },
      { file: '2026-11-03-audit.json', cause: 'run.json is not an object' }
    ]);
  });

  it('validateRun failure reports the first error and the rest as a count', () => {
    const run = baseRun();
    run.findings[0].status = 'open' as never;
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run }]);
    const [u] = read(path).unreadable;
    expect(u.cause.startsWith('finding 1 (')).toBe(true);
    expect(u.cause).toContain('status "open"');
    const two = baseRun();
    two.findings[0].status = 'open' as never;
    two.findings[1].severity = 'Huge' as never;
    const p2 = makeRepo(root, 'r2', [{ file: '2026-11-30-audit.json', run: two }]);
    expect(read(p2).unreadable[0].cause).toMatch(/ \(\+1 more\)$/);
  });

  it('marks a record whose state.basis does not end in its runId unreadable, naming state', () => {
    const run = baseRun();
    run.state = { basis: ['2026-01-01T00:00:00Z-other'], overall: { grade: null, score: null, heldBy: null }, dims: {} };
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run }]);
    const out = read(path);
    expect(out.runs).toHaveLength(0);
    expect(out.unreadable[0].cause).toContain('state');
  });

  it("another machine's repo path still counts", () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: { ...baseRun(), repo: '/Users/other/x' } }]);
    expect(read(path).runs).toHaveLength(1);
  });

  it('markdown-only count ignores .md with a sibling .json', () => {
    const path = makeRepo(
      root,
      'r',
      [{ file: '2026-11-29-audit.json', run: baseRun() }],
      ['2026-11-20-audit.md', '2026-11-29-audit.md', 'notes.md', '2026-11-20-audit.txt']
    );
    expect(read(path).mdOnly).toBe(1);
  });

  it('an unreadable .json sibling still counts as a sibling', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-29-audit.json', raw: '{' }], ['2026-11-29-audit.md']);
    expect(read(path).mdOnly).toBe(0);
  });

  it('missing, file and no-audits folders', () => {
    expect(read(join(root, 'nope')).state).toBe('folder-not-found');
    writeFileSync(join(root, 'afile'), '');
    expect(read(join(root, 'afile')).state).toBe('folder-not-found');
    mkdirSync(join(root, 'bare'));
    const bare = read(join(root, 'bare'));
    expect(bare).toMatchObject({ state: 'no-run-record', runs: [], unreadable: [], mdOnly: 0 });
    const md = makeRepo(root, 'md', [], ['2026-11-20-audit.md', '2026-11-21-audit.md']);
    expect(read(md)).toMatchObject({ state: 'no-run-record', mdOnly: 2 });
  });

  describe('what is there but cannot be read is never reported as missing', () => {
    const json = '2026-11-30-audit.json';
    const recorded = () => makeRepo(root, 'r', [{ file: json, run: baseRun() }]);

    /** Runs `fn` while one fs call fails with `code` for one path, and works for every other. */
    function failing<T>(method: 'statSync' | 'lstatSync' | 'readdirSync' | 'readFileSync', target: string, code: string, fn: () => T): T {
      const real = fs[method] as (...args: unknown[]) => unknown;
      const spy = jest.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
        if (args[0] === target) throw Object.assign(new Error(`${code}: planted`), { code });
        return real.apply(fs, args);
      }) as never);
      try {
        return fn();
      } finally {
        spy.mockRestore();
      }
    }

    // Root lists a folder whatever its mode, so there is no failed listing to see.
    (process.getuid?.() === 0 ? it.skip : it)('an audits/ folder without permission gives an unreadable row that names it, and an ok row once it is fixed', () => {
      const path = recorded();
      chmodSync(join(path, 'audits'), 0o000);
      try {
        expect(read(path)).toMatchObject({ state: 'unreadable', runs: [], mdOnly: 0, unreadable: [{ file: 'audits/', cause: 'could not read the folder — EACCES' }] });
      } finally {
        chmodSync(join(path, 'audits'), 0o755);
      }
      expect(read(path)).toMatchObject({ state: 'ok', unreadable: [] });
    });

    it('a listing that fails once (EMFILE) gives an unreadable row, then an ok one', () => {
      const path = recorded();
      const row = failing('readdirSync', join(path, 'audits'), 'EMFILE', () => read(path));
      expect(row).toMatchObject({ state: 'unreadable', unreadable: [{ file: 'audits/', cause: 'could not read the folder — EMFILE' }] });
      expect(read(path)).toMatchObject({ state: 'ok', unreadable: [] });
    });

    it('a repo folder that cannot be looked at is unreadable, not missing', () => {
      const path = recorded();
      const row = failing('statSync', path, 'EACCES', () => read(path));
      expect(row).toMatchObject({ state: 'unreadable', runs: [], unreadable: [{ file: path, cause: 'could not read the folder — EACCES' }] });
    });

    it('a record that cannot be looked at is named in name order, and the others still read', () => {
      const path = makeRepo(root, 'r', [
        { file: '2026-11-28-audit.json', raw: '{' },
        { file: '2026-11-29-audit.json', run: runAt('20261129T090000-aaaaaaa') },
        { file: json, run: baseRun() }
      ]);
      const row = failing('lstatSync', join(path, 'audits', '2026-11-29-audit.json'), 'EIO', () => read(path));
      expect(row.state).toBe('ok');
      expect(row.runs.map((r) => r.file)).toEqual([json]);
      expect(row.unreadable).toEqual([
        { file: '2026-11-28-audit.json', cause: 'invalid JSON' },
        { file: '2026-11-29-audit.json', cause: 'could not read the file — EIO' }
      ]);
    });

    it('the markdown beside a record that cannot be looked at is not a markdown-only report', () => {
      const path = makeRepo(root, 'r', [{ file: json, run: baseRun() }], ['2026-11-30-audit.md']);
      expect(failing('lstatSync', join(path, 'audits', json), 'EIO', () => read(path)).mdOnly).toBe(0);
    });

    it('a file gone between the listing and the look at it is left out', () => {
      const path = recorded();
      expect(failing('lstatSync', join(path, 'audits', json), 'ENOENT', () => read(path))).toMatchObject({ state: 'no-run-record', unreadable: [] });
    });

    it.each(['lstatSync', 'readFileSync'] as const)('a row whose only record fails at %s is unreadable', (method) => {
      const path = recorded();
      const row = failing(method, join(path, 'audits', json), 'EACCES', () => read(path));
      expect(row).toMatchObject({ state: 'unreadable', runs: [], unreadable: [{ file: json, cause: 'could not read the file — EACCES' }] });
    });

    it('a row whose only record is invalid JSON keeps its state: the file was read, and it holds no record', () => {
      expect(read(makeRepo(root, 'r', [{ file: json, raw: '{' }]))).toMatchObject({ state: 'no-run-record', unreadable: [{ file: json, cause: 'invalid JSON' }] });
    });
  });

  it('non-regular files ignored', () => {
    const path = makeRepo(root, 'r', []);
    mkdirSync(join(path, 'audits', '2026-11-30-audit.json'));
    writeFileSync(join(root, 'elsewhere.json'), JSON.stringify(baseRun()));
    symlinkSync('../../elsewhere.json', join(path, 'audits', '2026-11-29-audit.json'));
    const row = read(path);
    expect(row.runs).toEqual([]);
    expect(row.unreadable).toEqual([]);
  });

  it('regrades an unscored record and leaves a scored one alone', () => {
    const scored = baseRun();
    scored.runId = '20261130T090000-ssssss1';
    for (const d of scored.dims.run) scored.dimensions[d].score = 80;
    scored.overall = { grade: 'B', bump: false, score: 80 };
    const path = makeRepo(root, 'r', [
      { file: '2026-11-29-audit.json', run: baseRun() },
      { file: '2026-11-30-audit.json', run: scored }
    ]);
    const [unscored, kept] = read(path).runs;
    expect(unscored.regraded).toEqual({ printed: 'B' });
    expect(typeof unscored.run.overall?.score).toBe('number');
    expect(kept.regraded).toBeUndefined();
    expect(kept.run.overall?.score).toBe(80);
  });

  it('memo re-reads a changed file', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: baseRun() }]);
    expect(read(path).runs[0].run.runId).toBe(baseRun().runId);
    const next = baseRun();
    next.runId = '20261130T090000-changed';
    const file = join(path, 'audits', '2026-11-30-audit.json');
    writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
    const t = new Date(Date.now() + 5000);
    utimesSync(file, t, t);
    expect(read(path).runs[0].run.runId).toBe('20261130T090000-changed');
  });

  // The memo is module-level and shared by every test in this file, so these assert deltas of memoSize(), except where a test fills the cap.
  it('rewriting one file keeps one entry', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: baseRun() }]);
    read(path);
    const after = memoSize();
    const file = join(path, 'audits', '2026-11-30-audit.json');
    for (let i = 1; i <= 3; i += 1) {
      const next = baseRun();
      next.runId = `20261130T09000${i}-rewrite`;
      writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
      const t = new Date(Date.now() + i * 5000);
      utimesSync(file, t, t);
      expect(read(path).runs[0].run.runId).toBe(`20261130T09000${i}-rewrite`);
    }
    expect(memoSize()).toBe(after);
  });

  it('unchanged file is a cache hit', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: baseRun() }]);
    const first = read(path).runs[0];
    const size = memoSize();
    const second = read(path).runs[0];
    expect(memoSize()).toBe(size);
    expect(second).toBe(first);
  });

  // Root reads a file whatever its mode, so there is no failed read to see.
  (process.getuid?.() === 0 ? it.skip : it)('a failed read names its own cause and is not cached: the record reads once its permissions are fixed', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: baseRun() }]);
    const file = join(path, 'audits', '2026-11-30-audit.json');
    const before = statSync(file);
    const size = memoSize();
    chmodSync(file, 0o000);
    const blocked = read(path);
    expect(blocked.runs).toEqual([]);
    expect(blocked.unreadable).toEqual([{ file: '2026-11-30-audit.json', cause: 'could not read the file — EACCES' }]);
    expect(memoSize()).toBe(size);
    chmodSync(file, 0o644);
    const after = statSync(file);
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
    const fixed = read(path);
    expect(fixed.unreadable).toEqual([]);
    expect(fixed.runs.map((r) => r.run.runId)).toEqual([baseRun().runId]);
  });

  it('a read that fails once with the file unchanged on disk (EMFILE) is tried again on the next read', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: baseRun() }]);
    const failing = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EMFILE: too many open files, open'), { code: 'EMFILE' });
    });
    try {
      expect(read(path).unreadable).toEqual([{ file: '2026-11-30-audit.json', cause: 'could not read the file — EMFILE' }]);
    } finally {
      failing.mockRestore();
    }
    expect(read(path)).toMatchObject({ unreadable: [], runs: [{ file: '2026-11-30-audit.json' }] });
  });

  it('a file of invalid JSON is still memoised: the second read parses nothing', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', raw: '{' }]);
    const expected = [{ file: '2026-11-30-audit.json', cause: 'invalid JSON' }];
    expect(read(path).unreadable).toEqual(expected);
    const size = memoSize();
    const reading = jest.spyOn(fs, 'readFileSync');
    try {
      expect(read(path).unreadable).toEqual(expected);
      expect(reading).not.toHaveBeenCalled();
    } finally {
      reading.mockRestore();
    }
    expect(memoSize()).toBe(size);
  });

  it('a file replaced by another of the same size and mtime is read again', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: runAt('20261130T090000-aaaaaaa') }]);
    const file = join(path, 'audits', '2026-11-30-audit.json');
    const t = new Date('2026-11-30T09:00:00Z');
    utimesSync(file, t, t);
    const before = statSync(file);
    expect(read(path).runs[0].run.runId).toBe('20261130T090000-aaaaaaa');
    writeFileSync(`${file}.tmp`, readFileSync(file, 'utf8').replaceAll('20261130T090000-aaaaaaa', '20261130T090000-bbbbbbb'));
    utimesSync(`${file}.tmp`, t, t);
    renameSync(`${file}.tmp`, file);
    const after = statSync(file);
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
    expect(read(path).runs[0].run.runId).toBe('20261130T090000-bbbbbbb');
  });

  it('a malformed census.loc is unreadable with the validator cause', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: { ...baseRun(), census: { loc: { source: 1200 } } } }]);
    const row = read(path);
    expect(row.runs).toEqual([]);
    expect(row.unreadable).toHaveLength(1);
    expect(row.unreadable[0].cause.startsWith('census.loc.total')).toBe(true);
  });

  it('reads the records the skill folds into a new run: one valid beside one of each refused kind', async () => {
    const runId = '20261130T090000-abc1234';
    const path = makeRepo(root, 'r', [
      { file: '2026-11-26-audit.json', run: runAt(runId) },
      { file: '2026-11-27-audit.json', raw: '[]' },
      { file: '2026-11-28-audit.json', run: { ...runAt(runId), schema: 2 as never } },
      { file: '2026-11-29-audit.json', run: { ...runAt(runId), findings: [{ id: 'x' }] as never } },
      { file: '2026-11-30-audit.json', run: { ...runAt(runId), state: { basis: ['nope'], overall: {}, dims: {} } as never } }
    ]);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ siblingRecords(out: string): { file: string }[] }>;
    const { siblingRecords } = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/runjson.mjs')).href);
    const row = read(path);
    expect(row.unreadable).toHaveLength(4);
    expect(row.runs.map((r) => r.file)).toEqual(['2026-11-26-audit.json']);
    expect(siblingRecords(join(path, 'audits', '-')).map((r) => r.file)).toEqual(['2026-11-26-audit.json']);
  });

  it('a record with a wrongly typed finding field is unreadable with a cause naming it, and the row\'s other records still read', () => {
    const bad = runAt('20261130T090000-bbbbbbb');
    bad.findings[0].verification = true as never;
    const path = makeRepo(root, 'r', [
      { file: '2026-11-29-audit.json', run: runAt('20261129T090000-aaaaaaa') },
      { file: '2026-11-30-audit.json', run: bad }
    ]);
    const row = read(path);
    expect(row.runs.map((r) => r.file)).toEqual(['2026-11-29-audit.json']);
    expect(row.unreadable).toEqual([{ file: '2026-11-30-audit.json', cause: expect.stringMatching(/^finding 1 \(.+\): verification must be a string$/) }]);
  });

  it('a record whose fold throws is unreadable with the cause, and the row\'s other records still read', () => {
    const path = makeRepo(root, 'r', [
      { file: '2026-11-29-audit.json', run: runAt('20261129T090000-aaaaaaa') },
      { file: '2026-11-30-audit.json', run: runAt('20261130T090000-bbbbbbb') }
    ]);
    const throwing: Skill = {
      ...skill,
      state: {
        ...skill.state,
        // What the skill answers for a record its fold throws on (`state.test.mjs`).
        readRecord: (value) =>
          (value as { runId: string }).runId.startsWith('20261130') ? { cause: 'could not read the record — boom' } : skill.state.readRecord(value)
      }
    };
    const row = readRow(entry(path), throwing);
    expect(row.runs.map((r) => r.file)).toEqual(['2026-11-29-audit.json']);
    expect(row.unreadable).toEqual([{ file: '2026-11-30-audit.json', cause: 'could not read the record — boom' }]);
    expect(row.state).toBe('ok');
  });

  it('a file whose schema or finding status has no text form is unreadable with a cause, and the other rows still load', () => {
    const noText = { toString: 1 };
    const finding = { id: 'F1', status: noText, severity: 'Minor', dimensions: ['docs'] };
    const bad = makeRepo(root, 'bad', [
      { file: '2026-11-28-audit.json', run: { schema: noText } },
      { file: '2026-11-29-audit.json', run: { ...baseRun(), findings: [finding] } },
      { file: '2026-11-30-audit.json', run: runAt('20261130T090000-aaaaaaa') }
    ]);
    const good = makeRepo(root, 'good', [{ file: '2026-11-30-audit.json', run: runAt('20261130T100000-bbbbbbb') }]);
    const rows = readRows([entry(bad), entry(good)], skill);
    const cause = 'could not read the record — Cannot convert object to primitive value';
    expect(rows[0].unreadable).toEqual([
      { file: '2026-11-28-audit.json', cause },
      { file: '2026-11-29-audit.json', cause }
    ]);
    expect(rows[0].failedRead).toBeNull();
    expect(rows.map((row) => row.runs.map((r) => r.run.runId))).toEqual([['20261130T090000-aaaaaaa'], ['20261130T100000-bbbbbbb']]);
    expect(rows.map((row) => row.state)).toEqual(['ok', 'ok']);
  });

  it('a record whose cost carries toolCalls, peakContext, compacted and auditorAgent reads', () => {
    const usage = { inputTotal: 160, input: 15, cacheRead: 140, cacheCreation: 5, output: 12, messages: 3, toolCalls: 4, peakContext: 115, compacted: 1 };
    const run = { ...baseRun(), cost: { agents: 2, auditors: usage, skeptics: usage, auditorAgent: 'mixed' } };
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run }]);
    const row = read(path);
    expect(row.unreadable).toEqual([]);
    expect(row.runs).toHaveLength(1);
    expect(row.runs[0].run.cost?.auditorAgent).toBe('mixed');
  });

  it('regrades the shared fixture as the spec lists it', () => {
    const [{ run, regraded }] = read(makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: baseRun() }])).runs;
    const d = run.dimensions;
    expect([d['fe-be'].score, d.runtime.score, d.docs.score, d.security.score]).toEqual([77, 97, 97, 100]);
    expect(d['fe-be'].grade).toBe('B');
    expect(run.overall).toEqual({ grade: 'A', bump: false, score: 92, heldBy: 'fe-be' });
    expect(regraded).toEqual({ printed: 'B' });
  });

  it('a record with overall: null reads and is regraded', () => {
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: { ...baseRun(), overall: null } as never }]);
    const row = read(path);
    expect(row.unreadable).toEqual([]);
    expect(row.runs).toHaveLength(1);
    expect(row.runs[0].regraded).toEqual({ printed: null });
    expect(typeof row.runs[0].run.overall?.score).toBe('number');
  });

  describe('readRows', () => {
    const at = (id: string, path: string) => ({ ...entry(path), id });

    it('past 1000 live records the second full read is all hits', () => {
      const N = 1005;
      const run = JSON.stringify(baseRun());
      const path = makeRepo(
        root,
        'big',
        Array.from({ length: N }, (_, i) => ({ file: `2026-11-30-audit-${i + 2}.json`, raw: run.replace(/"runId":"[^"]+"/, `"runId":"20261130T${String(i).padStart(6, '0')}-big"`) }))
      );
      // A module's exports cannot be spied on in place.
      const readRecord = jest.fn(skill.state.readRecord);
      const counted: Skill = { ...skill, state: { ...skill.state, readRecord } };
      const [first] = readRows([at('big', path)], counted);
      const [second] = readRows([at('big', path)], counted);
      expect(first.runs).toHaveLength(N);
      second.runs.forEach((r, i) => expect(r).toBe(first.runs[i]));
      expect(readRecord).toHaveBeenCalledTimes(N);
    });

    it('a deleted file falls out on the next full read', () => {
      const path = makeRepo(root, 'r', [
        { file: '2026-11-29-audit.json', run: runAt('20261129T090000-aaaaaaa') },
        { file: '2026-11-30-audit.json', run: runAt('20261130T090000-bbbbbbb') }
      ]);
      readRows([at('r', path)], skill);
      const before = memoSize();
      unlinkSync(join(path, 'audits', '2026-11-29-audit.json'));
      readRows([at('r', path)], skill);
      expect(memoSize()).toBe(before - 1);
    });

    it("an entry left out of the full read drops that repo's records; a lone readRow prunes nothing", () => {
      const a = makeRepo(root, 'a', [{ file: '2026-11-30-audit.json', run: runAt('20261130T090000-aaaaaaa') }]);
      const b = makeRepo(root, 'b', [
        { file: '2026-11-29-audit.json', run: runAt('20261129T090000-bbbbbbb') },
        { file: '2026-11-30-audit.json', run: runAt('20261130T090000-bbbbbbb') }
      ]);
      readRows([at('a', a), at('b', b)], skill);
      expect(memoSize()).toBe(3);
      readRow(at('a', a), skill);
      expect(memoSize()).toBe(3);
      readRows([at('a', a)], skill);
      expect(memoSize()).toBe(1);
    });
  });
});
