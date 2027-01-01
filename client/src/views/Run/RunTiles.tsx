import type { CoverageStatus, CoverageSummary, Totals } from '../../../../shared/coverage';
import type { Meta, Run, RunDetail } from '../../../../shared/types';
import { inputTokensOf } from '../../../../shared/derive';
import { isProvisional } from '../../../../shared/provisional';
import { GradeChip } from '../../components/GradeChip';
import { StatTile } from '../../components/StatTile';
import { isReadable, useCoverage } from '../../hooks/useCoverage';
import { formatDay } from '../../lib/dates';
import { compactNumber, runTime } from '../../lib/format';
import { routeHref } from '../../lib/route';
import { percent } from '../Coverage/words';

const num = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The Overall tile's Tip: regraded first, then capped; neither gives the plain average. Null when the run has no score. */
function overallTip(run: Run, regraded: RunDetail['regraded']): string | null {
  const score = run.overall?.score;
  if (typeof score !== 'number') return null;
  // The mean of the measured dimensions: `dims.run` entries with a numeric score.
  const scores = run.dims.run.map((d) => run.dimensions[d]?.score).filter((s): s is number => typeof s === 'number');
  const mean = scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const parts: string[] = [];
  if (regraded) {
    parts.push(
      regraded.printed === null
        ? 'The report printed no letter; this older run is shown under the current rule.'
        : `The report printed ${regraded.printed}; this older run is shown under the current rule.`
    );
  }
  const held = run.overall?.heldBy;
  if (held) {
    const heldScore = run.dimensions[held]?.score;
    parts.push(typeof heldScore === 'number' ? `Capped by ${held}: ${heldScore} + ${score - heldScore}.` : `Capped by ${held}.`);
    if (mean !== null) parts.push(`The average of the ${scores.length} measured dimensions is ${mean}.`);
  } else if (!regraded) {
    parts.push(`Average of ${plural(scores.length, 'dimension')}.`);
  }
  return parts.join(' ');
}

