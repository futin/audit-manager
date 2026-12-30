import { filteredCounts, filteredRows, findingDims, initialTab, openingDim, openingTab, filesText, isCoverageRow, statusLong, statusShort, tabCounts, tabOf, tabRows, tabUnder, verdictOf, VERDICT, verificationText, type Row } from '../../client/src/lib/findings';
import type { Finding, Run } from '../../shared/types';
import { baseRun, strippedRun } from '../fixtures';

const ids = (rows: Row[]) => rows.map((r) => (r.kind === 'finding' ? r.finding.id : `unparsed:${r.text}`));
const withFindings = (findings: Finding[], unparsed?: string[]): Run => ({ ...strippedRun(), findings, ...(unparsed ? { unparsed } : {}) });
const finding = (id: string, status: Finding['status'], severity: Finding['severity'] = 'Minor'): Finding => ({ id, status, severity, dimensions: ['fe-be'] });

describe('tabOf', () => {
  it('folds the three carried statuses into open', () => {
    expect(tabOf('new')).toBe('new');
    expect(tabOf('still-open')).toBe('open');
    expect(tabOf('carried-unchanged')).toBe('open');
    expect(tabOf('carried-deferred')).toBe('open');
    expect(tabOf('carried-not-run')).toBe('open');
    expect(tabOf('resolved')).toBe('resolved');
    expect(tabOf('refuted')).toBe('refuted');
  });
});

describe('on the base fixture', () => {
  const run = baseRun();
  it('counts each tab, the unparsed line in Refuted', () => {
    expect(tabCounts(run)).toEqual({ new: 3, open: 3, resolved: 2, refuted: 2 });
  });
  it('lists New with the Important first, then the Minors in report order', () => {
    expect(ids(tabRows(run, 'new'))).toEqual(['F-20261129T101500-f791402-1', 'F-20261129T101500-f791402-2', 'F-20261129T101500-f791402-3']);
  });
  it('puts the unparsed line last in Refuted', () => {
    const rows = tabRows(run, 'refuted');
    expect(rows).toHaveLength(2);
    expect(rows[rows.length - 1]).toEqual({ kind: 'unparsed', text: 'bugs | server/lib/usage.ts | no line number in this auditor line' });
  });
  it('opens on New', () => {
    expect(initialTab(run)).toBe('new');
  });
});

describe('tabRows grouping', () => {
  it('groups by severity, Critical first, report order inside a group', () => {
    const run = withFindings([finding('a', 'new', 'Minor'), finding('b', 'new', 'Critical'), finding('c', 'new', 'Important'), finding('d', 'new', 'Minor'), finding('e', 'new', 'Critical')]);
    expect(ids(tabRows(run, 'new'))).toEqual(['b', 'e', 'c', 'a', 'd']);
  });
  it('lists the three carried statuses together in Still open', () => {
    const run = withFindings([finding('a', 'carried-not-run'), finding('b', 'still-open'), finding('c', 'carried-unchanged')]);
    expect(ids(tabRows(run, 'open'))).toEqual(['a', 'b', 'c']);
  });
});

describe('initialTab', () => {
  it('takes the first non-empty tab', () => {
    expect(initialTab(withFindings([finding('a', 'resolved')]))).toBe('resolved');
    expect(initialTab(withFindings([finding('a', 'carried-unchanged'), finding('b', 'resolved')]))).toBe('open');
    expect(initialTab(withFindings([], ['x | y | z']))).toBe('refuted');
  });
  it('is null with no findings and no unparsed lines', () => {
    expect(initialTab(withFindings([]))).toBeNull();
  });
});

