import type { CoverageFile, CoverageFilters, FileEvent, LedgerHistoryEntry } from '../../../shared/coverage';
import { gapsOf, pageOf } from './files';
import { bands, frame, readerLabel, unknownBands } from './metrics';
import { eligible, type Ingested, select } from './selection';
import { type FileRow, groupBy, isAttemptOnly, isConfirmed, type SelectedFacts, shardOf, versionKey } from './signals';

/**
 * One file version of audit-observability spec §6.4: every band with its readers, unpaged, beside a page of the calls behind them and of the file's
 * ledger history. The facts may hold only the rows about this file's path.
 */

/** `e` and `fileId` are the version key. `lo` and `hi` keep the events whose lines intersect them. */
export type FilePageQuery = { e: string; fileId: number; offset: number; limit: number; lo?: number; hi?: number };

type Holder = { run: Ingested; file: FileRow };

/** The agents' calls naming the file: one event per counted fragment, and one without lines for a call that counted none. */
function eventsOf({ run, file }: Holder, filters: CoverageFilters): FileEvent[] {
  const rows = run.evidence;
  const id = file.file_id;
  const calls = new Map(rows.events.map((ev) => [`${ev.agent_id}\0${ev.tool_id}`, ev]));
  const spans = groupBy(rows.spans.filter((s) => s.file_id === id), (s) => `${s.agent_id}\0${s.tool_id}`);
  const named = new Set([...rows.event_files.filter((f) => f.file_id === id).map((f) => `${f.agent_id}\0${f.tool_id}`), ...spans.keys()]);
  const assigned = new Set(rows.assignments.filter((a) => a.phase === 'actual' && a.file_id === id).map((a) => `${a.dim}\0${a.k}`));
  const reasons = new Map(rows.decisions.filter((d) => d.phase === 'actual' && d.file_id === id).map((d) => [d.dim, d.initial_reason ?? null]));

  return rows.agents
    .filter((a) => eligible(a, filters))
    .flatMap((agent) => {
      const at = {
        runId: run.runId, agentId: agent.agent_id, reader: readerLabel(agent), role: agent.role, dim: agent.dim,
        shard: agent.role === 'skeptic' || agent.dim === null ? agent.k : shardOf(agent), attempt: agent.attempt,
        // A skeptic is given findings to check, never files.
        reason: agent.role === 'auditor' && assigned.has(`${agent.dim}\0${shardOf(agent)}`) ? (reasons.get(agent.dim!) ?? null) : null,
      };
      return [...named]
        .filter((key) => key.startsWith(`${agent.agent_id}\0`))
        .map((key) => calls.get(key)!)
        .sort((a, b) => a.ordinal - b.ordinal)
        .flatMap((ev): FileEvent[] => {
          const call = { ...at, toolId: ev.tool_id, toolKind: ev.tool_kind, outcome: ev.outcome, timestamp: ev.timestamp ?? null };
          const found = isAttemptOnly(ev) ? [] : (spans.get(`${agent.agent_id}\0${ev.tool_id}`) ?? []);
          const bare = [{ ...call, confidence: null, lo: null, hi: null }];
          if (found.length === 0) return bare;
          const shown = found.filter((s) => s.confidence === 'observed' || filters.confidence === 'both');
          // A span wholly beyond the end of the file counts no line, as in the selection.
          const counted = shown
            .map((s) => ({ ...call, confidence: s.confidence, lo: s.lo, hi: Math.min(s.hi, file.lines ?? s.hi) }))
            .filter((s) => s.lo <= s.hi);
          return counted.length > 0 || shown.length === 0 ? counted : bare;
        });
    });
}

const historyOf = ({ run }: Holder, path: string, dim: string | undefined): LedgerHistoryEntry[] => {
  const ids = new Set(run.evidence.files.filter((f) => f.path === path).map((f) => f.file_id));
  return run.evidence.decisions
    .filter((d) => d.phase === 'actual' && ids.has(d.file_id) && (dim === undefined || d.dim === dim))
    .map((d) => ({
      runId: run.runId, dim: d.dim, reason: d.initial_reason ?? null, cause: d.cause ?? null, bucket: d.bucket ?? null, priorKind: d.prior_kind ?? null,
      priorRun: d.prior_run ?? null, priorVersion: d.prior_version ?? null, resultingKind: d.resulting_kind ?? null, resultingRun: d.resulting_run ?? null,
      ledgerLines: d.ledger_lines ?? null, expectedDisposition: d.expected_disposition ?? null, exception: d.exception_code ?? null,
    }));
};

/** Null when no selected run with evidence has that id, or it holds no such file. */
export function fileDetail(facts: SelectedFacts, filters: CoverageFilters, query: FilePageQuery): CoverageFile | null {
  const { ingested, anchor, comparable, missing, status, code } = frame(facts, filters);
  const own = ingested.find((r) => r.evidence.run.e === query.e);
  const file = own?.evidence.files.find((f) => f.file_id === query.fileId);
  if (!own || !file) return null;

  const confirmed = isConfirmed(file);
  // An unconfirmed version is its own run's alone; a confirmed one is every run's that holds these bytes.
  const holders: Holder[] = !comparable
    ? []
    : !confirmed
      ? [{ run: own, file }]
      : ingested.flatMap((run) => {
          const found = run.evidence.files.find((f) => isConfirmed(f) && versionKey(f) === versionKey(file));
          return found ? [{ run, file: found }] : [];
        });
  // Whatever versions are listed, the reads of this one are the same.
  const selection = select(holders.map((h) => h.run), anchor, { ...filters, versions: 'all' });
  const local = `${query.e} ${query.fileId}`;
  const entry = confirmed
    ? (selection.scope.get(versionKey(file)) ?? selection.outside.get(versionKey(file)))
    : (selection.uncertain.get(local) ?? selection.outside.get(local));

  const readers = new Map(holders.flatMap(({ run }) => run.evidence.agents.map((a) => [`${run.evidence.run.e} ${a.agent_id}`, readerLabel(a)])));
  const list = bands(
    holders.length ? (file.lines ?? 0) : 0,
    (entry?.fragments ?? []).map((f) => ({ lo: f.lo, hi: f.hi, reader: readers.get(f.agent)!, run: f.run, confidence: f.confidence })),
  );
  const gaps = holders.map((h) => ({ ...h, found: gapsOf(h.run.evidence, filters) }));
  const missingShards = gaps.flatMap(({ run, file: f, found }) => found.shards(f.file_id).map((s) => ({ runId: run.runId, ...s })));
  const partial = !comparable || missing.length > 0 || gaps.some(({ file: f, found }) => found.has(f.file_id));

  const ranged = query.lo !== undefined || query.hi !== undefined;
  const events = holders
    .flatMap((h) => eventsOf(h, filters))
    .filter((ev) => !ranged || (ev.lo !== null && ev.hi! >= (query.lo ?? 1) && ev.lo <= (query.hi ?? Infinity)));
  const history = comparable ? ingested.flatMap((run) => historyOf({ run, file }, file.path, filters.dim)) : [];

  return {
    status, code, fileKey: `${query.e}:${query.fileId}`, path: file.path, version: confirmed ? file.byte_sha256 : null, lines: file.lines,
    evidence: { state: !confirmed ? 'uncertain' : partial ? 'partial' : 'complete', missingShards, missingRuns: missing },
    bands: partial ? unknownBands(list) : list,
    events: pageOf(events, query),
    history: pageOf(history, query),
  };
}
