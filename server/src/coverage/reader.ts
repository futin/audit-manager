import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { type CoverageRange, CURRENT_WINDOW, type LoopOption, type PackageState, type RangeTooLarge } from '../../../shared/coverage';
import type { LoopRec } from '../../../shared/run-box';
import type { Sql } from '../db/sql';
import { type EvidenceSchemaModule, loadSkill, type Skill } from '../skill/skill';
import { lstatOrNull, readRegular } from './ingest';
import { projectKeyOf } from './project-key';
import { countRows, evidenceRows, type LoopLink, loopLinks, type StoredRun, storedRuns } from './queries';
import type { EvidenceRows, RunFacts, SelectedFacts } from './signals';

/** From a registered row's reports to the facts the aggregation reads (audit-observability spec §3.3 step 5 and §5). */

/** One distinct report of the row. `deep` is `RunListItem.inCoverage` (shared/types.ts): one without it has no read history and stays out of every range. */
export type ReportRef = { runId: string; file: string; evidenceId: string | null; commit: string | null; deep: boolean };
export type CoverageContext = {
  home: string;
  /** The registered path: the repository identity the host keys its packages with. */
  repo: string;
  scope: string;
  /** The anchor, one of `reports`. */
  runId: string;
  /** In the board's report order, oldest first. */
  reports: ReportRef[];
};
export type LocalLoop = { id: string; loop: LoopRec };
/** `report` is null for a round no visible report matches; `file` is then the report name loop.json gave for it, if it gave one. */
export type LoopRound = { n: number; report: ReportRef | null; file: string | null };

/** How long one statement of a coverage read may run. */
export const STATEMENT_TIMEOUT_MS = 5_000;
const MAX_PACKAGE_FILE_BYTES = 64 * 1024;
const CODE = /^[a-z][a-z0-9-]{0,63}$/;

/** loop.json is another program's file: only its object entries are rounds. */
export const roundsOf = (loop: LoopRec) => (Array.isArray(loop.rounds) ? loop.rounds.filter((r) => typeof r === 'object' && r !== null) : []);

/**
 * Each loop's rounds, from its local loop.json and the stored links. The evidence id decides which report a round is (a renamed report still resolves);
 * the file name serves rounds with none. Sources that disagree match no report: a gap is shown rather than a guess counted.
 */
export function resolveLoops(
  reports: ReportRef[],
  local: LocalLoop[],
  links: LoopLink[],
  parseReportName: Skill['parseReportName']
): Map<string, LoopRound[]> {
  const byId = new Map(reports.flatMap((r) => (r.evidenceId ? [[r.evidenceId, r] as const] : [])));
  const byFile = new Map(reports.map((r) => [r.file, r]));
  const rounds = new Map<string, Map<number, { file?: string; ids: Set<string> }>>();
  const round = (loopId: string, n: number) => {
    const loop = rounds.get(loopId) ?? new Map<number, { file?: string; ids: Set<string> }>();
    rounds.set(loopId, loop);
    const found = loop.get(n) ?? { ids: new Set<string>() };
    loop.set(n, found);
    return found;
  };
  for (const { id, loop } of local) {
    roundsOf(loop).forEach((r, i) => {
      const found = round(id, typeof r.n === 'number' ? r.n : i + 1);
      if (typeof r.run === 'string') found.file = r.run;
      if (typeof r.evidenceId === 'string') found.ids.add(r.evidenceId);
    });
  }
  for (const link of links) round(link.loop_id, link.n).ids.add(link.e);

  return new Map(
    [...rounds].map(([loopId, found]) => [
      loopId,
      [...found]
        .sort(([a], [b]) => a - b)
        .map(([n, { file, ids }]) => {
          const [id] = ids;
          const named = file === undefined ? undefined : byFile.get(file);
          let report: ReportRef | null = null;
          if (ids.size === 0) report = named ?? null;
          // A file that carries another id than the round's is a conflict, not a rename.
          else if (ids.size === 1 && (!named?.evidenceId || named.evidenceId === id)) report = byId.get(id) ?? named ?? null;
          // loop.json is another program's text: it leaves the server only as a bare report name, never as a path.
          const name = !report && file !== undefined && parseReportName(file) ? file : null;
          return { n, report, file: name };
        })
    ])
  );
}

/** The distinct audits of `reports`, oldest first: each the reports that share its evidence, placed where the first of them is. */
function auditsOf(reports: ReportRef[]): ReportRef[][] {
  const audits = new Map<string, ReportRef[]>();
  for (const report of reports) {
    const key = report.evidenceId ?? `run ${report.runId}`;
    const found = audits.get(key);
    if (found) found.push(report);
    else audits.set(key, [report]);
  }
  return [...audits.values()];
}

