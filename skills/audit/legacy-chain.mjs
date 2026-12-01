// One hop of a legacy import chain, pure (no I/O): the reports' order and runIds, one schema-1 run record built from a parsed report (legacy-parse's
// `parseReport` shape) and its predecessor's findings, and the report's warnings. The spec's *Record fields*, *Ids and first-seen across the chain*,
// *Findings a partial run did not look at* and *Warnings* sections are the contract
// (docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md).

import { DIMENSIONS } from "./dimensions.mjs";
import { countSeverities } from "./grade.mjs";
import { CARRIED_REASONS, SCHEMA, STATUSES } from "./runjson.mjs";

// Statuses and the carried reason are runjson.mjs's own, so a rename there fails here at load instead of in validateRun.
const known = (list, name) => {
  if (!list.includes(name)) throw new Error(`legacy-chain: ${name} is not one of ${list.join(" | ")}`);
  return name;
};
const OPEN = new Set(["new", "still-open", "carried-unchanged", "carried-not-run"].map((s) => known(STATUSES, s)));
const CARRIED_NOT_RUN = known(STATUSES, "carried-not-run");
const DIMENSION_NOT_RUN = known(CARRIED_REASONS, "dimension not run");
// Only *Still open* and *Resolved* rows are the predecessor's findings, so only they are matched.
const MATCHED_SECTIONS = new Set(["still-open", "resolved"]);
const SECTION_ORDER = ["critical", "important", "minor", "still-open", "resolved", "refuted"];
const NEAR = 3; // SKILL.md §4: "within ±3 lines"
const PER_DAY = 100; // two-digit NN in the runId
const NAME_RE = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?-audit(?:-(\d+))?\.(?:md|json)$/;

/** `<day>[-N]-audit[-N].md` → its date and N, the number in either position (1 when absent). */
export function orderKey(name) {
  const m = NAME_RE.exec(name);
  return { date: m ? m[1] : "", n: Number(m?.[2] ?? m?.[3] ?? 1) };
}

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Oldest first: by date, then N, then the name as a string. */
export function orderReports(names) {
  return [...names].sort((a, b) => {
    const ka = orderKey(a);
    const kb = orderKey(b);
    return byString(ka.date, kb.date) || ka.n - kb.n || byString(a, b);
  });
}

/** name → `<YYYYMMDD>T0000<NN>-nogit`, NN the 0-based position within its day; `null` past the day's 100th (the CLI's failure). */
export function runIds(orderedNames) {
  const ids = chainRunIds(orderedNames);
  return new Map(orderedNames.map((name, i) => [name, ids[i]]));
}

/** The runIds of a whole chain, one per entry in chain order (names may repeat across folders): NN counts that day's entries so far. */
export function chainRunIds(orderedNames) {
  const perDay = new Map();
  return orderedNames.map((name) => {
    const { date } = orderKey(name);
    const k = perDay.get(date) ?? 0;
    perDay.set(date, k + 1);
    return k < PER_DAY ? `${date.replaceAll("-", "")}T0000${String(k).padStart(2, "0")}-nogit` : null;
  });
}

const inDimensionOrder = (dims) => DIMENSIONS.filter((d) => dims.includes(d)).concat(dims.filter((d) => !DIMENSIONS.includes(d)));
const hasLine = (x) => typeof x?.line === "number";
const overlaps = (a, b) => a[0] <= b[1] && b[0] <= a[1];

/**
 * Distance from a point (with an optional range) to a predecessor finding (with its optional range aid) when they are near enough — lines within
 * ±3, or the ranges overlap — else `null`. The distance is the line difference, for "nearest line" ties.
 */
function near(line, range, f, aid) {
  if (typeof line !== "number" || !hasLine(f)) return null;
  const d = Math.abs(line - f.line);
  return d <= NEAR || overlaps(range ?? [line, line], aid?.range ?? [f.line, f.line]) ? d : null;
}

/**
 * Row index → predecessor index. Each tier runs over every still-unmatched row before the next starts; within a tier, pairs go nearest line
 * first, then first row in report order, and each predecessor finding is taken at most once.
 */
function match(rows, open, aids) {
  const matched = new Map();
  const taken = new Set();
  const runTier = (distance) => {
    const pairs = [];
    rows.forEach((r, ri) => {
      if (!MATCHED_SECTIONS.has(r.section) || matched.has(ri)) return;
      open.forEach((f, pi) => {
        if (taken.has(pi)) return;
        const d = distance(r, f, pi);
        if (d !== null) pairs.push({ ri, pi, d });
      });
    });
    pairs.sort((a, b) => (a.d === b.d ? 0 : a.d - b.d) || a.ri - b.ri || a.pi - b.pi);
    for (const { ri, pi } of pairs) {
      if (matched.has(ri) || taken.has(pi)) continue;
      matched.set(ri, pi);
      taken.add(pi);
    }
  };
  // Tier 1: the row's `(was file:line)` names the predecessor finding.
  runTier((r, f) => (r.was && r.was.file === f.file ? near(r.was.line, undefined, f, aids.get(f.id)) : null));
  // Tier 2: same file, lines within ±3 or ranges overlapping.
  runTier((r, f) => (r.file === f.file ? near(r.line, r.range, f, aids.get(f.id)) : null));
  // Tier 3: same file and a shared dimension holding exactly one predecessor finding still unmatched after tiers 1 and 2.
  const left = new Map();
  open.forEach((f, pi) => {
    if (taken.has(pi)) return;
    for (const dim of f.dimensions) left.set(`${f.file}\n${dim}`, (left.get(`${f.file}\n${dim}`) ?? 0) + 1);
  });
  runTier((r, f) => {
    const sole = r.file === f.file && r.dimensions.some((dim) => f.dimensions.includes(dim) && left.get(`${f.file}\n${dim}`) === 1);
    if (!sole) return null;
    return hasLine(r) && hasLine(f) ? Math.abs(r.line - f.line) : Infinity;
  });
  return matched;
}

