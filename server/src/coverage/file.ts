import type { CoverageFile, CoverageFilters, FileEvent } from '../../../shared/coverage';
import { gapsOf, pageOf } from './files';
import { bands, frame, readerLabel, unknownBands } from './metrics';
import { eligibleSlots, type Ingested, select } from './selection';
import { type FileRow, groupBy, isAttemptOnly, isConfirmed, readCounts, type SelectedFacts, slot, versionKey } from './signals';
import { snapshotOf } from './snapshot';

/**
 * One file version of audit-observability spec §6.4: every band with its readers, unpaged, beside a page of the calls behind them. The facts may hold only the
 * rows about this file's path.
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
  const assigned = new Set(rows.assignments.filter((a) => a.phase === 'actual' && a.file_id === id).map((a) => slot(a.dim, a.k)));
  const reasons = new Map(rows.decisions.filter((d) => d.phase === 'actual' && d.file_id === id).map((d) => [d.dim, d.initial_reason ?? null]));
  const counts = readCounts(rows);

  return rows.agents
    .flatMap((agent) => {
      // Of a pair's shards the one the file was assigned to, else the first: a call is one event, whatever it was read for.
      const slots = eligibleSlots(agent, filters).filter((s) => counts(agent, s, id));
      if (slots.length === 0) return [];
      const own = slots.find((s) => assigned.has(slot(s.dim, s.k))) ?? slots[0];
      const at = {
        runId: run.runId, agentId: agent.agent_id, reader: readerLabel(agent), role: agent.role, dim: own.dim,
        shard: agent.role === 'skeptic' || own.dim === null ? agent.k : own.k, attempt: agent.attempt,
        // A skeptic is given findings to check, never files.
        reason: agent.role === 'auditor' && assigned.has(slot(own.dim, own.k)) ? (reasons.get(own.dim!) ?? null) : null,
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

  return {
    status, code, snapshot: snapshotOf(facts.runs), fileKey: `${query.e}:${query.fileId}`, path: file.path, commit: own.evidence.run.commit_sha,
    version: confirmed ? file.byte_sha256 : null, lines: file.lines,
    evidence: { state: !confirmed ? 'uncertain' : partial ? 'partial' : 'complete', missingShards, missingRuns: missing },
    bands: partial ? unknownBands(list) : list,
    events: pageOf(events, query),
  };
}
