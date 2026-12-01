import { gradeClass } from '../../client/src/lib/grades';

describe('gradeClass', () => {
  it.each([
    ['A', 'gG'],
    ['B', 'gG'],
    ['C', 'gC'],
    ['D', 'gD'],
    ['E', 'gE'],
    ['F', 'gF'],
    [null, 'gN'],
    [undefined, 'gN'],
    ['Z', 'gN'],
  ])('maps %s to %s', (grade, cls) => {
    expect(gradeClass(grade)).toBe(cls);
  });
});