/** One record finding: run-json's fields only, `line` omitted when there is none, empty texts as `""`. */
function recordFinding(src, { id, status, reason, firstSeen, cited }) {
  return {
    id, severity: src.severity, dimensions: src.dimensions, file: src.file, ...(hasLine(src) && { line: src.line }), claim: src.claim,
    evidence: src.evidence ?? "", failureScenario: src.failureScenario ?? "", verification: src.verification ?? "", status, ...(reason && { reason }),
    firstSeen, cited, ...(src.fix !== undefined && { fix: src.fix }),
  };
}

/**
 * The schema-1 record for one parsed report. `aids` maps a finding id to the line range the record cannot hold, for the next hop's matching;
 * `unmatched` counts the *Still open* / *Resolved* rows that matched no predecessor finding.
 */
export function buildRecord({ parsed, name, date, runId, repo, scope, reportPath, priorReport, predecessor, importedAt }) {
  const card = parsed.card;
  const rowOf = (dim) => card.find((c) => c.dim === dim);
  const ran = inDimensionOrder([...new Set(card.filter((c) => c.grade).map((c) => c.dim))]);
  const skipped = inDimensionOrder([...new Set(card.filter((c) => !c.grade).map((c) => c.dim))])
    .map((dim) => ({ dim, reason: rowOf(dim).note.replace(/^Skipped:\s*/i, "") }));
  const dimensions = Object.fromEntries(ran.map((dim) => {
    const { grade, C, I, M, note } = rowOf(dim);
    return [dim, { grade, C, I, M, summary: note, buckets: null }];
  }));

  const rank = (r) => SECTION_ORDER.indexOf(r.section);
  const rows = parsed.rows.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map(({ r }) => r);
  const prevAids = predecessor?.aids ?? new Map();
  const open = (predecessor?.findings ?? []).filter((f) => OPEN.has(f.status));
  const matched = match(rows, open, prevAids);

  const aids = new Map();
  let n = 0;
  let unmatched = 0;
  const findings = rows.map((r, ri) => {
    const prior = matched.has(ri) ? open[matched.get(ri)] : null;
    const fromPrior = MATCHED_SECTIONS.has(r.section);
    if (fromPrior && !prior) unmatched++;
    const id = prior ? prior.id : `F-${runId}-${++n}`;
    const firstSeen = prior ? prior.firstSeen ?? predecessor.date : fromPrior ? predecessor?.date ?? date : date;
    if (r.range) aids.set(id, { range: r.range });
    return recordFinding(r, { id, status: r.status, reason: r.reason, firstSeen, cited: [{ path: r.file }] });
  });

  // A partial run did not look at the predecessor's other dimensions: what it neither matched nor ran is carried, as reconcile.mjs does.
  const taken = new Set(matched.values());
  open.forEach((f, pi) => {
    if (taken.has(pi) || f.dimensions.some((dim) => ran.includes(dim))) return;
    const cited = (f.cited ?? [{ path: f.file }]).map(({ path }) => ({ path }));
    findings.push(recordFinding(f, { id: f.id, status: CARRIED_NOT_RUN, reason: DIMENSION_NOT_RUN, firstSeen: f.firstSeen ?? predecessor.date, cited }));
    if (prevAids.has(f.id)) aids.set(f.id, prevAids.get(f.id));
  });

  const seenIds = new Set();
  for (const { id } of findings) {
    if (seenIds.has(id)) throw new Error(`duplicate finding id ${id}`);
    seenIds.add(id);
  }

  const census = parsed.header.census ?? {};
  const run = {
    schema: SCHEMA, imported: { from: name, at: importedAt }, runId, repo, scope, commit: null, date, tier: parsed.header.tier ?? null, serial: false,
    mode: {}, dims: { run: ran, skipped }, priorReport: priorReport ?? null, reportPath, overall: parsed.overall,
    census: { files: census.files ?? null, loc: census.loc ?? null, topLanguages: census.topLanguages ?? [], deadCode: null, stamps: [] },
    notCovered: parsed.notCovered, unparsed: parsed.unparsed, dimensions, findings, cost: null,
  };
  return { run, aids, unmatched };
}

const cim = ({ C, I, M }) => `${C}/${I}/${M}`;

/** The spec's four warnings, one string each, in a fixed order; empty when the report imported cleanly. */
export function warnings(run, parsed, unmatched) {
  const out = [];
  const differ = run.dims.run.flatMap((dim) => {
    const got = countSeverities(run.findings, dim); // run-json's counting rule: new, still-open and carried-unchanged
    const card = run.dimensions[dim];
    return cim(got) === cim(card) ? [] : [`${dim} card ${cim(card)}, parsed ${cim(got)}`];
  });
  if (differ.length) out.push(`report card C/I/M differs from the parsed findings: ${differ.join("; ")}`);
  if (unmatched > 0) out.push(`${unmatched} Still open / Resolved row(s) matched no predecessor finding`);
  if (parsed.unparsed.length) out.push(`${parsed.unparsed.length} unparsed line(s)`);
  const missing = [parsed.header.tier == null && "tier", parsed.header.census?.files == null && "census figures"].filter(Boolean);
  if (missing.length) out.push(`header names no ${missing.join(" and no ")}`);
  return out;
}
