import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { REPO_ROOT } from '../server/src/skill/skill';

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
