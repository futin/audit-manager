import { bandLegend, gradeClass } from '../../client/src/lib/grades';
import { BANDS } from '../bands';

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

const withMin = (letter: string, min: number) => BANDS.map((b) => (b.letter === letter ? { ...b, min } : b));

describe('bandLegend', () => {
  it("merges A and B and renders today's chips", () => {
    expect(bandLegend(BANDS)).toEqual([
      { letter: 'B', label: 'A 90+ · B 75+' },
      { letter: 'C', label: '60+' },
      { letter: 'D', label: '45+' },
      { letter: 'E', label: '30+' },
      { letter: 'F', label: 'below 30' },
    ]);
  });
  it('follows a moved top edge', () => {
    expect(bandLegend(withMin('A', 85))[0]).toEqual({ letter: 'B', label: 'A 85+ · B 75+' });
  });
  it('follows a moved floor edge', () => {
    expect(bandLegend(withMin('E', 25)).slice(-2)).toEqual([
      { letter: 'E', label: '25+' },
      { letter: 'F', label: 'below 25' },
    ]);
  });
  it('a lone floor band is "<min>+"', () => {
    expect(bandLegend([{ letter: 'F', min: 0 }])).toEqual([{ letter: 'F', label: '0+' }]);
  });
  it('an empty list is empty', () => {
    expect(bandLegend([])).toEqual([]);
  });
});