/** Of the reports sharing one evidence id, the one it was stored for stands for the audit. */
const standingFor = (stored: StoredRun[], same: ReportRef[]): ReportRef | null => same.find((r) => joined(stored, r)) ?? same[0] ?? null;

/**
 * A slot of a selection: the reports of one audit, of which `standingFor` picks one, or none for a loop round nothing visible matches. `round` is null
 * outside a loop.
 */
type Slot = { reports: ReportRef[]; round: number | null; file: string | null };

/** The last N distinct deep audits through the anchor, or the loop's rounds through it; null when the loop does not hold the anchor. */
function selectSlots(context: CoverageContext, range: CoverageRange, loops: Map<string, LoopRound[]>): Slot[] | null {
  const anchor = context.reports.findIndex((r) => r.runId === context.runId);
  if (range.loop === undefined) {
    const own = context.reports[anchor];
    const older = context.reports.slice(0, anchor).filter((r) => r.deep && (own.evidenceId === null || r.evidenceId !== own.evidenceId));
    return [...auditsOf(older), [own]].slice(-(range.last ?? 1)).map((reports) => ({ reports, round: null, file: null }));
  }
  const rounds = loops.get(range.loop) ?? [];
  const at = rounds.findIndex((r) => r.report?.runId === context.runId);
  if (at < 0) return null;
  // Round order, except that the anchor comes last; a reused report counts once, a gap once per round.
  const before = rounds.slice(0, at).filter((r) => r.report?.runId !== context.runId);
  const seen = new Set<string | number>();
  return [...before, rounds[at]]
    .filter((r) => {
      const key = r.report?.runId ?? r.n;
      return !seen.has(key) && seen.add(key);
    })
    .map((r) => ({ reports: r.report ? [r.report] : [], round: r.n, file: r.file }));
}

/** What the database holds of a stored run, against which an older rejection is history. */
export type Held = { observedAt: string; ledgerWritten: boolean };
export type PackageStates = (e: string, held?: Held) => { run: PackageState | null; update: PackageState | null };

/**
 * What the host's queue still holds for an evidence id: `run` is its own run package, `update` any package naming it (upgrade, run or round). Waiting
 * wins over rejected: it is the newer attempt. Of the rejections the newest by `rejectedAt` counts. With `held`, one from before the run was stored is
 * left out, and so is any upgrade's once the ledger is written: an upgrade can only lift it to that.
 * A queue folder that exists and cannot be read is an error, never an empty queue.
 */
