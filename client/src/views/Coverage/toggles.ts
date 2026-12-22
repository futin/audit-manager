import type { AgentRow } from '../../../../shared/coverage';
import type { ReadsQuery } from '../../lib/route';

type Agent = Pick<AgentRow, 'role' | 'accepted'>;

/** The header toggle without which the server leaves this agent out of every count: none for an accepted auditor. */
export const toggleFor = (a: Agent): 'attempts' | 'verification' | undefined => (a.role === 'skeptic' ? 'verification' : a.accepted ? undefined : 'attempts');

/** Whether the filters in the address count this agent. */
export const isCounted = (a: Agent, query: ReadsQuery): boolean => {
  const toggle = toggleFor(a);
  return toggle === undefined || query[toggle] === true;
};
