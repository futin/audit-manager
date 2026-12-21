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
