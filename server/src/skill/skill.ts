import { existsSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Global, Module } from '@nestjs/common';
import type { LaunchRec, Liveness, LoopRec } from '../../../shared/run-box';
import type { Run, RepoState } from '../../../shared/types';

/**
 * Walk up from this file to the folder holding `pnpm-workspace.yaml`. The depth differs between `server/src/skill/` (ts-jest, `nest start`) and
 * `dist/server/src/skill/` (compiled), so a fixed `../..` would be wrong in one of them; the marker is layout-independent.
 */
export function findRepoRoot(start: string = __dirname): string {
  let dir = start;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`cannot locate the audit-manager repo root from ${start}`);
}

export const REPO_ROOT = findRepoRoot();

/**
 * The `skills/audit/register.mjs` exports the board calls, typed from the module itself: its JSDoc is emitted into the committed `register.d.mts` beside
 * it (`pnpm types:skill`), so a signature change there fails `pnpm typecheck` here instead of at request time.
 */
export type RegisterModule = Pick<typeof import('../../../skills/audit/register.mjs'), 'registryFile' | 'readRegistry' | 'removeEntry' | 'updateRegistryAsync'>;

/** The shape of `skills/audit/grade.mjs`'s exports that the board uses: the one place the score formula lives. */
export type GradeModule = {
  gradeDimension(c: { C: number; I: number; M: number; loc?: number }): { score: number; grade: string; note?: string };
  overallOf(entries: [string, number][]): { overallScore: number | null; overall: string | null; heldBy?: string };
  /** Letter bands, best first: `[letter, lowest score in the band]`; served on `GET /api/meta` as `bands`. */
  BANDS: readonly (readonly [string, number])[];
};

/** `skills/audit/report-name.mjs`'s reading of one bare file name: the one report file-name grammar. */
export type ReportName = { date: string; n: number; spelling: 'canonical' | 'legacy'; ext: 'md' | 'json' };

/** `skills/audit/state.mjs`'s exports as the board uses them; a record is `{ file, run }`. */
export type StateModule = {
  /** Whether a parsed value is a run record: the cause in the board's words, or the record, regraded when it carries no scores. */
  readRecord(value: unknown): { cause: string } | { run: Run; regraded?: { printed: string | null } };
  regradeRun(run: Run): { run: Run; regraded?: { printed: string | null } };
  applyRun(previous: RepoState | null, run: Run): RepoState;
  measuredAll(state: RepoState, run: Run): boolean;
  /** One record per run id (duplicates keep the newer file), ordered by run id: the records `stateOf` folds, as the same objects. */
  distinctRecords<R extends { file: string; run: Run }>(records: R[]): R[];
  stateOf(records: { file: string; run: Run }[]): RepoState | null;
  stateAfter(records: { file: string; run: Run }[], runId: string): RepoState | null;
  validateState(run: Run): string[];
};

/** `skills/audit/read-cache.mjs`: the one stat-keyed read cache. A result marked `transient` (the file could not be read) is returned and never held. */
export type ReadCacheModule = {
  cachedRead<T extends object>(map: Map<string, unknown>, file: string, st: Stats, read: (file: string) => T): T;
};

/** `skills/audit/launch-record.mjs` as the board uses it: the launch record's one reader/writer, its liveness rule and the one-run-per-repo gate. */
/** `newReadCache`'s: parsed launch records and loops by absolute path, opaque to the server. */
export type ReadCache = { launches: Map<string, unknown>; loops: Map<string, unknown> };
/** One repo's launch records and loops as `listLaunches` and `listLoops` return them, malformed ones included. */
export type Listed = { launches: { file: string; record: LaunchRec }[]; loops: { id: string; file: string; loop: LoopRec }[] };

export type LaunchRecordModule = {
  newReadCache(): ReadCache;
  newLaunchId(date: Date, hex6: string): string;
  launchFile(home: string, launchId: string): string;
  readLaunch(file: string): { record: Record<string, unknown> } | { error: string; transient?: true };
  writeLaunch(file: string, record: Record<string, unknown>): void;
  listLaunches(home: string, repo?: string, cache?: ReadCache): { launches: { file: string; record: LaunchRec }[]; skipped: number; skippedFiles: string[] };
  listLoops(home: string, repo?: string, cache?: ReadCache): { id: string; file: string; loop: LoopRec }[];
  updateLaunch(file: string, writer: 'board' | 'skill', patch: Record<string, unknown>, now: Date, opts?: { waitMs?: number }): { record: Record<string, unknown> } | { error: string };
  /** `updateLaunch` waiting on a timer, so the board's event loop keeps serving while another process holds the record's lock. */
  updateLaunchAsync(file: string, writer: 'board' | 'skill', patch: Record<string, unknown>, now: Date, opts?: { waitMs?: number }): Promise<{ record: Record<string, unknown> } | { error: string }>;
  liveness(args: { launch: LaunchRec; loop?: LoopRec | null; now: Date }): Liveness;
  pairLoop<L extends { loopId: string; launch?: string }>(record: { launchId?: string; loopId?: string }, loops: L[]): L | null;
  /** What a run claims on the board: its dimension boxes (null when a Measure's list is not known yet) and whether it is drawn as the repo box. */
  boxClaim(launch: { kind?: string; dim?: string; dims?: string[] | null }, loop: { kind?: string; dimension?: string; dims?: string[] } | null): { dims: string[] | null; summary: boolean };
  isRepoBusy(home: string, repo: string, now: Date, opts?: { exceptLaunchId?: string; dims?: string[]; cache?: ReadCache; listed?: Listed }): { busy: false } | { busy: true; what: string; launchId?: string; loopId?: string; holders: { what: string; dims: string[]; launchId?: string; loopId?: string }[] };
  oneRunPerDimension(busy: { holders: { what: string; dims: string[] }[] }, dims: string[]): string;
};

