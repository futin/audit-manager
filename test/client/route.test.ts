import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OverviewSortContext, parseRoute, routeHref, useOverviewHref, type Route } from '../../client/src/lib/route';
import { BOARD_SETTING_VALUES } from '../../shared/settings';

describe('route', () => {
  const cases: [string, Route][] = [
    ['#/', { view: 'overview' }],
    ['#/?sort=name', { view: 'overview', sort: 'name' }],
    ['#/settings', { view: 'settings' }],
    ['#/r/row1', { view: 'state', rowId: 'row1' }],
    ['#/r/row1/run', { view: 'run', rowId: 'row1' }],
    ['#/r/row1/run/2026-11-29-audit', { view: 'run', rowId: 'row1', runId: '2026-11-29-audit' }],
    [
      '#/r/row1/run/r1/f/F-20261129T101500-f791402-1',
      { view: 'run', rowId: 'row1', runId: 'r1', findingId: 'F-20261129T101500-f791402-1' }
    ],
    ['#/r/row1/run/r1?dim=fe-be&tab=resolved', { view: 'run', rowId: 'row1', runId: 'r1', dim: 'fe-be', tab: 'resolved' }],
    ['#/r/row1/run/r1/f/F-1?dim=fe-be&tab=open', { view: 'run', rowId: 'row1', runId: 'r1', findingId: 'F-1', dim: 'fe-be', tab: 'open' }],
    ['#/r/row1/trends', { view: 'trends', rowId: 'row1' }],
    ['#/r/row1/trends?range=last10', { view: 'trends', rowId: 'row1', range: { preset: 'last10' } }],
    ['#/r/row1/trends?from=2026-11-12&to=2026-11-29', { view: 'trends', rowId: 'row1', range: { from: '2026-11-12', to: '2026-11-29' } }]
  ];

  it.each(cases)('round-trips %s', (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
    expect(routeHref(route)).toBe(hash);
  });

  it('keeps a finding id intact', () => {
    const route = parseRoute('#/r/a/run/b/f/F-20261129T101500-f791402-1');
    expect(route).toMatchObject({ findingId: 'F-20261129T101500-f791402-1' });
  });

  it('encodes and decodes segments', () => {
    const route: Route = { view: 'run', rowId: 'a/b c', runId: 'x?y' };
    expect(routeHref(route)).toBe('#/r/a%2Fb%20c/run/x%3Fy');
    expect(parseRoute(routeHref(route))).toEqual(route);
  });

  it('opens the State view at #/r/<row> and the newest run at #/r/<row>/run', () => {
    expect(parseRoute('#/r/x')).toEqual({ view: 'state', rowId: 'x' });
    expect(parseRoute('#/r/x/run')).toEqual({ view: 'run', rowId: 'x' });
    expect(routeHref({ view: 'state', rowId: 'x' })).toBe('#/r/x');
    expect(routeHref({ view: 'run', rowId: 'x' })).toBe('#/r/x/run');
    expect(parseRoute('#/r/x/')).toEqual({ view: 'state', rowId: 'x' });
  });

  it('falls back to overview', () => {
    expect(parseRoute('')).toEqual({ view: 'overview' });
    expect(parseRoute('#/r/')).toEqual({ view: 'overview' });
    expect(parseRoute('#/nonsense')).toEqual({ view: 'overview' });
    expect(parseRoute('#/r/%E0%A4%A')).toEqual({ view: 'overview' });
  });

  it('drops an unknown or malformed run filter, and any filter where no run is named', () => {
    expect(parseRoute('#/r/a/run/r1?dim=Bad%20One&tab=closed')).toEqual({ view: 'run', rowId: 'a', runId: 'r1' });
    expect(parseRoute('#/r/a/run/r1/f/F-1?dim=&tab=')).toEqual({ view: 'run', rowId: 'a', runId: 'r1', findingId: 'F-1' });
    expect(parseRoute('#/r/a/run?dim=bugs&tab=open')).toEqual({ view: 'run', rowId: 'a' });
    expect(routeHref({ view: 'run', rowId: 'a', dim: 'bugs', tab: 'open' })).toBe('#/r/a/run');
  });

  it('drops an unknown range', () => {
    expect(parseRoute('#/r/abc/trends?range=bogus')).toEqual({ view: 'trends', rowId: 'abc' });
    expect(parseRoute('#/r/abc/trends?from=2026-11-12')).toEqual({ view: 'trends', rowId: 'abc' });
  });

  it('drops an impossible or reversed custom range, so the Board preset applies instead of a "Bad range."', () => {
    expect(parseRoute('#/r/a/trends?from=2026-13-01&to=2026-12-01')).toEqual({ view: 'trends', rowId: 'a' });
    expect(parseRoute('#/r/a/trends?from=2026-11-01&to=2026-02-30')).toEqual({ view: 'trends', rowId: 'a' });
    expect(parseRoute('#/r/a/trends?from=2026-12-01&to=2026-11-01')).toEqual({ view: 'trends', rowId: 'a' });
    expect(parseRoute('#/r/a/trends?from=2026-11-12&to=2026-11-29')).toEqual({ view: 'trends', rowId: 'a', range: { from: '2026-11-12', to: '2026-11-29' } });
    expect(parseRoute('#/r/a/trends?from=2026-11-12&to=2026-11-12')).toEqual({ view: 'trends', rowId: 'a', range: { from: '2026-11-12', to: '2026-11-12' } });
  });

  it.each([...BOARD_SETTING_VALUES.overviewSort])('round-trips every shared overviewSort value: %s', (sort) => {
    expect(parseRoute(`#/?sort=${sort}`)).toEqual({ view: 'overview', sort });
    expect(routeHref({ view: 'overview', sort })).toBe(`#/?sort=${sort}`);
  });

  it('drops an unknown sort, never a broken route', () => {
    expect(parseRoute('#/?sort=bogus')).toEqual({ view: 'overview' });
    expect(parseRoute('#/?sort=')).toEqual({ view: 'overview' });
    expect(parseRoute('#/')).toEqual({ view: 'overview' });
    expect(routeHref({ view: 'overview' })).toBe('#/');
  });

  it.each([...BOARD_SETTING_VALUES.trendsRange])('round-trips every shared trendsRange value: %s', (preset) => {
    expect(parseRoute(`#/r/a/trends?range=${preset}`)).toEqual({ view: 'trends', rowId: 'a', range: { preset } });
  });
});

