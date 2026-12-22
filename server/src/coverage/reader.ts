import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { CoverageRange, LoopOption, PackageState } from '../../../shared/coverage';
import type { LoopRec } from '../../../shared/run-box';
import type { Sql } from '../db/sql';
import type { EvidenceSchemaModule } from '../skill/skill';
import { loadContract } from './evidence-db';
import { lstatOrNull, readRegular } from './ingest';
import { evidenceRows, type LoopLink, loopLinks, storedRuns } from './queries';
import type { RunFacts, SelectedFacts } from './signals';

/** From a registered row's reports to the facts the aggregation reads (audit-observability spec §3.3 step 5 and §5). */

/** One distinct report of the row's scope. `deep` is false for a quick or imported record, which has no read history and stays out of every range. */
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
/** `report` is null for a round no visible report matches; `label` then names what the round pointed at. */
export type LoopRound = { n: number; report: ReportRef | null; label: string };

const STATEMENT_TIMEOUT_MS = 5_000;
const MAX_PACKAGE_FILE_BYTES = 64 * 1024;
const CODE = /^[a-z][a-z0-9-]{0,63}$/;

/** skills/audit/evidence-package.mjs `projectKey`, which the server does not load: the test seeds through it. */
export const projectKeyOf = (repo: string, scope: string) => createHash('sha256').update(JSON.stringify([repo, scope])).digest('hex');

/** loop.json is another program's file: only its object entries are rounds. */
export const roundsOf = (loop: LoopRec) => (Array.isArray(loop.rounds) ? loop.rounds.filter((r) => typeof r === 'object' && r !== null) : []);

/**
 * Each loop's rounds, from its local loop.json and the stored links. The evidence id decides which report a round is (a renamed report still resolves);
 * the file name serves rounds with none. Sources that disagree match no report: a gap is shown rather than a guess counted.
 */
export function resolveLoops(reports: ReportRef[], local: LocalLoop[], links: LoopLink[]): Map<string, LoopRound[]> {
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
          return { n, report, label: report?.runId ?? file ?? id };
        })
    ])
  );
}

/** A slot of a selection: a report, or a loop round nothing visible matches. */
type Slot = { runId: string; report: ReportRef | null };

/** The last N deep reports through the anchor, or the loop's rounds through it; null when the loop does not hold the anchor. */
function selectSlots(context: CoverageContext, range: CoverageRange, loops: Map<string, LoopRound[]>): Slot[] | null {
  const anchor = context.reports.findIndex((r) => r.runId === context.runId);
  const slot = (report: ReportRef): Slot => ({ runId: report.runId, report });
  if (range.loop === undefined) {
    const upTo = context.reports.slice(0, anchor + 1).filter((r, i) => r.deep || i === anchor);
    return upTo.slice(-(range.last ?? 1)).map(slot);
  }
  const rounds = loops.get(range.loop) ?? [];
  const at = rounds.findIndex((r) => r.report?.runId === context.runId);
  if (at < 0) return null;
  // Round order, except that the anchor comes last; a reused report counts once.
  const before = rounds.slice(0, at).filter((r) => r.report?.runId !== context.runId);
  const seen = new Set<string>();
  return [...before, rounds[at]]
    .map((r) => ({ runId: r.label, report: r.report }))
    .filter((s) => !seen.has(s.runId) && seen.add(s.runId));
}

export type PackageStates = (e: string) => { run: PackageState | null; update: PackageState | null };

/**
 * What the host's queue still holds for an evidence id: `run` is its own run package, `update` any package naming it (upgrade, run or round). Waiting
 * wins over rejected: it is the newer attempt.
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
    } catch {
      /* no queue yet */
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
  return (e) => {
    const of = (only: (kind: string) => boolean): PackageState | null => {
      if (pending.some((p) => p.e === e && only(p.kind))) return { state: 'pending' };
      const found = rejected.filter((p) => p.e === e && only(p.kind)).at(-1);
      if (!found) return null;
      const code = json(join(found.dir, 'reason.json'))?.code;
      return { state: 'rejected', code: typeof code === 'string' && CODE.test(code) ? code : 'unknown' };
    };
    return { run: of((kind) => kind === 'run'), update: of(() => true) };
  };
}

/** The command the board shows, in the `$AUDIT` form of spec §4: the server does not know where the host's skill is installed. */
const verification = (runs: RunFacts[]) => {
  const anchor = runs.at(-1);
  if (anchor?.state !== 'ingested') return null;
  const { e, preview_status } = anchor.evidence.run;
  return preview_status === 'available' || preview_status === 'partial' ? `node "$AUDIT/verify-preview.mjs" . --evidence ${e}` : null;
};

/**
 * The selected runs and their evidence, read in one read-only transaction that is over, its client released, when this resolves. Evidence joins a report
 * only on project, scope, evidence id, run id and commit. Null when `range.loop` names no loop that holds the anchor.
 */
export async function readFacts(
  sql: Sql,
  context: CoverageContext,
  range: CoverageRange,
  states: PackageStates,
  local: LocalLoop[]
): Promise<SelectedFacts | null> {
  const contract = await loadContract();
  const read = await sql.tx(async (t) => {
    await t.query('SET TRANSACTION READ ONLY');
    await t.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const ids = context.reports.flatMap((r) => (r.evidenceId ? [r.evidenceId] : []));
    const links = await loopLinks(t, contract, ids, local.map((l) => l.id));
    const loops = resolveLoops(context.reports, local, links);
    const slots = selectSlots(context, range, loops);
    if (!slots) return null;
    const wanted = slots.flatMap((s) => (s.report?.evidenceId ? [s.report.evidenceId] : []));
    const stored = await storedRuns(t, contract, wanted, projectKeyOf(context.repo, context.scope), context.scope);
    const matched = slots.map(({ report }) =>
      report ? stored.find((r) => r.e === report.evidenceId && r.run_id === report.runId && r.commit_sha === report.commit) : undefined
    );
    const evidence = await evidenceRows(t, contract, matched.filter((r) => r !== undefined));
    return { loops, slots, evidence, matched };
  });
  if (!read) return null;

  const runs = read.slots.map(({ runId, report }, i): RunFacts => {
    const found = read.matched[i];
    if (found) return { runId, state: 'ingested', evidence: read.evidence.get(found.e)!, update: states(found.e).update };
    const waiting = report?.evidenceId ? states(report.evidenceId).run : null;
    return waiting ? { runId, ...waiting } : { runId, state: 'missing' };
  });
  const options: LoopOption[] = [...read.loops]
    .filter(([, rounds]) => rounds.some((r) => r.report?.runId === context.runId))
    .map(([loopId, rounds]) => ({ loopId, rounds: rounds.length }));
  return { runs, loops: options, verificationCommand: verification(runs) };
}
