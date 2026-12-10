import { busyOf, dismissText, severalHolder, type Holder } from '../../server/src/launches/run-busy';
import { loadSkill, type Skill } from '../../server/src/skill/skill';

const DIMENSIONS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const ALL = DIMENSIONS.filter((d) => d !== 'db');

let skill: Skill;
beforeAll(async () => {
  skill = await loadSkill();
});

const h = (what: string, dims: string[]): Holder => ({ what, dims });
const busy = (live: boolean, holders: Holder[], applicable: readonly string[] = DIMENSIONS) =>
  busyOf({ live, holders, dimensions: DIMENSIONS, applicable, perDim: (b, dims) => skill.launch.oneRunPerDimension(b, dims) });

describe('busyOf', () => {
  it('nothing live: all empty', () => {
    expect(busy(false, [])).toEqual({ repo: null, dims: {}, several: null });
  });

  it('not live while a holder exists (gate and view disagree): all empty', () => {
    expect(busy(false, [h('docs', ['docs'])])).toEqual({ repo: null, dims: {}, several: null });
  });

  it('live with no holders: "A run"', () => {
    expect(busy(true, [])).toEqual({ repo: 'A run is running on this repo: a whole-repo run waits until nothing runs', dims: {}, several: null });
  });

  it('two holders: repo names both in holder order, dims in dimension order', () => {
    const b = busy(true, [h('docs', ['docs']), h('tests', ['tests'])]);
    expect(b.repo).toBe('docs, tests are running on this repo: a whole-repo run waits until nothing runs');
    expect(b.dims.tests).toBe('tests is running on this repo: one run per dimension (tests)');
    expect(b.dims.docs).toBe('docs is running on this repo: one run per dimension (docs)');
    expect(Object.keys(b.dims)).toEqual(['tests', 'docs']);
    expect(b.several).toBeNull();
  });

  it('one holder: "is"', () => {
    expect(busy(true, [h('docs', ['docs'])]).repo).toBe('docs is running on this repo: a whole-repo run waits until nothing runs');
  });

  it('a multi-dimension holder: its dimensions name it, others name only their own holder, several names it', () => {
    const b = busy(true, [h('tests', ['tests']), h('An audit of 2 dimensions', ['fe-be', 'bugs'])]);
    expect(b.dims['fe-be']).toBe('An audit of 2 dimensions is running on this repo: one run per dimension (fe-be)');
    expect(b.dims.tests).toBe('tests is running on this repo: one run per dimension (tests)');
    expect(b.several).toBe('An audit of 2 dimensions is running on this repo: one audit of several dimensions at a time');
  });

  it('a whole-repo holder: only applicable dimensions get an entry', () => {
    const b = busy(true, [h('An audit of the whole repo', DIMENSIONS)], ALL);
    expect(Object.keys(b.dims)).toHaveLength(7);
    expect(b.dims.db).toBeUndefined();
    expect(b.several).toBe('An audit of the whole repo is running on this repo: one audit of several dimensions at a time');
  });

  it('two holders on one dimension are both named', () => {
    expect(busy(true, [h('docs', ['docs']), h('docs', ['docs'])]).dims.docs).toBe('docs, docs are running on this repo: one run per dimension (docs)');
  });
});

describe('severalHolder and dismissText', () => {
  it('severalHolder is the first multi-dimension holder', () => {
    const first = h('A', ['docs', 'tests']);
    expect(severalHolder([h('x', ['docs']), first, h('B', ['bugs', 'fe-be'])])).toBe(first);
    expect(severalHolder([h('x', ['docs'])])).toBeNull();
  });

  it('dismissText', () => {
    expect(dismissText('tests')).toBe('tests is still running: only a run that has stopped can be dismissed');
  });
});
