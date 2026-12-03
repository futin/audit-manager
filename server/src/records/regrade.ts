import type { Run } from '../../../shared/types';
import type { Skill } from '../skill/skill';

/**
 * Scores a record the skill never scored, in memory: a thin call to the skill's `state.regradeRun`, the one place the rule lives. A record that carries
 * scores is returned as is; anything else is regraded whole, and `regraded.printed` keeps the letter the record itself printed. Pure.
 */
export function regrade(run: Run, skill: Pick<Skill, 'state'>): { run: Run; regraded?: { printed: string | null } } {
  return skill.state.regradeRun(run);
}
