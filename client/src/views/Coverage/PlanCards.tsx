import { useState } from 'react';
import type { DimensionRow, ShardRow, TraceState } from '../../../../shared/coverage';
import { tokens } from './ReadsSummary';
import { SessionLink } from './SessionLink';
import { count } from './words';

const TRACE: Record<TraceState, string> = {
  complete: 'trace complete',
  missing: 'no transcript',
  unavailable: 'transcript lost',
  parse_failed: 'transcript unreadable',
  not_dispatched: 'not dispatched'
};
const dot = (trace: TraceState) => (trace === 'complete' ? ' g' : trace === 'not_dispatched' ? '' : ' r');
const many = (n: number, one: string, more = `${one}s`) => `${count(n)} ${n === 1 ? one : more}`;
const untraced = (s: ShardRow) => s.trace !== 'complete' && s.trace !== 'not_dispatched';

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

function ShardFacts({ shard, agentsUrl }: { shard: ShardRow; agentsUrl?: string }) {
  // What was not traced is unknown, not zero.
  const seen = (n: number | null, one: string, more?: string) => (n === null || untraced(shard) ? `? ${more ?? `${one}s`}` : many(n, one, more));
  const used = shard.agent?.tokens;
  const others = shard.otherAttempts.length;
  return (
    <div className="rd-shard">
      <div className="rd-row sm">
        <b>
          {shard.dim} · shard {shard.k}
        </b>
        <span className={`pill${dot(shard.trace)}`}>{TRACE[shard.trace]}</span>
        <span className="cv-sp" />
        {shard.agent?.sessionId ? (
          <SessionLink base={agentsUrl} id={shard.agent.sessionId}>
            Agent session ›
          </SessionLink>
        ) : (
          <span className="muted">no agent session</span>
        )}
      </div>
      <div className="rd-kv">
        <Fact value={`${many(shard.assignedFiles, 'file')} · ${many(shard.units, 'unit')}`} label="assigned" />
        <Fact value={shard.dispatchBytes === null ? '–' : `${count(Math.round(shard.dispatchBytes / 1024))} KB`} label="dispatched" />
        <Fact value={seen(shard.uniqueLines, 'line')} label="unique, observed" />
        <Fact value={seen(shard.repeated, 'line')} label="repeated" />
        <Fact value={seen(shard.incidentalLines, 'line')} label="outside its files" />
        <Fact value={seen(shard.missedTargets, 'file')} label="assigned, not read" />
        <Fact value={used ? [used.input, used.cacheRead, used.cacheCreation, used.output].map((n) => (n === null ? '?' : tokens(n))).join(' · ') : 'unknown'} label="tokens: in · cache read · cache write · out" />
        <Fact value={others === 0 ? 'none' : many(others, 'retry', 'retries')} label="other attempts, not counted" />
      </div>
    </div>
  );
}

type CardProps = { row: DimensionRow; picked: boolean; onPick(): void; parentSession: string | null; agentsUrl?: string };

function Card({ row, picked, onPick, parentSession, agentsUrl }: CardProps) {
  const [open, setOpen] = useState<number | null>(null);
  if (row.censusOnly)
    return (
      <article className="pane rd-card" aria-label={row.dim}>
        <b>{row.dim}</b>
        <p className="sm muted">Census only: no auditor reads this dimension here.</p>
      </article>
    );
  const missed = row.shards.reduce((sum, s) => sum + (s.missedTargets ?? 0), 0);
  const without = row.shards.filter(untraced).length;
  const shard = row.shards.find((s) => s.k === open);
  return (
    <article className={`pane rd-card${picked ? ' on' : ''}`} aria-label={row.dim}>
      <div className="rd-row">
        <button type="button" className="cv-link" aria-pressed={picked} onClick={onPick}>
          {row.dim}
        </button>
        <span className="cv-sp" />
        {missed > 0 && <span className="pill a">{count(missed)} not read</span>}
        {without > 0 && <span className="pill r">{count(without)} without trace</span>}
      </div>
      <div className="cv-col">
        <span className="sm">
          {many(row.files, 'file')} · {many(row.units, 'unit')} in {many(row.shards.length, 'shard')}
        </span>
        <span className="bar">
          <i className="bL" style={{ width: `${((row.pickedShare ?? 0) * 100).toFixed(1)}%` }} />
        </span>
        {row.pickedShare === null ? (
          <span className="xs muted" title="Nothing was picked and nothing deferred">
            —
          </span>
        ) : (
          <span className="xs muted">{row.deferred === 0 ? 'all picked, none deferred' : `${Math.round(row.pickedShare * 100)}% picked · ${many(row.deferred, 'file')} deferred`}</span>
        )}
      </div>
      <div className="rd-kv">
        <Fact value={`${without > 0 ? '≥ ' : ''}${many(row.uniqueLines, 'line')}`} label="observed" />
        <Fact value={many(row.ledger.ledgerLines, 'line')} label="ledger credit" />
      </div>
      <div className="rd-row">
        {row.shards.length === 0 ? (
          <span className="xs muted">no shard was planned</span>
        ) : (
          <>
            <span className="xs muted">shards</span>
            {row.shards.map((s) => (
              <button key={s.k} type="button" className={`chip cv-chip${open === s.k ? ' on' : ''}`} aria-expanded={open === s.k} title={TRACE[s.trace]} onClick={() => setOpen(open === s.k ? null : s.k)}>
                <span className={`dot${dot(s.trace)}`} />
                {[s.k, s.trace === 'complete' ? null : TRACE[s.trace], s.otherAttempts.length > 0 ? 'retry' : null].filter((p) => p !== null).join(' · ')}
              </button>
            ))}
          </>
        )}
        <span className="cv-sp" />
        <SessionLink base={agentsUrl} id={parentSession}>
          Session ›
        </SessionLink>
      </div>
      {shard && <ShardFacts shard={shard} agentsUrl={agentsUrl} />}
    </article>
  );
}

type Props = { dimensions: DimensionRow[]; picked?: string; onPick(dim: string): void; parentSession: string | null; agentsUrl?: string };

/** What each dimension was to read beside what it did. A card picks its dimension in the header filters. */
export function PlanCards({ dimensions, picked, onPick, parentSession, agentsUrl }: Props) {
  return (
    <section className="rd-plan" aria-label="Plan and actual">
      <div className="cv-title">
        <span className="cv-pt">Plan and actual</span>
        <span className="sm muted">pick a card to filter the files</span>
      </div>
      <div className="rd-cards">
        {dimensions.map((d) => (
          <Card key={d.dim} row={d} picked={picked === d.dim} onPick={() => onPick(d.dim)} parentSession={parentSession} agentsUrl={agentsUrl} />
        ))}
      </div>
    </section>
  );
}
