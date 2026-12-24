import type { AgentRow, DimensionRow } from '../../../../shared/coverage';
import { routeHref, type ReadsQuery } from '../../lib/route';
import { isCounted, toggleFor } from './toggles';

type Props = {
  rowId: string;
  runId: string;
  query: ReadsQuery;
  /** Every dimension of the run, whatever the filters keep. */
  dimensions: DimensionRow[];
  /** The run's verification agents, which belong to no dimension or shard. */
  verificationAgents: AgentRow[];
  go(patch: ReadsQuery): void;
};

/** The header filters of one audit's page: they narrow the totals, the cards and the files alike. */
export function ReadsFilters({ rowId, runId, query, dimensions, verificationAgents, go }: Props) {
  const { dim, shard, agent, confidence = 'observed', attempts, verification } = query;
  const picked = agent !== undefined ? `agent:${agent}` : shard !== undefined ? `shard:${dim}:${shard}` : '';
  const shards = dimensions.flatMap((d) => d.shards);
  const agents = [
    ...shards.flatMap((s) => [s.agent, ...s.otherAttempts].flatMap((a) => (a ? [{ ...a, name: `${s.dim} · shard ${s.k} · attempt ${a.attempt}` }] : []))),
    ...verificationAgents.map((a, i) => ({ ...a, name: `verification agent ${i + 1}` }))
  ];
  const label = (a: (typeof agents)[number]) => `${a.name}${isCounted(a, query) ? '' : ', not counted'}`;
  // The box cuts a long label, so the picked one is its title too.
  const named = agents.find((a) => a.agentId === agent);
  const title = agent !== undefined ? (named ? label(named) : agent) : shard !== undefined ? `${dim} · shard ${shard}` : undefined;
  const dims = dimensions.filter((d) => !d.censusOnly).map((d) => d.dim);
  // What the address names is on offer even before the cards are in, or the box would show “all”.
  if (dim !== undefined && !dims.includes(dim)) dims.push(dim);

  // Turning a toggle off drops a pick that only it counted.
  const toggle = (name: 'attempts' | 'verification', on: boolean) => {
    const chosen = agents.find((a) => a.agentId === agent);
    const dropped = !on && chosen !== undefined && toggleFor(chosen) === name;
    go({ [name]: on || undefined, ...(dropped && { agent: undefined }) });
  };

  const pick = (value: string) => {
    const [kind, ...rest] = value.split(':');
    if (kind === 'shard') go({ dim: rest[0], shard: Number(rest[1]), agent: undefined });
    // A shard or a dimension picked before would leave another dimension's agent with nothing.
    else if (kind === 'agent') {
      const id = value.slice('agent:'.length);
      const a = agents.find((x) => x.agentId === id);
      // An agent the toggles leave out would count as nothing read, so picking it counts its kind.
      const toggle = a && toggleFor(a);
      go({ dim: undefined, shard: undefined, agent: id, ...(toggle && { [toggle]: true }) });
    }
    else go({ shard: undefined, agent: undefined });
  };

  return (
    <div className="rd-filters">
      <a className="chip cv-chip" href={routeHref({ view: 'run', rowId, runId })}>
        ‹ Run
      </a>
      <label className={`chip cv-chip${dim ? ' on' : ''}`}>
        <span className="muted">Dimension</span>
        <select aria-label="Dimension" value={dim ?? ''} onChange={(e) => go({ dim: e.target.value || undefined, shard: undefined, agent: undefined })}>
          <option value="">all</option>
          {dims.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </label>
      <label className={`chip cv-chip${picked ? ' on' : ''}`}>
        <span className="muted">Shard / agent</span>
        <select aria-label="Shard / agent" title={title} value={picked} onChange={(e) => pick(e.target.value)}>
          <option value="">all</option>
          <optgroup label="Shards">
            {shards.map((s) => (
              <option key={`${s.dim}:${s.k}`} value={`shard:${s.dim}:${s.k}`}>
                {s.dim} · shard {s.k}
              </option>
            ))}
            {shard !== undefined && !shards.some((s) => s.dim === dim && s.k === shard) && (
              <option value={picked}>
                {dim} · shard {shard}
              </option>
            )}
          </optgroup>
          <optgroup label="Agents">
            {agents.map((a) => (
              <option key={a.agentId} value={`agent:${a.agentId}`}>
                {label(a)}
              </option>
            ))}
            {agent !== undefined && !agents.some((a) => a.agentId === agent) && <option value={`agent:${agent}`}>{agent}</option>}
          </optgroup>
        </select>
      </label>
      <label className={`chip cv-chip${confidence === 'both' ? ' on' : ''}`}>
        <span className="muted">Reads</span>
        <select aria-label="Reads" value={confidence} onChange={(e) => go({ confidence: e.target.value === 'both' ? 'both' : undefined })}>
          <option value="observed">observed</option>
          <option value="both">both</option>
        </select>
      </label>
      <label className={`chip cv-chip rd-check${attempts ? ' on' : ''}`}>
        <input type="checkbox" checked={attempts === true} onChange={(e) => toggle('attempts', e.target.checked)} />
        + retries
      </label>
      <label className={`chip cv-chip rd-check${verification ? ' on' : ''}`}>
        <input type="checkbox" checked={verification === true} onChange={(e) => toggle('verification', e.target.checked)} />
        + verification
      </label>
      <span className="cv-sp" />
      <a className="cv-link sm" href={routeHref({ ...query, view: 'reads-next', rowId, runId })}>
        What it planned next ›
      </a>
    </div>
  );
}
