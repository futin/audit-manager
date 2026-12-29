import type { EvidenceRows, RunFacts } from '../server/src/coverage/signals';

/**
 * One run with a paired auditor: `architecture` 1 lists a and b, `bugs` 1 lists e, `bugs` 2 lists a and c, and nobody lists d. The pair (`architecture` 1
 * with `bugs` 2) reads a to d once each, an ordinary auditor of `bugs` 1 reads e once. Lines: a 100, b 100, c 70, d 50, e 30.
 */

const LINES = { 'a.ts': 100, 'b.ts': 100, 'c.ts': 70, 'd.ts': 50, 'e.ts': 30 };
const LISTS: [string, number, string[]][] = [['architecture', 1, ['a.ts', 'b.ts']], ['bugs', 1, ['e.ts']], ['bugs', 2, ['a.ts', 'c.ts']]];

export type Paired = Extract<RunFacts, { state: 'ingested' }>;
export const idOf = (rows: EvidenceRows, path: string) => rows.files.find((f) => f.path === path)!.file_id;

/** One whole-file read by `agent`. */
export function readWhole(rows: EvidenceRows, agent_id: string, path: string): void {
  const file_id = idOf(rows, path);
  const ordinal = rows.events.filter((ev) => ev.agent_id === agent_id).length + 1;
  const tool_id = `${agent_id}-t${ordinal}`;
  rows.events.push({ agent_id, tool_id, ordinal, tool_kind: 'read', outcome: 'ok' });
  rows.event_files.push({ agent_id, tool_id, file_id, kind: 'read' });
  rows.spans.push({ agent_id, tool_id, fragment: 1, file_id, lo: 1, hi: LINES[path as keyof typeof LINES], confidence: 'observed' });
}

export function pairedRun(edit: (rows: EvidenceRows) => void = () => {}): Paired {
  const auditor = { role: 'auditor', attempt: 1, accepted: true, status: 'captured', input_tokens: 10, cache_read: 20, cache_creation: 30, output_tokens: 40 };
  const rows: EvidenceRows = {
    run: { e: 'e1', run_id: 'r1', commit_sha: 'abc123', parent_session: null, preview_status: null, ledger_status: 'written', revision: 1 },
    files: Object.entries(LINES).map(([path, lines], i) => ({
      file_id: i + 1, path, version: `v-${path}`, byte_sha256: `sha-${path}`, lines, inventory_state: 'scoped', version_state: 'confirmed',
    })),
    dimensions: ['architecture', 'bugs'].map((dim) => ({ phase: 'actual', dim, census_only: false })),
    decisions: [], shards: [], assignments: [],
    agents: [
      { ...auditor, agent_id: 'pair', dim: 'architecture', k: 1, session_id: 's-pair', pair_dim: 'bugs', pair_k: 2, pair_accepted: true },
      { ...auditor, agent_id: 'bugs-1', dim: 'bugs', k: 1, session_id: 's-bugs-1' },
    ],
    events: [], event_files: [], spans: [], issues: [],
  };
  for (const [dim, k, paths] of LISTS) {
    rows.shards.push({ phase: 'actual', dim, k, status: 'reported' });
    paths.forEach((path, i) => {
      const file_id = idOf(rows, path);
      rows.decisions.push({ phase: 'actual', dim, file_id, bucket: 'unread', initial_reason: `${dim}_reason`, budget_units: rows.files[file_id - 1].lines });
      rows.assignments.push({ phase: 'actual', dim, k, file_id, position: i + 1 });
    });
  }
  for (const path of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) readWhole(rows, 'pair', path);
  readWhole(rows, 'bugs-1', 'e.ts');
  edit(rows);
  return { runId: 'r1', state: 'ingested', evidence: rows };
}