/** `a`, `a and b`, `a, b and c`. */
const joinNames = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * The dimensions this run measured whose read share is provisional at `firmPct`, as the tile's sentence (`Provisional: docs is under 80% read; db has no
 * coverage ledger.`), or null when every one is firm. The run's own shares are read, so State's firm/provisional split is not needed.
 */
function provisionalSentence(run: Run, firmPct: number): string | null {
  const under: string[] = [];
  const none: string[] = [];
  // Only the measured dimensions (a numeric score) are in the overall, as in `overallTip`.
  for (const d of run.dims.run.filter((d) => typeof run.dimensions[d]?.score === 'number')) {
    const share = run.dimensions[d]?.buckets?.readShare ?? null;
    if (!isProvisional(share, firmPct)) continue;
    (share === null ? none : under).push(d);
  }
  const clauses = [
    under.length > 0 && `${joinNames(under)} ${under.length === 1 ? 'is' : 'are'} under ${firmPct}% read`,
    none.length > 0 && `${joinNames(none)} ${none.length === 1 ? 'has' : 'have'} no coverage ledger`
  ].filter(Boolean);
  return clauses.length > 0 ? `Provisional: ${clauses.join('; ')}.` : null;
}

/** The Mode tile's Tip; null for a record with neither a tier nor a mode label (an imported record). */
function modeTip(mode: RunDetail['mode']): string | null {
  if (!mode.tier && !mode.label) return null;
  const parts: string[] = [];
  if (mode.tier) parts.push(`Tier ${mode.tier}.`);
  if (mode.label === 'incremental') {
    parts.push('Incremental: changed files, their importers and a ~15% re-check.');
    for (const f of mode.fullDims) parts.push(f.reason ? `${f.dim} ran full — ${f.reason}.` : `${f.dim} ran full.`);
  } else if (mode.label === 'full') {
    parts.push('Full: ignores prior coverage within the read budget.');
  }
  return parts.join(' ');
}

const NO_READS: Partial<Record<CoverageStatus, string>> = {
  missing: 'No local read history on this machine',
  pending: 'Evidence waiting to be ingested',
  rejected: 'Evidence rejected',
  removed: 'Evidence removed to save space',
  'unsupported-schema': 'The evidence database has an unsupported schema',
  'range-too-large': 'Too much evidence to read at once'
};

/** Which of the two read numbers this is: State's read share and the report card's ledger are credit, not observed lines. */
const NOT_CREDIT = 'This is not State’s read share, which is ledger credit. Opens this run’s reads.';

function readsTip({ totals }: CoverageSummary & { totals: Totals }): string {
  if (totals.coverage === null) return `Observed lines: this run had no lines to read. ${NOT_CREDIT}`;
  // A lower bound under 0.5% would read “at least <1%”.
  const tiny = totals.coverage > 0 && totals.coverage < 0.005;
  const share = percent(totals.coverage);
  const lost = totals.shards.expected - totals.shards.complete;
  const seen = totals.lowerBound
    ? `${tiny ? 'more than 0%' : `at least ${share}`} reached an auditor${lost > 0 ? `; ${lost === 1 ? '1 shard' : `${lost} shards`} left no transcript` : ''}.`
    : `${share} reached an auditor at least once.`;
  const repeats = totals.repeatShare === null ? '' : ` ${percent(totals.repeatShare)} of all reads were repeats.`;
  return `Observed lines: of every line in scope, ${seen}${repeats} ${NOT_CREDIT}`;
}

/** The share of this run's lines its auditors were observed to read, asked for after the page has drawn and only when the run kept evidence that can be looked up. */
function ReadsTile({ rowId, runId }: { rowId: string; runId: string }) {
  const { data, error } = useCoverage('summary', rowId, runId);
  const totals = data && isReadable(data.status) ? data.totals : null;
  const why = data ? NO_READS[data.status] : error?.message;
  return (
    <StatTile
      value={totals && totals.coverage !== null ? percent(totals.coverage, totals.lowerBound) : '–'}
      suffix={totals ? (totals.coverage === null ? 'no lines to read' : 'of lines') : undefined}
      label="reads"
      className="rv-reads"
      href={routeHref({ view: 'reads', rowId, runId })}
      tip={totals ? readsTip({ ...data!, totals }) : why}
      float
    />
  );
}

function LocTile({ run }: { run: Run }) {
  const loc = run.census?.loc;
  if (!loc) return <StatTile value="–" label="source LOC" />;
  if (loc.source === null || loc.source === undefined) return <StatTile value={compactNumber(loc.total)} label="total LOC" />;
  return <StatTile value={compactNumber(loc.source)} label="source LOC" tip={`${num(loc.source)} lines of source · ${num(loc.total)} lines in total`} />;
}

function FileIcon() {
  return (
    <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 2.5h5.5L12 5v8.5H4z" />
      <path d="M9.5 2.5V5H12M6 8h4M6 10.5h4" />
    </svg>
  );
}

/** The run summary: a big grade chip of the run's overall, then one row of tiles in the spec's order. */
export function RunTiles({ detail, meta, rowId, today, firmReadPct }: { detail: RunDetail; meta: Meta; rowId: string; today: string; firmReadPct: number }) {
  const { run, prior, stateAfter, mode } = detail;
  const score = run.overall?.score;
  const tokens = inputTokensOf(run);
  const sentence = typeof score === 'number' ? provisionalSentence(run, firmReadPct) : null;
  const overall = overallTip(run, detail.regraded);
  const overallHover = [overall, sentence].filter(Boolean).join(' ') || undefined;
  const priorTime = prior ? runTime(prior.runId, prior.imported) : null;
  return (
    <section className="pane rv-sum" aria-label="Run summary">
      <GradeChip grade={run.overall?.grade} size="big" />
      <div className="rv-tiles">
        <StatTile
          value={
            sentence ? (
              <>
                {score} <span className="sv-provw rv-provw">provisional</span>
              </>
            ) : typeof score === 'number' ? (
              score
            ) : (
              '–'
            )
          }
          label="overall · this run"
          tip={overallHover}
        />
        {stateAfter && (
          <StatTile
            value={
              <>
                <GradeChip grade={stateAfter.grade} size="sm" />
                {stateAfter.score ?? '–'}
              </>
            }
            label="state after run"
            href={routeHref({ view: 'state', rowId })}
            tip="The repo's state once this run was applied: every dimension's latest measurement, whichever run made it."
          />
        )}
        <StatTile value={mode.tier ?? '–'} label={mode.label ?? 'mode'} tip={modeTip(mode) ?? undefined} />
        <LocTile run={run} />
        <StatTile value={run.dims.run.length} suffix={`of ${meta.dimensions.length}`} label="dimensions" />
        {detail.inCoverage && run.evidenceId && <ReadsTile key={`${rowId}|${run.runId}`} rowId={rowId} runId={run.runId} />}
        <StatTile
          value={tokens === null ? '–' : compactNumber(tokens)}
          label="input tokens"
          tip={run.cost ? `${run.cost.agents} agents: auditors + skeptics` : undefined}
        />
        {prior ? (
          <StatTile
            value={
              // The spec labels this tile "prior run" with no ›, so the value is the link rather than the whole tile.
              <a href={routeHref({ view: 'run', rowId, runId: prior.runId })}>
                {formatDay(prior.runDay, today)}
                {priorTime && <i> {priorTime}</i>}
              </a>
            }
            label="prior run"
          />
        ) : (
          <StatTile value="–" label="prior run" tip="This is the repo's first run record." />
        )}
        {detail.hasReport && (
          <StatTile
            className="rv-st-report"
            value={
              <>
                <FileIcon />
                Report
              </>
            }
            label="markdown"
            href={`/api/rows/${encodeURIComponent(rowId)}/runs/${encodeURIComponent(run.runId)}/report`}
            newTab
            tip="Opens the run's markdown report in a new tab"
          />
        )}
      </div>
    </section>
  );
}