describe('what a page opens on', () => {
  const run = withFindings([finding('a', 'new'), { ...finding('b', 'resolved'), dimensions: ['bugs'] }]);
  const ORDER = ['fe-be', 'docs', 'bugs'];
  it('takes the named dimension when the run has it and the named finding belongs to it, else All', () => {
    expect(openingDim(run, ORDER, 'bugs', undefined)).toBe('bugs');
    expect(openingDim(run, ORDER, 'bugs', 'b')).toBe('bugs');
    expect(openingDim(run, ORDER, 'bugs', 'a')).toBeNull();
    // An id the run does not hold opens nothing, so it has no say.
    expect(openingDim(run, ORDER, 'bugs', 'gone')).toBe('bugs');
    expect(openingDim(run, ORDER, 'docs', undefined)).toBeNull();
    expect(openingDim(run, ORDER, undefined, undefined)).toBeNull();
  });
  it('opens on the finding’s own tab, else the first with rows, else New', () => {
    expect(openingTab(run, 'b', null)).toBe('resolved');
    expect(openingTab(run, undefined, null)).toBe('new');
    expect(openingTab(run, 'gone', null)).toBe('new');
    expect(openingTab(withFindings([finding('c', 'refuted')]), undefined, null)).toBe('refuted');
    expect(openingTab(withFindings([]), undefined, null)).toBe('new');
  });
  it('under a dimension, opens on the first tab with rows of that dimension', () => {
    // A run that measured only fe-be: the db finding is carried, so New has rows but none of db's.
    const carried = withFindings([finding('a', 'new'), { ...finding('d', 'carried-not-run'), dimensions: ['db', 'bugs'] }]);
    expect(openingTab(carried, undefined, 'db')).toBe('open');
    expect(openingTab(carried, undefined, 'fe-be')).toBe('new');
    expect(openingTab(run, undefined, 'bugs')).toBe('resolved');
    // The finding's own tab still wins, and a dimension with no finding has no say.
    expect(openingTab(carried, 'd', 'db')).toBe('open');
    expect(openingTab(carried, undefined, 'docs')).toBe('new');
  });
  it('a new filter keeps the tab while it has rows, else moves to the first that has', () => {
    const both = withFindings([finding('a', 'new'), finding('b', 'still-open'), { ...finding('d', 'carried-not-run'), dimensions: ['db'] }]);
    expect(tabUnder(both, 'fe-be', 'open')).toBe('open');
    expect(tabUnder(both, 'db', 'new')).toBe('open');
    expect(tabUnder(both, null, 'resolved')).toBe('new');
    expect(tabUnder(withFindings([]), null, 'resolved')).toBe('resolved');
  });
});

describe('verdictOf', () => {
  const v = (status: Finding['status'], verification?: string) => verdictOf({ status, verification });
  it('lets a refuted status beat any text', () => {
    expect(v('refuted', 'skeptic UPHELD. x')).toBe('refuted');
  });
  it('matches census on the trimmed, case-sensitive text', () => {
    expect(v('new', 'census-verified')).toBe('census');
    expect(v('new', ' census-verified ')).toBe('census');
    expect(v('new', 'Census-verified')).toBe('upheld');
  });
  it('reads missing, blank and unverified as none', () => {
    for (const t of [undefined, '', '  ', 'unverified']) expect(v('new', t)).toBe('none');
    expect(v('resolved', '')).toBe('none');
  });
  it('recognises the auditor, carried and docs-sync texts', () => {
    expect(v('still-open', 're-checked by its auditor')).toBe('auditor');
    expect(v('carried-not-run', 'not re-checked')).toBe('carried');
    expect(v('carried-not-run', 'not re-checked — docs-sync unavailable')).toBe('carried');
    for (const t of ['docs-sync: duplicate of F-1', 'docs-sync: verified current', 'left docs scope (docs-sync plan)', 'docs-sync plan removed'])
      expect(v('still-open', t)).toBe('docs-sync');
  });
  it('recognises every tests-sync settle text the census writes as the tests-sync tile, never closed', () => {
    for (const t of ['tests-sync plan removed', 'tests-sync: verified covered', 'tests-sync: no longer in scope', 'tests-sync: duplicate of F-1'])
      expect(v('resolved', t)).toBe('tests-sync');
    expect(verdictOf({ status: 'resolved', verification: 'tests-sync: verified covered' })).not.toBe('closed');
    for (const t of ['docs-sync: verified current', 'left docs scope (docs-sync plan)']) expect(v('resolved', t)).toBe('docs-sync');
  });
  it('tiles the texts the dependencies source settles with as Dependencies', () => {
    for (const t of ['deps: no longer vulnerable or deprecated', 'deps: no direct dependency behind', 'deps: duplicate of F-1']) expect(v('resolved', t)).toBe('deps');
    expect(VERDICT.deps).toEqual({ chip: null, tile: 'Dependencies', tone: 'neutral' });
    expect(v('carried-unchanged', 'not re-checked — deps unavailable')).toBe('carried');
    expect(v('new', 'census-verified')).toBe('census');
  });
  it('keeps a not-re-checked text carried even when it names tests-sync', () => {
    expect(v('carried-unchanged', 'not re-checked — tests-sync unavailable')).toBe('carried');
  });
  it('shows other text on a resolved finding as closed, never refuted', () => {
    expect(v('resolved', 'REFUTED: gone')).toBe('closed');
  });
  it('upholds other text on any other status', () => {
    expect(v('new', 'skeptic UPHELD. The claim holds up in the code.')).toBe('upheld');
  });
  it('words the chip, tile and tone per verdict', () => {
    expect(VERDICT.refuted).toEqual({ chip: '✕ refuted', tile: 'Refuted', tone: 'red' });
    expect(VERDICT.census).toEqual({ chip: 'census-verified', tile: 'Census-verified', tone: 'neutral' });
    expect(VERDICT.none).toEqual({ chip: 'not verified', tile: 'Not verified', tone: 'neutral' });
    expect(VERDICT.auditor).toEqual({ chip: null, tile: 'Re-checked by its auditor', tone: 'neutral' });
    expect(VERDICT.carried).toEqual({ chip: null, tile: 'Not re-checked', tone: 'neutral' });
    expect(VERDICT['docs-sync']).toEqual({ chip: null, tile: 'Docs-sync', tone: 'neutral' });
    expect(VERDICT['tests-sync']).toEqual({ chip: null, tile: 'Tests-sync', tone: 'neutral' });
    expect(VERDICT.closed).toEqual({ chip: null, tile: 'Closed', tone: 'neutral' });
    expect(VERDICT.upheld).toEqual({ chip: '✓ upheld', tile: 'Upheld', tone: 'green' });
  });
});

