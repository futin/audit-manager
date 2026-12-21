import { type EvidenceSchemaModule, loadSkill } from '../skill/skill';
import type { Sql } from '../db/sql';
import { SchemaError, changeStep, columnsOf, type Columns, type Subsystem } from '../db/subsystem';

/**
 * The evidence database as a subsystem of the shared database: its tables in the `evidence` schema, the move of a version 1 database (the same tables in
 * `public`) into it, and the state `public` must be in from then on — nothing but the downgrade guard (`GUARD_STATEMENTS`).
 */

/** The evidence table contract, `skills/audit/evidence-schema.mjs`, loaded once through the skill bridge. */
export async function loadContract(): Promise<EvidenceSchemaModule> {
  return (await loadSkill()).evidence;
}

const id = (name: string): [string, string, boolean] => [name, 'text', false];
const txt = (name: string): [string, string, boolean] => [name, 'text', true];
const int = (name: string): [string, string, boolean] => [name, 'integer', false];
const num = (name: string): [string, string, boolean] => [name, 'integer', true];
const big = (name: string): [string, string, boolean] => [name, 'bigint', true];
const yes = (name: string): [string, string, boolean] => [name, 'boolean', true];
const at = (name: string, nullable: boolean): [string, string, boolean] => [name, 'timestamp with time zone', nullable];

/** What version 1 stored in `public`. Frozen: it describes installed databases, so it never follows the live contract. */
export const V1_COLUMNS: Columns = {
  schema_version: [int('version')],
  runs: [
    id('e'), id('project_key'), int('revision'), id('run_id'), id('scope'), txt('commit_sha'), yes('dirty'), txt('git_mode'), at('captured_at', true),
    txt('input_digest'), txt('ledger_digest'), txt('ledger_status'), txt('preview_status'), txt('inventory_status'), txt('policy_version'),
    txt('parent_session'), txt('surface'), txt('actual_inputs'), txt('next_inputs'), at('observed_at', false), txt('attempt_digest'), id('facts_digest')
  ],
  files: [id('e'), int('file_id'), id('path'), txt('version'), txt('byte_sha256'), num('lines'), txt('inventory_state'), txt('version_state')],
  dimensions: [
    id('e'), id('phase'), id('dim'), txt('mode'), txt('reason'), txt('template_hash'), txt('dispatch_state'), num('target_lines'), num('max_shards'),
    ['sample_fraction', 'double precision', true], num('reserve_lines'), yes('tests_override'), yes('census_only')
  ],
  decisions: [
    id('e'), id('phase'), id('dim'), int('file_id'), txt('initial_reason'), txt('bucket'), txt('cause'), txt('baseline_state'), yes('grep_hit'),
    num('budget_units'), txt('prior_kind'), txt('prior_run'), txt('prior_version'), txt('prior_tier'), txt('prior_tpl'), txt('resulting_kind'),
    txt('resulting_run'), num('ledger_lines'), txt('expected_disposition'), txt('exception_code')
  ],
  shards: [id('e'), id('phase'), id('dim'), int('k'), txt('dispatch_hash'), num('dispatch_bytes'), txt('status')],
  assignments: [id('e'), id('phase'), id('dim'), int('k'), int('file_id'), int('position')],
  agents: [
    id('e'), id('agent_id'), txt('role'), txt('dim'), num('k'), num('attempt'), yes('accepted'), txt('status'), txt('session_id'), big('input_tokens'),
    big('cache_read'), big('cache_creation'), big('output_tokens'), big('peak_context'), num('messages')
  ],
  events: [id('e'), id('agent_id'), id('tool_id'), int('ordinal'), txt('tool_kind'), txt('outcome'), at('timestamp', true)],
  event_files: [id('e'), id('agent_id'), id('tool_id'), int('file_id'), id('kind')],
  spans: [id('e'), id('agent_id'), id('tool_id'), int('fragment'), int('file_id'), int('lo'), int('hi'), txt('confidence')],
  issues: [id('e'), int('ordinal'), id('code'), txt('phase'), txt('dim'), num('k'), num('file_id'), txt('agent_id'), num('count')],
  rounds: [id('loop_id'), int('n'), id('e'), yes('reused'), yes('final'), txt('session_id')]
};

/** The version an adoption produces. Not the contract's: the runner runs no migration after an adoption, so a later number would skip them unnoticed. */
const ADOPTED_VERSION = 2;

