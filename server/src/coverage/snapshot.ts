import { createHash } from 'node:crypto';
import type { RunFacts } from './signals';

/**
 * Names the evidence an answer was computed from: the same while the selected runs, their states and their stored revisions are. What was asked of that
 * evidence (filters, sort, page) is no part of it, so every page of a list has the same one.
 */
export function snapshotOf(runs: RunFacts[]): string {
  const facts = runs.map((r) =>
    r.state === 'ingested' ? [r.evidence.run.e, r.evidence.run.revision] : [...(r.runId === null ? [r.round ?? null, r.file ?? null] : [r.runId]), r.state],
  );
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 16);
}
