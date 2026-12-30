import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { retain } from '../server/src/coverage/retention';
import type { Sql } from '../server/src/db/sql';
import { loadSkill, REPO_ROOT } from '../server/src/skill/skill';

/** What the coverage suites seed with: packages staged by the host's real `stagePackage`, for the real ingester to apply. */
export type StageModule = {
  projectKey(repo: string, scope: string): string;
  stagePackage(home: string, pkg: { kind: string; name: string; projectKey: string; scope: string; facts: unknown }): 'staged' | 'unchanged';
};

export async function loadStage(): Promise<StageModule> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<StageModule>;
  return importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/evidence-package.mjs')).href);
}

export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const COMMIT = 'abc123';

export type Batch = Record<string, Record<string, unknown>[]>;

/**
 * One deep run of the `bugs` dimension: `src/a.js` (10 lines, read whole by the accepted auditor) and `src/b.js` (20 lines, assigned, never read), so a
 * summary of it has U = 10 of L = 30 and one assigned file without a read.
 */
export function batch(e: string, runId: string, run: Record<string, unknown> = {}): Batch {
  return {
    runs: [{ e, run_id: runId, scope: '.', commit_sha: COMMIT, preview_status: 'available', parent_session: 'parent-1', ...run }],
    files: [['src/a.js', 10], ['src/b.js', 20]].map(([path, lines], i) => ({
      file_id: i + 1, path, lines, version: `v${i + 1}`, byte_sha256: String(i + 1).repeat(64), inventory_state: 'scoped', version_state: 'confirmed',
    })),
    dimensions: [{ phase: 'actual', dim: 'bugs', mode: 'full' }],
    decisions: [1, 2].map((file_id) => ({ phase: 'actual', dim: 'bugs', file_id, bucket: 'unread', budget_units: 10 })),
    shards: [{ phase: 'actual', dim: 'bugs', k: 1, dispatch_bytes: 100 }],
    assignments: [1, 2].map((file_id) => ({ phase: 'actual', dim: 'bugs', k: 1, file_id, position: file_id })),
    agents: [
      {
        agent_id: 'agent-1', role: 'auditor', dim: 'bugs', k: 1, attempt: 1, accepted: true, status: 'captured',
        input_tokens: 3_000_000_000, cache_read: 1, cache_creation: 2, output_tokens: 3,
      },
    ],
    events: [{ agent_id: 'agent-1', tool_id: 't1', ordinal: 1, tool_kind: 'Read', outcome: 'ok', timestamp: '2026-12-01T09:31:00.000Z' }],
    event_files: [{ agent_id: 'agent-1', tool_id: 't1', file_id: 1, kind: 'read' }],
    spans: [{ agent_id: 'agent-1', tool_id: 't1', fragment: 1, file_id: 1, lo: 1, hi: 10, confidence: 'observed' }],
    issues: [],
  };
}

/** Removes the evidence of one stored run as the retention pass does, its repo long gone from the board; the other runs keep theirs. */
export async function removeEvidence(sql: Sql, e: string, at: string): Promise<void> {
  await sql.query("UPDATE evidence.runs SET unregistered_since = '2020-01-01' WHERE e = $1", [e]);
  const { removed } = await retain(sql, (await loadSkill()).evidence, [], new Date(at));
  if (removed.join() !== e) throw new Error(`removed ${removed.join() || 'nothing'} instead of ${e}`);
  await sql.query('UPDATE evidence.runs SET unregistered_since = NULL');
}

export const INPUTS = 'a'.repeat(64);

/** The rows of a saved plan of `batch`'s two files: `src/a.js` sampled (it was read before), `src/b.js` still unread, both in shard 1, 10 units each. */
export function planRows(phase: 'actual' | 'next'): Batch {
  return {
    dimensions: [{ phase, dim: 'bugs', mode: 'full', census_only: false }],
    decisions: [
      { phase, dim: 'bugs', file_id: 1, bucket: 'sample', initial_reason: 'sample', prior_kind: 'read', budget_units: 10 },
      { phase, dim: 'bugs', file_id: 2, bucket: 'unread', initial_reason: 'unread', budget_units: 10 },
    ],
    shards: [{ phase, dim: 'bugs', k: 1 }],
    assignments: [1, 2].map((file_id) => ({ phase, dim: 'bugs', k: 1, file_id, position: file_id })),
  };
}

/** `batch` with the next-run preview saved at its end, and this run's ledger outcome on its actual decisions. */
export function previewed(e: string, runId: string, run: Record<string, unknown> = {}): Batch {
  const facts = batch(e, runId, { next_inputs: INPUTS, ...run });
  facts.decisions = facts.decisions.map((d, i) => ({
    ...d, initial_reason: 'first_review', expected_disposition: i ? 'absent' : 'read', resulting_kind: i ? null : 'read', ledger_lines: i ? 0 : 10,
  }));
  const next = planRows('next');
  for (const table of ['dimensions', 'decisions', 'shards', 'assignments']) facts[table] = [...facts[table], ...next[table]];
  return facts;
}

/** A later run whose own plan is `planRows('actual')`, planned from inputs `inputs`; `edit` changes the plan before it is stored. */
export function later(e: string, runId: string, inputs = INPUTS, edit: (plan: Batch) => void = () => {}): Batch {
  const facts = batch(e, runId, { actual_inputs: inputs });
  const plan = planRows('actual');
  edit(plan);
  return { ...facts, ...plan };
}
