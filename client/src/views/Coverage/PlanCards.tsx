import { useState } from 'react';
import type { DimensionRow, ShardRow, TraceState } from '../../../../shared/coverage';
import type { ReadsQuery } from '../../lib/route';
import { tokens } from './ReadsSummary';
import { SessionLink } from './SessionLink';
import { isCounted } from './toggles';
import { atLeast, count } from './words';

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

function Fact({ value, label, warn }: { value: string; label: string; warn?: boolean }) {
  return (
    <div>
      <b className={warn ? 'warn' : undefined}>{value}</b>
      <span>{label}</span>
    </div>
  );
}

const retriesOf = (s: ShardRow) => s.otherAttempts.filter((a) => a.role !== 'skeptic');

/** A shard's agents beside the one whose facts are shown: how many of each kind, and whether the figures above include them. */
function otherAttempts(shard: ShardRow, query: ReadsQuery): { value: string; label: string } {
  const retries = retriesOf(shard);
  const checks = shard.otherAttempts.filter((a) => a.role === 'skeptic');
  const kinds = [
    { name: 'retries', list: retries, words: many(retries.length, 'retry', 'retries') },
    { name: 'verification', list: checks, words: many(checks.length, 'verification agent') }
  ].filter((k) => k.list.length > 0);
  if (kinds.length === 0) return { value: 'none', label: query.attempts || query.verification ? 'other attempts' : 'other attempts, not counted' };
  const out = kinds.filter((k) => !k.list.every((a) => isCounted(a, query)));
  const state = out.length === 0 ? 'counted' : out.length === kinds.length ? 'not counted' : `${out[0].name} not counted`;
  return { value: kinds.map((k) => k.words).join(' · '), label: `other attempts, ${state}` };
}

function ShardFacts({ shard, query, agentsUrl }: { shard: ShardRow; query: ReadsQuery; agentsUrl?: string }) {
  // What was not traced is unknown, not zero.
  const seen = (n: number | null, one: string, more?: string) => (n === null || untraced(shard) ? `? ${more ?? `${one}s`}` : many(n, one, more));
  const used = shard.agent?.tokens;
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
        <Fact value={seen(shard.missedTargets, 'file')} label="assigned, not read" warn={(shard.missedTargets ?? 0) > 0} />
        <Fact value={used ? [used.input, used.cacheRead, used.cacheCreation, used.output].map((n) => (n === null ? '?' : tokens(n))).join(' · ') : 'unknown'} label="tokens: in · cache read · cache write · out" />
        <Fact {...otherAttempts(shard, query)} />
      </div>
    </div>
  );
}

/** What every card is drawn with: the filters in the address, the unfiltered answer's lower bound and where its sessions open. */
type Shared = { query: ReadsQuery; lowerBound: boolean; parentSession: string | null; agentsUrl?: string };
type CardProps = Shared & { row: DimensionRow; picked: boolean; onPick(): void };

function Card({ row, query, lowerBound, picked, onPick, parentSession, agentsUrl }: CardProps) {
  const [open, setOpen] = useState<number | null>(null);
  if (row.censusOnly)
    return (
      <article className="pane rd-card census" aria-label={row.dim}>
        <b>{row.dim}</b>
        <p className="sm muted">Census only: no auditor reads this dimension here.</p>
      </article>
    );
  const missed = row.shards.reduce((sum, s) => sum + (s.missedTargets ?? 0), 0);
  const without = row.shards.filter(untraced).length;
  const shard = row.shards.find((s) => s.k === open);
  // Nothing to read and no shard: the count is exact, and there is no session to look into.
  const nothing = row.shards.length === 0 && row.files === 0;
  // Dispatched with files but no shard rows, a dimension has no trace to check: in a run with transcripts missing, its count may be short.
  const atLeastSome = without > 0 || (lowerBound && !nothing && row.shards.length === 0 && row.dispatchState === 'dispatched');
  return (
    <article className={`pane rd-card${picked ? ' on' : ''}${shard ? ' wide' : ''}`} aria-label={row.dim}>
      <div className="rd-row">
        <button type="button" className="cv-link" aria-pressed={picked} onClick={onPick}>
          {row.dim}
        </button>
        <span className="cv-sp" />
        {without > 0 && <span className="pill r">{count(without)} without trace</span>}
        {missed > 0 && <span className="pill a">{count(missed)} not read</span>}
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
        <Fact value={`${atLeast(atLeastSome)}${many(row.uniqueLines, 'line')}`} label="observed" />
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
                {[s.k, s.trace === 'complete' ? null : TRACE[s.trace], retriesOf(s).length > 0 ? 'retry' : null].filter((p) => p !== null).join(' · ')}
              </button>
            ))}
          </>
        )}
        <span className="cv-sp" />
        {!nothing && (
          <SessionLink base={agentsUrl} id={parentSession}>
            Session ›
          </SessionLink>
        )}
      </div>
      {shard && <ShardFacts shard={shard} query={query} agentsUrl={agentsUrl} />}
    </article>
  );
}

type Props = Shared & { dimensions: DimensionRow[]; picked?: string; onPick(dim: string): void };

/** What each dimension was to read beside what it did. A card picks its dimension in the header filters. */
export function PlanCards({ dimensions, picked, onPick, ...shared }: Props) {
  return (
    <section className="rd-plan" aria-label="Plan and actual">
      <div className="cv-title">
        <span className="cv-pt">Plan and actual</span>
        <span className="sm muted">pick a card to filter the files</span>
      </div>
      <div className="rd-cards">
        {dimensions.map((d) => (
          <Card key={d.dim} row={d} picked={picked === d.dim} onPick={() => onPick(d.dim)} {...shared} />
        ))}
      </div>
    </section>
  );
}