/** A column of `skills/audit/evidence-schema.mjs`'s table contract. */
export type EvidenceColumn = { name: string; kind: string; notNull: boolean };
export type EvidenceTable = {
  name: string;
  batch: boolean;
  columns: readonly EvidenceColumn[];
  internal: readonly string[];
  primaryKey: readonly string[];
  unique: readonly (readonly string[])[];
  /** `[columns, parent table, its columns]`. */
  foreignKeys: readonly (readonly [readonly string[], string, readonly string[]])[];
  /** `[name, condition]`; the database names it `<table>_<name>`. */
  checks: readonly (readonly [string, string])[];
};

/** `skills/audit/evidence-schema.mjs`: the one versioned table and package contract the host stages against and the ingester applies. */
export type EvidenceSchemaModule = {
  EVIDENCE_SCHEMA: string;
  SCHEMA_VERSION: number;
  PACKAGE_SCHEMA: number;
  PACKAGE_KINDS: Readonly<Record<string, RegExp>>;
  HEX64: RegExp;
  VERSION_TABLE: string;
  TABLES: readonly EvidenceTable[];
  BATCH_TABLES: readonly string[];
  /** Every index that is not a key's own: `[name, table, columns]`. */
  INDEXES: readonly (readonly [string, string, readonly string[]])[];
  tableOf(name: string): EvidenceTable | undefined;
  /** The table's name with its schema. */
  qualified(table: string): string;
  /** Entry n takes the schema from version n − 1 to n. */
  MIGRATIONS: readonly (readonly string[])[];
  /** Create `public`'s downgrade guard when it is absent. */
  GUARD_STATEMENTS: readonly string[];
  expectedColumns(): Record<string, [string, string, boolean][]>;
  parsePackageName(kind: string, name: string): { e: string; attempt?: number; loopId?: string; n?: number } | null;
  /** Throws a `BatchError` (an Error) on a Batch that breaks the contract. */
  validateBatch(batch: unknown): { e: string; rows: Record<string, Record<string, unknown>[]> };
  digestInput(kind: string, projectKey: string, facts: unknown): string;
  absoluteLocations(value: unknown): string[];
  /** Why an upgrade package's facts break the contract, or null. */
  upgradeProblem(facts: unknown, name: { e: string; attempt: number }): string | null;
  /** Why a round package's facts break the contract, or null. */
  roundProblem(facts: unknown, name: { loopId: string; n: number }): string | null;
};

/** `skills/audit/git.mjs`'s hardened runner: the only way the server runs git on an audited repository. */
export type GitModule = {
  gitSafe(repoRoot: string, args: string[], opts?: import('node:child_process').ExecFileSyncOptions): Buffer;
};

export type Skill = {
  validateRun(run: unknown): string[];
  parseReportName(name: string): ReportName | null;
  DIMENSIONS: readonly string[];
  SCRIPT_DIMENSIONS: readonly string[];
  GREP_DIMENSIONS: readonly string[];
  register: RegisterModule;
  grade: GradeModule;
  state: StateModule;
  readCache: ReadCacheModule;
  launch: LaunchRecordModule;
  evidence: EvidenceSchemaModule;
  git: GitModule;
};

let memo: Promise<Skill> | undefined;

/**
 * Imports the skill's ESM from CommonJS output. A dynamic `import()` written in a .ts file becomes `require()` in both tsc and ts-jest, and `require()`
 * cannot load ESM under Jest, so the one real `import()` lives in `import-esm.cjs`, which neither compiler touches. It is loaded by absolute path, so
 * the same file serves `server/src` under Jest and `dist` at runtime with no asset copy.
 */
export function loadSkill(): Promise<Skill> {
  memo ??= (async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<Record<string, unknown>>;
    const load = (file: string) => importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit', file)).href);
    // One at a time: Jest's vm-modules loader fails ("request for 'node:fs' is from a module not been linked") when two graphs that share a module
    // (here `cli.mjs`) link concurrently. Node itself does not care; the cost is a few ms once per process.
    const runSchema = await load('run-schema.mjs');
    const dimensions = await load('dimensions.mjs');
    const register = await load('register.mjs');
    const grade = await load('grade.mjs');
    const reportName = await load('report-name.mjs');
    // After its four imports (grade, dimensions, run-schema, report-name), so each is already linked when state.mjs pulls it in.
    const state = await load('state.mjs');
    const readCache = await load('read-cache.mjs');
    const launch = await load('launch-record.mjs');
    const evidence = await load('evidence-schema.mjs');
    const git = await load('git.mjs');
    return {
      validateRun: runSchema.validateRun as Skill['validateRun'],
      parseReportName: reportName.parseReportName as Skill['parseReportName'],
      DIMENSIONS: dimensions.DIMENSIONS as readonly string[],
      SCRIPT_DIMENSIONS: dimensions.SCRIPT_DIMENSIONS as readonly string[],
      GREP_DIMENSIONS: dimensions.GREP_DIMENSIONS as readonly string[],
      register: register as RegisterModule,
      grade: { gradeDimension: grade.gradeDimension, overallOf: grade.overallOf, BANDS: grade.BANDS } as GradeModule,
      state: state as StateModule,
      readCache: readCache as ReadCacheModule,
      launch: launch as LaunchRecordModule,
      evidence: evidence as EvidenceSchemaModule,
      git: git as GitModule
    };
  })();
  return memo;
}

export const SKILL = Symbol('SKILL');

@Global()
@Module({
  providers: [{ provide: SKILL, useFactory: loadSkill }],
  exports: [SKILL]
})
export class SkillModule {}
