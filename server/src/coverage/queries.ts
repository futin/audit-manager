import type { Row, Sql } from '../db/sql';
import type { EvidenceSchemaModule } from '../skill/skill';
import type { EvidenceRows, RunRow } from './signals';

/** The reads of the coverage API. Each statement names `evidence.*` through the contract and binds every value. */

export type LoopLink = { loop_id: string; n: number; e: string };
/** `removed_at`: when the retention pass deleted the run's rows in every other table; null while it has them. */
export type StoredRun = RunRow & { scope: string; project_key: string; observed_at: string; removed_at: string | null };

/** bigint columns, which `pg` answers as strings and the aggregation adds up. */
const NUMBERS = new Set(['input_tokens', 'cache_read', 'cache_creation', 'output_tokens']);

/** Every other evidence table: its columns (the row types of signals.ts) and its primary-key order, so equal facts read equally. */
const TABLES: Record<Exclude<keyof EvidenceRows, 'run'>, [columns: string, order: string]> = {
  files: ['file_id, path, version, byte_sha256, lines, inventory_state, version_state', 'file_id'],
  dimensions: ['phase, dim, mode, reason, dispatch_state, target_lines, census_only', 'phase, dim'],
  decisions: [
    'phase, dim, file_id, initial_reason, bucket, cause, baseline_state, grep_hit, budget_units, prior_kind, prior_run, prior_version, resulting_kind, ' +
      'resulting_run, ledger_lines, expected_disposition, exception_code',
    'phase, dim, file_id'
  ],
  shards: ['phase, dim, k, dispatch_bytes, status', 'phase, dim, k'],
  assignments: ['phase, dim, k, file_id, position', 'phase, dim, k, position'],
  agents: [
    'agent_id, role, dim, k, attempt, accepted, status, session_id, input_tokens, cache_read, cache_creation, output_tokens, pair_dim, pair_k, pair_accepted',
    'agent_id'
  ],
  events: ['agent_id, tool_id, ordinal, tool_kind, outcome, timestamp', 'agent_id, ordinal'],
  event_files: ['agent_id, tool_id, file_id, kind', 'agent_id, tool_id, file_id, kind'],
  spans: ['agent_id, tool_id, fragment, file_id, lo, hi, confidence', 'agent_id, tool_id, fragment'],
  issues: ['ordinal, code, phase, dim, k, file_id, agent_id', 'ordinal']
};

/** A row as plain cloneable data: times as ISO strings, token counts as numbers. */
function plain<T>(row: Row): T {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = value instanceof Date ? value.toISOString() : NUMBERS.has(key) && value !== null ? Number(value) : value;
  }
  return out as T;
}

/** Every round of the loops that hold one of `ids` or are named by a local loop.json: the links survive the pruning of that file. */
export async function loopLinks(t: Sql, c: EvidenceSchemaModule, ids: string[], loopIds: string[]): Promise<LoopLink[]> {
  const rounds = c.qualified('rounds');
  const { rows } = await t.query<LoopLink>(
    `SELECT loop_id, n, e FROM ${rounds} WHERE loop_id = ANY($2) OR loop_id IN (SELECT loop_id FROM ${rounds} WHERE e = ANY($1)) ORDER BY loop_id, n`,
    [ids, loopIds]
  );
  return rows.map((r) => ({ loop_id: r.loop_id, n: Number(r.n), e: r.e }));
}

/** The stored runs among `ids` that belong to this project and scope. */
export async function storedRuns(t: Sql, c: EvidenceSchemaModule, ids: string[], projectKey: string, scope: string): Promise<StoredRun[]> {
  const { rows } = await t.query(
    'SELECT e, run_id, scope, commit_sha, project_key, parent_session, preview_status, ledger_status, revision, observed_at, removed_at ' +
      `FROM ${c.qualified('runs')} WHERE e = ANY($1) AND project_key = $2 AND scope = $3`,
    [ids, projectKey, scope]
  );
  return rows.map((r) => plain<StoredRun>(r));
}

/** The evidence of each run, by evidence id: whole, or in the tables `only` names, the rows its condition keeps. */
export async function evidenceRows(t: Sql, c: EvidenceSchemaModule, runs: StoredRun[], only?: Narrowing): Promise<Map<string, EvidenceRows>> {
  const out = new Map<string, EvidenceRows>(
    runs.map((r) => [
      r.e,
      {
        run: {
          e: r.e, run_id: r.run_id, commit_sha: r.commit_sha, parent_session: r.parent_session, preview_status: r.preview_status,
          ledger_status: r.ledger_status, revision: r.revision
        },
        files: [], dimensions: [], decisions: [], shards: [], assignments: [], agents: [], events: [], event_files: [], spans: [], issues: []
      }
    ])
  );
  if (!out.size) return out;
  for (const [table, [columns, order]] of Object.entries(TABLES)) {
    const narrow = only?.where[table as keyof typeof TABLES];
    const { rows } = await t.query(
      `SELECT e, ${columns} FROM ${c.qualified(table)} WHERE e = ANY($1)${narrow ? ` AND ${narrow}` : ''} ORDER BY e, ${order}`,
      narrow ? [[...out.keys()], ...only!.params] : [[...out.keys()]]
    );
    for (const { e, ...row } of rows) (out.get(e as string)![table as keyof typeof TABLES] as unknown[]).push(plain(row));
  }
  return out;
}

