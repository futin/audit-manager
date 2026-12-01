export type GradeClass = 'gG' | 'gC' | 'gD' | 'gE' | 'gF' | 'gN';

const CLASS_BY_GRADE: Record<string, GradeClass> = { A: 'gG', B: 'gG', C: 'gC', D: 'gD', E: 'gE', F: 'gF' };

/** The chip class for a letter grade; anything that is not A–F (no grade yet) gets the empty chip. */
export function gradeClass(grade: string | null | undefined): GradeClass {
  return (grade && CLASS_BY_GRADE[grade]) || 'gN';
}

export type Band = { letter: string; min: number };

/** The floor band is the one whose `min` is 0 and has a band before it: it reads "below <previous min>". */
const floorOf = (bands: readonly Band[], i: number): number | null => (bands[i].min === 0 && i > 0 ? bands[i - 1].min : null);

/** The one-line scale under the Trends matrix for `GET /api/meta`'s `bands`: `<letter> <min>+` per band, the floor band `<letter> below <previous min>`. */
export function bandScale(bands: readonly Band[]): string {
  return bands
    .map((b, i) => {
      const below = floorOf(bands, i);
      return below === null ? `${b.letter} ${b.min}+` : `${b.letter} below ${below}`;
    })
    .join(' · ');
}

/**
 * The Overview legend's chips: consecutive bands with the same chip class merge into one chip named after the group's last letter. A one-band chip reads
 * `<min>+` (the floor band `below <previous min>`); a merged chip reads `<letter> <min>+` per band, joined by ` · ` (A and B share a chip today).
 */
export function bandLegend(bands: readonly Band[]): { letter: string; label: string }[] {
  const groups: { bands: { band: Band; i: number }[] }[] = [];
  bands.forEach((band, i) => {
    const last = groups[groups.length - 1];
    if (last && gradeClass(last.bands[last.bands.length - 1].band.letter) === gradeClass(band.letter)) last.bands.push({ band, i });
    else groups.push({ bands: [{ band, i }] });
  });
  return groups.map(({ bands: group }) => {
    const solo = group.length === 1;
    const label = group
      .map(({ band, i }) => {
        const below = floorOf(bands, i);
        if (below !== null) return `below ${below}`;
        return solo ? `${band.min}+` : `${band.letter} ${band.min}+`;
      })
      .join(' · ');
    return { letter: group[group.length - 1].band.letter, label };
  });
}