describe('useOverviewHref', () => {
  function Probe() {
    return createElement('a', { href: useOverviewHref() });
  }
  it('links to the bare #/ while no sort was picked', () => {
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<a href="#/"></a>');
  });
  it('carries the picked sort as #/?sort=<pick>', () => {
    expect(renderToStaticMarkup(createElement(OverviewSortContext.Provider, { value: 'name' }, createElement(Probe)))).toBe('<a href="#/?sort=name"></a>');
  });
});

describe('coverage and reads routes', () => {
  const KEY = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:405';
  const reads = {
    dim: 'security', shard: 2, confidence: 'both', attempts: true, verification: true, signal: 'overlap', sort: 'repeats', q: 'server/'
  } as const;
  const readsQuery = 'dim=security&shard=2&confidence=both&attempts=1&verification=1&signal=overlap&sort=repeats&q=server%2F';

  it.each<[string, Route]>([
    ['#/r/cad/coverage', { view: 'coverage', rowId: 'cad' }],
    ['#/r/cad/coverage?dim=fe-be&signal=stuck&sort=path&q=a+b%2Fc', { view: 'coverage', rowId: 'cad', dim: 'fe-be', signal: 'stuck', sort: 'path', q: 'a b/c' }],
    ['#/r/cad/coverage/next', { view: 'coverage-next', rowId: 'cad' }],
    ['#/r/cad/coverage/next?bucket=deferred&planDim=bugs', { view: 'coverage-next', rowId: 'cad', bucket: 'deferred', planDim: 'bugs' }],
    ['#/r/cad/coverage/file', { view: 'coverage-file', rowId: 'cad' }],
    [`#/r/cad/coverage/file?v=${encodeURIComponent(KEY)}&line=12&lo=3&hi=40`, { view: 'coverage-file', rowId: 'cad', v: KEY, line: 12, lo: 3, hi: 40 }],
    ['#/r/cad/run/r1/reads', { view: 'reads', rowId: 'cad', runId: 'r1' }],
    [`#/r/cad/run/r1/reads?${readsQuery}`, { view: 'reads', rowId: 'cad', runId: 'r1', ...reads }],
    ['#/r/cad/run/r1/reads?agent=a81', { view: 'reads', rowId: 'cad', runId: 'r1', agent: 'a81' }],
    [`#/r/cad/run/r1/reads/next?${readsQuery}`, { view: 'reads-next', rowId: 'cad', runId: 'r1', ...reads }],
    [`#/r/cad/run/r1/reads/next?${readsQuery}&bucket=skipped&planDim=fe-be`,
      { view: 'reads-next', rowId: 'cad', runId: 'r1', ...reads, bucket: 'skipped', planDim: 'fe-be' }],
    [`#/r/cad/run/r1/reads/file?v=${encodeURIComponent(KEY)}&line=7&lo=1&hi=9&${readsQuery}`,
      { view: 'reads-file', rowId: 'cad', runId: 'r1', v: KEY, line: 7, lo: 1, hi: 9, ...reads }]
  ])('round-trips %s', (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
    expect(routeHref(route)).toBe(hash);
  });

  it('drops unknown and malformed parameters, keeping the rest', () => {
    expect(parseRoute('#/r/cad/coverage?dim=Bad%20One&signal=overlap&sort=newest&q=&nope=1')).toEqual({ view: 'coverage', rowId: 'cad' });
    expect(parseRoute('#/r/cad/coverage?signal=missing_evidence&sort=nope')).toEqual({ view: 'coverage', rowId: 'cad', signal: 'missing_evidence' });
    expect(parseRoute('#/r/cad/coverage/file?v=../etc/passwd&line=0&lo=9&hi=3')).toEqual({ view: 'coverage-file', rowId: 'cad' });
    expect(parseRoute('#/r/cad/coverage/file?line=1.5&lo=2')).toEqual({ view: 'coverage-file', rowId: 'cad', lo: 2 });
    expect(parseRoute('#/r/cad/run/r1/reads?shard=2&confidence=maybe&attempts=0&verification=yes&signal=nope')).toEqual({ view: 'reads', rowId: 'cad', runId: 'r1' });
    // A shard and an agent cannot be selected together; the shard, which needs its dimension, wins.
    expect(parseRoute('#/r/cad/run/r1/reads?dim=db&shard=1&agent=a81')).toEqual({ view: 'reads', rowId: 'cad', runId: 'r1', dim: 'db', shard: 1 });
  });

  it('drops an unknown plan bucket and a malformed plan dimension, and gives neither to the lists', () => {
    // Picked is the page's opening tab, so it is never written and never read.
    expect(parseRoute('#/r/cad/coverage/next?bucket=picked&planDim=Bad%20One&dim=bugs')).toEqual({ view: 'coverage-next', rowId: 'cad' });
    expect(parseRoute('#/r/cad/run/r1/reads/next?bucket=changed&planDim=&dim=bugs')).toEqual({ view: 'reads-next', rowId: 'cad', runId: 'r1', dim: 'bugs' });
    expect(parseRoute('#/r/cad/run/r1/reads?bucket=deferred&planDim=bugs')).toEqual({ view: 'reads', rowId: 'cad', runId: 'r1' });
    expect(parseRoute('#/r/cad/coverage?bucket=deferred&planDim=bugs')).toEqual({ view: 'coverage', rowId: 'cad' });
  });

  it('treats an unknown path under coverage or reads as the overview', () => {
    expect(parseRoute('#/r/cad/coverage/nope')).toEqual({ view: 'overview' });
    expect(parseRoute('#/r/cad/run/r1/reads/nope')).toEqual({ view: 'overview' });
  });
});