/**
 * How many rows `evidenceRows` would load of run `e` under `only`, counted no further than `upTo`: the scan ends there, so a run far over a limit costs no
 * more than one just over it.
 */
export async function countRows(t: Sql, c: EvidenceSchemaModule, e: string, upTo: number, only?: Narrowing): Promise<number> {
  const rows = Object.keys(TABLES).map((table) => {
    const narrow = only?.where[table as keyof typeof TABLES];
    return `SELECT 1 FROM ${c.qualified(table)} WHERE e = ANY($1)${narrow ? ` AND ${narrow}` : ''}`;
  });
  const params = [[e], ...(only?.params ?? [])];
  const found = await t.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM (${rows.join(' UNION ALL ')} LIMIT $${params.length + 1}) AS counted`,
    [...params, upTo]
  );
  return Number(found.rows[0].n);
}

export type Narrowing = { where: Partial<Record<keyof typeof TABLES, string>>; params: unknown[] };

/**
 * What one file needs across the runs: the rows about its path (any version of it) and, whole, the small tables that say which shards, agents and
 * dimensions the run had. The path is the one the database holds for `fileId` of run `e`; with no such file, no file-level row matches.
 */
export function ofFile(c: EvidenceSchemaModule, e: string, fileId: number): Narrowing {
  const files = c.qualified('files');
  const mine = `(e, file_id) IN (SELECT e, file_id FROM ${files} WHERE e = ANY($1) AND path = (SELECT path FROM ${files} WHERE e = $2 AND file_id = $3))`;
  const calls = ['event_files', 'spans'].map((table) => `SELECT e, agent_id, tool_id FROM ${c.qualified(table)} WHERE e = ANY($1) AND ${mine}`);
  // One decision of each dimension besides: whether a dimension decided on any file at all says where its missing evidence falls.
  const decisions = c.qualified('decisions');
  const some = `(e, phase, dim, file_id) IN (SELECT e, phase, dim, min(file_id) FROM ${decisions} WHERE e = ANY($1) GROUP BY e, phase, dim)`;
  return {
    where: {
      files: mine, decisions: `(${mine} OR ${some})`, assignments: mine, event_files: mine, spans: mine,
      events: `(e, agent_id, tool_id) IN (${calls.join(' UNION ')})`
    },
    params: [e, fileId]
  };
}

/** The input digest the run's saved preview was planned from; null when it saved none. */
export async function previewInputs(t: Sql, c: EvidenceSchemaModule, e: string): Promise<string | null> {
  const { rows } = await t.query<{ next_inputs: string | null }>(`SELECT next_inputs FROM ${c.qualified('runs')} WHERE e = $1`, [e]);
  return rows[0]?.next_inputs ?? null;
}

/** The stored runs among `ids` whose own plan was made from the inputs `digest` and is still stored: a removed run has none to compare. */
export async function runsPlannedFrom(
  t: Sql, c: EvidenceSchemaModule, ids: string[], projectKey: string, scope: string, digest: string
): Promise<StoredRun[]> {
  const { rows } = await t.query(
    'SELECT e, run_id, scope, commit_sha, project_key, parent_session, preview_status, ledger_status, revision, observed_at, removed_at ' +
      `FROM ${c.qualified('runs')} WHERE e = ANY($1) AND project_key = $2 AND scope = $3 AND actual_inputs = $4 AND removed_at IS NULL`,
    [ids, projectKey, scope, digest]
  );
  return rows.map((r) => plain<StoredRun>(r));
}

export type StoredFile = { path: string; byte_sha256: string | null; version_state: string | null };

/** The one file record a version key names. */
export async function storedFile(t: Sql, c: EvidenceSchemaModule, e: string, fileId: number): Promise<StoredFile | null> {
  const { rows } = await t.query<StoredFile>(
    `SELECT path, byte_sha256, version_state FROM ${c.qualified('files')} WHERE e = $1 AND file_id = $2`,
    [e, fileId]
  );
  return rows[0] ?? null;
}

/** No file-level or plan row at all: for a read that needs only which runs the selection holds. */
export const RUNS_ONLY: Narrowing = { where: Object.fromEntries(Object.keys(TABLES).map((table) => [table, 'false'])), params: [] };