export function packageStates(home: string, contract: EvidenceSchemaModule): PackageStates {
  const json = (file: string): Record<string, unknown> | null => {
    try {
      const st = lstatOrNull(file);
      if (!st?.isFile() || st.size > MAX_PACKAGE_FILE_BYTES) return null;
      return JSON.parse(readRegular(file)!.toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const list = (queue: 'pending' | 'rejected') => {
    const root = join(home, 'coverage', queue);
    let names: string[] = [];
    try {
      names = readdirSync(root).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return names.flatMap((name) => {
      for (const kind of ['run', 'upgrade', 'round']) {
        // A second rejection of one name is `<name>-2`, …
        const parsed = contract.parsePackageName(kind, name) ?? contract.parsePackageName(kind, name.replace(/-\d+$/, ''));
        if (!parsed) continue;
        const e = kind === 'round' ? json(join(root, name, 'facts.json'))?.e : (parsed as { e: string }).e;
        return [{ kind, e, dir: join(root, name) }];
      }
      return [];
    });
  };
  const pending = list('pending');
  const rejected = list('rejected');
  return (e, held) => {
    const of = (only: (kind: string) => boolean): PackageState | null => {
      if (pending.some((p) => p.e === e && only(p.kind))) return { state: 'pending' };
      const newest = rejected
        .filter((p) => p.e === e && only(p.kind) && !(held?.ledgerWritten && p.kind === 'upgrade'))
        .map((p) => {
          const reason = json(join(p.dir, 'reason.json'));
          return { code: reason?.code, at: typeof reason?.rejectedAt === 'string' ? reason.rejectedAt : '' };
        })
        // A reason with no time cannot be placed before anything, so it stays.
        .filter((r) => !held || !r.at || r.at >= held.observedAt)
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
        .at(-1);
      if (!newest) return null;
      const { code } = newest;
      return { state: 'rejected', code: typeof code === 'string' && CODE.test(code) ? code : 'unknown' };
    };
    return { run: of((kind) => kind === 'run'), update: of(() => true) };
  };
}

/**
 * The command the board shows, in the `$AUDIT` form of spec §4: the server does not know where the host's skill is installed. Offered whatever the preview's
 * status: the verification itself answers for an unavailable one, with the stored reasons.
 */
const verification = (anchor: StoredRun | undefined) => (anchor ? `node "$AUDIT/verify-preview.mjs" . --evidence ${anchor.e}` : null);

/** How much of each matched run's evidence to read; all of it by default. */
export type Load = (t: Sql, contract: EvidenceSchemaModule, runs: StoredRun[]) => Promise<Map<string, EvidenceRows>>;

/** How many rows a load would take for one run, counted no further than `upTo`. */
export type Size = (t: Sql, contract: EvidenceSchemaModule, run: StoredRun, upTo: number) => Promise<number>;
/**
 * The most evidence rows one read loads, and how its load is counted: whole runs by default. `refused` runs when the selection is over the limit, in the
 * count's transaction and with the stored runs of the selection, for what a refusal must still look up.
 */
export type Cap = { rows: number; size?: Size; refused?: (t: Sql, contract: EvidenceSchemaModule, runs: StoredRun[]) => Promise<void> };

const wholeRun: Size = (t, contract, run, upTo) => countRows(t, contract, run.e, upTo);

/**
 * Null while the selection is within the limit. Counted from the newest run back, so that the count stops at the first run that no longer fits and the
 * ones after it are those that do. They are the newest of this selection, which for a loop are not what `last` would select. A slot without evidence costs
 * nothing.
 */
async function overLimit(
  t: Sql, contract: EvidenceSchemaModule, matched: (StoredRun | undefined)[], { rows: limit, size = wholeRun }: Cap
): Promise<RangeTooLarge | null> {
  let rows = 0;
  for (let i = matched.length - 1; i >= 0; i--) {
    const run = matched[i];
    if (run) rows += await size(t, contract, run, limit - rows + 1);
    if (rows > limit) return { rows, limit, runs: matched.length, fit: matched.length - 1 - i };
  }
  return null;
}

/** What is known of a selection too large to read: the runs without evidence are all `runs` then holds. */
export type Refused = { tooLarge: RangeTooLarge; update: PackageState | null; parentSession: string | null };

/** A transaction that reads one snapshot of every table, each statement under its timeout. */
const snapshot = <T>(sql: Sql, fn: (t: Sql) => Promise<T>) =>
  sql.tx(async (t) => {
    await t.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await t.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    return fn(t);
  });

/** Evidence joins a report only on project, scope, evidence id, run id and commit. */
const joined = (stored: StoredRun[], report: ReportRef) =>
  stored.find((r) => r.e === report.evidenceId && r.run_id === report.runId && r.commit_sha === report.commit);

const heldBy = (run: StoredRun): Held => ({ observedAt: run.observed_at, ledgerWritten: run.ledger_status === 'written' });

/** Its evidence was removed: whatever the queue holds of it cannot bring the rows back, so this wins over a queue state. */
const removedState = (run: StoredRun | undefined) => (run?.removed_at ? { state: 'removed' as const, removedAt: run.removed_at } : null);

/** A report without stored evidence: what the host's queue says of it. */
const unstored = (report: ReportRef, states: PackageStates) => (report.evidenceId ? states(report.evidenceId).run : null) ?? { state: 'missing' as const };

/**
 * The selected runs and their evidence, read in one read-only transaction that is over, its client released, when this resolves. Evidence joins a report
 * only on project, scope, evidence id, run id and commit. Null when `range.loop` names no loop that holds the anchor.
 */
export async function readFacts(
  sql: Sql,
  context: CoverageContext,
  range: CoverageRange,
  states: PackageStates,
  local: LocalLoop[],
  load: Load = evidenceRows,
  cap?: Cap
): Promise<(SelectedFacts & { held: Held | null; refused: Refused | null }) | null> {
  const { evidence: contract, parseReportName } = await loadSkill();
  const read = await snapshot(sql, async (t) => {
    const ids = context.reports.flatMap((r) => (r.evidenceId ? [r.evidenceId] : []));
    const links = await loopLinks(t, contract, ids, local.map((l) => l.id));
    const loops = resolveLoops(context.reports, local, links, parseReportName);
    const selected = selectSlots(context, range, loops);
    if (!selected) return null;
    const wanted = selected.flatMap(({ reports: [r] }) => (r?.evidenceId ? [r.evidenceId] : []));
    const stored = await storedRuns(t, contract, wanted, projectKeyOf(context.repo, context.scope), context.scope);
    const slots = selected.map(({ reports, round, file }) => ({ report: standingFor(stored, reports), round, file }));
    const rows = slots.map(({ report }) => (report ? joined(stored, report) : undefined));
    const removed = rows.map(removedState);
    const matched = rows.map((run) => (run?.removed_at ? undefined : run));
    // Before the load, in the same snapshot: what is counted is what would be read.
    const tooLarge = cap ? await overLimit(t, contract, matched, cap) : null;
    const found = matched.filter((r) => r !== undefined);
    if (tooLarge) await cap!.refused?.(t, contract, found);
    const evidence = tooLarge ? new Map<string, EvidenceRows>() : await load(t, contract, found);
    return { loops, slots, evidence, matched, removed, tooLarge };
  });
  if (!read) return null;

  let held: Held | null = null;
  const runs = read.slots.flatMap(({ report, round, file }, i): RunFacts[] => {
    const found = read.matched[i];
    if (found) {
      if (read.tooLarge) return [];
      // The last slot is the anchor, whose `held` is the one kept.
      held = heldBy(found);
      return [{ runId: report!.runId, state: 'ingested', evidence: read.evidence.get(found.e)!, update: states(found.e, held).update }];
    }
    held = null;
    if (!report) return [{ runId: null, round, file, state: 'missing' }];
    return [{ runId: report.runId, round, file, ...(read.removed[i] ?? unstored(report, states)) }];
  });
  const anchor = read.matched.at(-1);
  const refused: Refused | null = read.tooLarge && {
    tooLarge: read.tooLarge,
    update: anchor ? states(anchor.e, heldBy(anchor)).update : null,
    parentSession: anchor?.parent_session ?? null
  };
  const options: LoopOption[] = [...read.loops]
    .filter(([, rounds]) => rounds.some((r) => r.report?.runId === context.runId))
    .map(([loopId, rounds]) => ({ loopId, rounds: rounds.length }));
  return { runs, loops: options, verificationCommand: verification(anchor), held, refused };
}

/** A row's reports with no anchor among them. */
export type WindowContext = Omit<CoverageContext, 'runId'>;

/** The distinct deep audits current coverage adds up. */
const windowOf = (reports: ReportRef[]): ReportRef[][] => auditsOf(reports.filter((r) => r.deep)).slice(-CURRENT_WINDOW);

export type WindowRead = { runs: RunFacts[]; leftOut: number; tooLarge?: RangeTooLarge };
/** Whether the answer for this window is known already. `window` names its audits: each by its run id and its stored revision, or its state without one. */
export type Known = (window: string) => boolean;

/**
 * The window's audits and their evidence, in one snapshot. Past the row limit the newest audits that fit are read and the older ones are left out of the
 * window altogether; with none of those holding evidence nothing is read, and `tooLarge` says so. Null when `known` says so of the window: then only the run
 * records were read, and no row was counted or loaded.
 */
export function readWindow(sql: Sql, context: WindowContext, states: PackageStates, load?: Load, cap?: Cap): Promise<WindowRead>;
export function readWindow(
  sql: Sql, context: WindowContext, states: PackageStates, load: Load | undefined, cap: Cap | undefined, known: Known
): Promise<WindowRead | null>;
export async function readWindow(
  sql: Sql, context: WindowContext, states: PackageStates, load: Load = evidenceRows, cap?: Cap, known?: Known
): Promise<WindowRead | null> {
  const { evidence: contract } = await loadSkill();
  const audits = windowOf(context.reports);
  const read = await snapshot(sql, async (t) => {
    const ids = audits.flatMap(([r]) => (r.evidenceId ? [r.evidenceId] : []));
    const stored = await storedRuns(t, contract, ids, projectKeyOf(context.repo, context.scope), context.scope);
    const matched = audits.map((same) => {
      const report = standingFor(stored, same)!;
      const run = joined(stored, report);
      // Read once, for the name and the answer alike: the queue can change in between.
      const state = removedState(run) ?? (run ? null : unstored(report, states));
      return { report, state, run: state ? undefined : run };
    });
    if (known?.(JSON.stringify(matched.map(({ report, state, run }) => [report.runId, state ?? [run!.e, run!.revision]])))) return null;
    const tooLarge = cap ? await overLimit(t, contract, matched.map((m) => m.run), cap) : null;
    const kept = tooLarge ? matched.slice(matched.length - tooLarge.fit) : matched;
    const found = kept.flatMap((m) => (m.run ? [m.run] : []));
    // Audits without evidence cost no row, so they may fit where no evidence does: then none fits.
    const refusal = tooLarge && !found.length ? { ...tooLarge, fit: 0 } : null;
    if (refusal) await cap!.refused?.(t, contract, matched.flatMap((m) => (m.run ? [m.run] : [])));
    const evidence = await load(t, contract, found);
    return { kept, evidence, tooLarge: refusal };
  });
  if (!read) return null;
  const runs = read.kept.map(({ report, state, run }): RunFacts =>
    state ? { runId: report.runId, ...state } : { runId: report.runId, state: 'ingested', evidence: read.evidence.get(run!.e)! }
  );
  // A refusal reads nothing, so it leaves nothing out of what it read: the counts are all in `tooLarge`.
  return read.tooLarge ? { runs, leftOut: 0, tooLarge: read.tooLarge } : { runs, leftOut: audits.length - read.kept.length };
}
