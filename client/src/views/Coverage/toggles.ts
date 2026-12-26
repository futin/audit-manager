import type { AgentRow, DimensionRow } from '../../../../shared/coverage';
import type { ReadsQuery } from '../../lib/route';

export type ShardAgent = AgentRow & { name: string };

/**
 * The auditors on the shard cards, each once. A paired one is on two cards: it is named with both shards, and counts as accepted when either half is, as the
 * server counts it.
 */
export function shardAgents(dimensions: DimensionRow[]): ShardAgent[] {
  const byId = new Map<string, ShardAgent>();
  for (const { dim, k, agent, otherAttempts } of dimensions.flatMap((d) => d.shards)) {
    for (const a of agent ? [agent, ...otherAttempts] : otherAttempts) {
      const known = byId.get(a.agentId);
      if (known) {
        if (a.accepted) byId.set(a.agentId, { ...known, accepted: true });
        continue;
      }
      const shards = [{ dim, k }, ...(a.pairedWith ? [a.pairedWith] : [])].map((s) => `${s.dim} · shard ${s.k}`);
      byId.set(a.agentId, { ...a, name: `${shards.join(' + ')} · attempt ${a.attempt}` });
    }
  }
  return [...byId.values()];
}

type Agent = Pick<AgentRow, 'role' | 'accepted'>;

/** The header toggle without which the server leaves this agent out of every count: none for an accepted auditor. */
export const toggleFor = (a: Agent): 'attempts' | 'verification' | undefined => (a.role === 'skeptic' ? 'verification' : a.accepted ? undefined : 'attempts');

/** Whether the filters in the address count this agent. */
export const isCounted = (a: Agent, query: ReadsQuery): boolean => {
  const toggle = toggleFor(a);
  return toggle === undefined || query[toggle] === true;
};
