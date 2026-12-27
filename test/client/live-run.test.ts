import { elapsedText, launchTaken } from '../../client/src/views/State/liveRun';
import type { RunView } from '../../shared/types';

const T0 = '2026-12-04T09:00:00.000Z';
const at = (min: number, sec = 0) => Date.parse(T0) + min * 60_000 + sec * 1000;

describe('elapsedText', () => {
  it('reads "<1 min" under one minute', () => {
    expect(elapsedText(T0, null, at(0, 59))).toBe('<1 min');
    expect(elapsedText(T0, null, at(0))).toBe('<1 min');
  });

  it('reads whole minutes, then hours and minutes', () => {
    expect(elapsedText(T0, null, at(24, 30))).toBe('24 min');
    expect(elapsedText(T0, null, at(65))).toBe('1 h 5 min');
    expect(elapsedText(T0, null, at(120))).toBe('2 h');
  });

  it('stops at `to` for an ended box, whatever the clock says', () => {
    expect(elapsedText(T0, new Date(at(65)).toISOString(), at(500))).toBe('1 h 5 min');
  });

  it('is null without a start, or with a date it cannot parse', () => {
    expect(elapsedText(null, null, at(5))).toBeNull();
    expect(elapsedText('not a date', null, at(5))).toBeNull();
    expect(elapsedText(T0, 'yesterday-ish', at(5))).toBeNull();
  });
});

describe('launchTaken', () => {
  /** A run view with a live run on each of `dims`; `live` alone is a live whole-repo run, which claims no dimension by name here. */
  const view = (dims: string[] = [], live = dims.length > 0): RunView => ({
    live,
    repo: null,
    dims: {},
    allowAutoMerge: null,
    busy: { repo: live ? 'a run is live' : null, dims: Object.fromEntries(dims.map((d) => [d, `${d} is running`])), several: null }
  });

  it.each<[string, string[] | null, RunView | null | undefined, RunView, boolean]>([
    ['no view before (null), the dimension busy now', ['tests'], null, view(['tests']), false],
    ['no view before (undefined), the dimension busy now', ['tests'], undefined, view(['tests']), false],
    ['no view before (null), whole repo, live now', null, null, view([], true), false],
    ['no view before (undefined), whole repo, live now', null, undefined, view([], true), false],
    ['whole repo: live now, not before', null, view(), view([], true), true],
    ['whole repo: live before and now', null, view([], true), view([], true), false],
    ['whole repo: live in neither', null, view(), view(), false],
    ['one dimension: free before, busy now', ['tests'], view(), view(['tests']), true],
    ['one dimension: busy before and now', ['tests'], view(['tests']), view(['tests']), false],
    ['one dimension: only another one is busy now', ['tests'], view(), view(['docs']), false],
    ['one dimension: another was busy before, both are now', ['tests'], view(['docs']), view(['docs', 'tests']), true],
    ['two dimensions: both turned busy', ['security', 'architecture'], view(), view(['security', 'architecture']), true],
    ['two dimensions: only one turned busy', ['security', 'architecture'], view(), view(['security']), false],
    ['two dimensions: both busy now, one of them before', ['security', 'architecture'], view(['security']), view(['security', 'architecture']), false]
  ])('%s', (_n, claim, before, after, want) => {
    expect(launchTaken(claim, before, after)).toBe(want);
  });
});