type Relation = { name: string; kind: string };

/**
 * Everything in `public` that can be read like a table: tables ('r'), partitioned tables ('p'), views ('v'), materialized views ('m') and foreign
 * tables ('f'). `information_schema.tables` would miss the materialized views.
 */
async function publicRelations(t: Sql): Promise<Relation[]> {
  const { rows } = await t.query<Relation>(
    'SELECT c.relname AS name, c.relkind AS kind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ' +
      "WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname",
    ['public']
  );
  return rows;
}

const named = (relations: Relation[]) => relations.map((r) => r.name).join(', ');
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The rows of `public.schema_version`; only for a `public` whose shape is already known to hold that column. */
async function publicVersions(t: Sql): Promise<number[]> {
  const { rows } = await t.query<{ version: unknown }>('SELECT version FROM public.schema_version');
  return rows.map((r) => Number(r.version));
}

/** Whether `public` holds exactly the guard: a table of version 1's version-table shape with the one row 2, and nothing else. */
async function onlyGuard(t: Sql, relations: Relation[]): Promise<boolean> {
  if (relations.length !== 1 || relations[0].name !== 'schema_version' || relations[0].kind !== 'r') return false;
  if (!same((await columnsOf(t, 'public')).schema_version, V1_COLUMNS.schema_version)) return false;
  return same(await publicVersions(t), [2]);
}

/** Why `public` is not a version 1 database, or null when it is one. */
async function v1Problem(t: Sql, relations: Relation[]): Promise<string | null> {
  const found = relations.map((r) => r.name);
  const unknown = relations.filter((r) => !Object.hasOwn(V1_COLUMNS, r.name) || r.kind !== 'r');
  if (unknown.length) return `it also holds ${named(unknown)}`;
  const missing = Object.keys(V1_COLUMNS).filter((name) => !found.includes(name));
  if (missing.length) return `it holds ${named(relations)} but not ${missing.join(', ')}`;
  const columns = await columnsOf(t, 'public');
  const differs = Object.keys(V1_COLUMNS).filter((name) => !same(columns[name], V1_COLUMNS[name]));
  if (differs.length) return `the columns of ${differs.join(', ')} differ`;
  const versions = await publicVersions(t);
  if (!same(versions, [1])) return `public.schema_version holds ${versions.length ? versions.join(', ') : 'no row'}, not one row of 1`;
  return null;
}

async function createGuard(t: Sql, c: EvidenceSchemaModule): Promise<void> {
  for (const statement of c.GUARD_STATEMENTS) await t.query(statement);
}

/** Moves a version 1 database from `public` into the schema, data untouched: constraints, indexes and foreign keys move with their tables. */
async function adopt(t: Sql, c: EvidenceSchemaModule): Promise<boolean> {
  const relations = await publicRelations(t);
  if (!relations.length || (await onlyGuard(t, relations))) return false;
  const problem = await v1Problem(t, relations);
  if (problem) throw new SchemaError(`public does not hold a version 1 evidence database: ${problem}; nothing was changed`);
  await changeStep(t, `${c.EVIDENCE_SCHEMA} adoption`, async () => {
    await t.query(`CREATE SCHEMA ${c.EVIDENCE_SCHEMA}`);
    for (const table of Object.keys(V1_COLUMNS)) await t.query(`ALTER TABLE public.${table} SET SCHEMA ${c.EVIDENCE_SCHEMA}`);
    await t.query(`UPDATE ${c.qualified(c.VERSION_TABLE)} SET version = $1`, [ADOPTED_VERSION]);
    await createGuard(t, c);
  });
  return true;
}

/** A dump from before the schema, restored over this database, would put tables back in `public` that the server no longer reads. */
async function check(t: Sql, c: EvidenceSchemaModule): Promise<void> {
  const relations = await publicRelations(t);
  if (!relations.length) return createGuard(t, c);
  if (!(await onlyGuard(t, relations))) throw new SchemaError(`public holds pre-foundation tables (${named(relations)}); nothing was changed`);
}

export function evidenceSubsystem(c: EvidenceSchemaModule): Subsystem {
  return {
    name: c.EVIDENCE_SCHEMA,
    version: c.SCHEMA_VERSION,
    migrations: c.MIGRATIONS,
    expectedColumns: () => c.expectedColumns(),
    adopt: (t) => adopt(t, c),
    check: (t) => check(t, c)
  };
}
