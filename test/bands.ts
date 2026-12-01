import type { Meta } from '../shared/types';

/** Today's grade bands as `GET /api/meta` serves them (`skills/audit/grade.mjs` `BANDS`); one copy for every client test's `Meta`. */
export const BANDS: Meta['bands'] = [
  { letter: 'A', min: 90 },
  { letter: 'B', min: 75 },
  { letter: 'C', min: 60 },
  { letter: 'D', min: 45 },
  { letter: 'E', min: 30 },
  { letter: 'F', min: 0 }
];