describe('verificationText', () => {
  const f = (severity: Finding['severity'], verification?: string): Finding => ({ ...finding('F-1', 'new', severity), verification });
  it('words the not-verified cases by severity', () => {
    expect(verificationText(f('Minor', ''))).toBe('Not verified — skeptics check Critical and Important findings only.');
    expect(verificationText(f('Important', undefined))).toBe('Not verified.');
  });
  it('words the census case', () => {
    expect(verificationText(f('Minor', 'census-verified'))).toBe('Measured by the census script, not an LLM claim.');
  });
  it('returns other text trimmed', () => {
    expect(verificationText(f('Important', '  skeptic UPHELD. Holds.  '))).toBe('skeptic UPHELD. Holds.');
  });
});

describe('statusShort and statusLong', () => {
  it('words all seven statuses', () => {
    const cases: [Finding['status'], string, string][] = [
      ['new', 'new', 'new in this run'],
      ['still-open', 're-checked', 'still open · re-checked'],
      ['carried-unchanged', 'carried', 'still open · file unchanged'],
      ['carried-deferred', 'carried', "still open · over this run's read budget"],
      ['carried-not-run', 'carried', 'still open · dimension not run'],
      ['resolved', 'resolved', 'resolved since last audit'],
      ['refuted', 'refuted', 'refuted by skeptic'],
    ];
    for (const [s, short, long] of cases) {
      expect(statusShort(finding('F-1', s))).toBe(short);
      expect(statusLong(finding('F-1', s))).toBe(long);
    }
  });
  it('takes the reason of a carried-not-run finding', () => {
    expect(statusLong({ ...finding('F-1', 'carried-not-run'), reason: 'auditor at line cap' })).toBe('still open · auditor at line cap');
  });
});

describe('dimension filter on the base fixture', () => {
  const run = baseRun();
  it('lists the dimensions with findings in the given order', () => {
    expect(findingDims(run, ['fe-be', 'runtime', 'tests', 'docs', 'bugs', 'security', 'architecture', 'db'])).toEqual([
      'fe-be', 'runtime', 'tests', 'docs', 'bugs', 'security',
    ]);
  });
  it('counts the tabs for one dimension', () => {
    expect(filteredCounts(run, 'fe-be')).toEqual({ new: 1, open: 1, resolved: 1, refuted: 0 });
    expect(filteredCounts(run, null)).toEqual(tabCounts(run));
  });
  it('keeps the unparsed rows only for All', () => {
    const all = filteredRows(run, 'refuted', null);
    expect(all[all.length - 1].kind).toBe('unparsed');
    const sec = filteredRows(run, 'refuted', 'security');
    expect(sec).toHaveLength(1);
    expect(sec.every((r) => r.kind === 'finding')).toBe(true);
  });
});

describe('new versus older code and the coverage stamp', () => {
  const at = (origin?: Finding['origin']): Finding => ({ ...finding('F-1', 'new'), ...(origin ? { origin } : {}) });
  it('counts a tests-stamp finding as a coverage row', () => {
    expect(isCoverageRow({ key: 'tests-stamp' })).toBe(true);
    expect(isCoverageRow({ key: 'tests-sync:server/lib/usage.ts' })).toBe(true);
    expect(isCoverageRow({ key: 'docs-sync:README.md' })).toBe(false);
  });
  it.each([
    ['introduced', 'new · introduced', 'new in this run · introduced since the last audit'],
    ['older', 'new · older code', 'new in this run · in older code'],
    [undefined, 'new', 'new in this run'],
  ] as const)('words a new finding of origin %s', (origin, short, long) => {
    expect(statusShort(at(origin))).toBe(short);
    expect(statusLong(at(origin))).toBe(long);
  });
  it('words the files a grouped finding stands for', () => {
    expect(filesText({ standsFor: 212 })).toBe('212 files');
    expect(filesText({ standsFor: 1 })).toBe('1 file');
    expect(filesText({})).toBeNull();
  });
});
