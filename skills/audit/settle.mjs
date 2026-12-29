#!/usr/bin/env node
// settle.mjs — step 4 of /audit: the auditors' lines become findings.json. The session keeps one judgment, whether a new finding close to a prior one is the
// same defect, and dispatches the skeptics; the rest is this script's (every session used to write it by hand, #428).
//
// CLI: node settle.mjs plan --state <dir> [--prior <run.json>]
//        reads findings-raw.md, priors-routed.json, scope.json and the prior; writes settle.json and one prompt per skeptic in skeptics/. Prints the counts,
//        `<target> <prompt path>` per skeptic still to send, each open `question <id>` with both claims, `unparsed <line>`,
//        and `no answer <block>` for a reply with no finding line and no `No findings.` in it, which `write` refuses. While there is one it names no skeptic: a
//        verdict is kept by its target's place, and the retried reply can put another finding there.
//      node settle.mjs answer --state <dir> <question id>=same|different …     adds to settle-answers.json; the ids are those of settle.json
//      node settle.mjs write --state <dir> [--prior <run.json>] [--scenarios <file>]
//        writes findings.json from the same inputs, the answers, findings-verified.md and `{"<target>": {"failureScenario", "fix"?}}`; prints `unparsed` again.
//   --prior is the file reconcile.mjs got. A second run of any of them changes nothing.
//   Exit 1: a planned shard has no block, an input cannot be read, or `write` still misses something, each named; nothing is written. 2: a usage error.
//
// What makes two lines one finding:
//   - lines of different auditors in one file, at most 3 lines from the finding that is kept: the higher severity, then the longer evidence. Never chained. An
//     auditor that writes two lines means two defects. Step 2's no-test-infrastructure line folds with none: a skeptic could refute the finding it went into.
//   - a prior an auditor was handed, when a `still-open` line is that close to it or a line's evidence ends with `(was <file>:<line>)`.
//   - a new line that is only close to a prior is never matched here: two bugs in neighbouring lines are not one finding, so it is a question.
// A prior of route `auditor` is `resolved` only when no line confirmed it and every question about it was answered `different`, or when the skeptic refuted the
// very line that was it.
//
// What a finding means for a prior that one of its lines is. The skeptic read the kept line only, so that line decides (`rulingOf`):
//   the kept line, about this prior      | the finding is a Minor, or upheld              | the finding is refuted
//   is it: its evidence or `same`        | it stands for the prior                        | the defect was refuted: only a folded Minor still confirms it
//   answered `different`                 | it keeps its own entry, folded lines confirm   | the same, and its entry is `refuted`
//   not asked about, names no such prior | it stands for the prior                        | it keeps its own `refuted` entry, folded lines confirm
// A folded line that confirms its prior does so in its own words and takes its dimension along.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { FINDING_LINE, verdictLines, verdictPrefix } from "./collect.mjs";
import { DIMENSIONS, isScriptDim } from "./dimensions.mjs";
import { codegraphLine } from "./dispatch.mjs";
import { gitSafe } from "./git.mjs";
import { blockHeader } from "./pairs.mjs";
import { checkFindingIds, recheckStatus } from "./reconcile.mjs";
import { SEVERITIES } from "./run-schema.mjs";
import { hasLineBreak, oneLine } from "./source-paths.mjs";

const USAGE = "usage: settle.mjs plan --state <dir> [--prior <run.json>]\n" +
  "       settle.mjs answer --state <dir> <question id>=same|different ...\n" +
  "       settle.mjs write --state <dir> [--prior <run.json>] [--scenarios <file>]";
const STILL_OPEN = "still-open";
const NEAR = 3;
/** A line that says a known finding still holds, also one whose fields cannot be told apart. */
const CONFIRMS = /^still-open\b/;
/** The most finding lines one reply may hold (references/dimensions.md): an auditor that wrote as many may have dropped a confirmation. */
const LINE_CAP = 15;
const DIFF_LINES = 400;
/** The routes census-findings.mjs settles in its own merge. */
const MERGED_LATER = new Set(["census", "left-scope"]);
const CENSUS_VERIFIED = "census-verified";
const CONFIRMED = "re-checked by its auditor";
const NOT_CHECKED = "not re-checked";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Compares two arrays of keys, the first difference deciding. */
const compareKeys = (a, b) => a.reduce((found, key, i) => found || compare(key, b[i]), 0);
const inOrder = (dims) => [...new Set(dims)].sort((a, b) => DIMENSIONS.indexOf(a) - DIMENSIONS.indexOf(b));
const isHigh = (f) => f.severity !== "Minor";
/** Step 2's own finding: a number the census measured, which no skeptic can refute. */
const isCensusFact = (f) => f.claim.startsWith("No test infrastructure:") && f.evidence.startsWith("census tests.testFileCount=0");

// ---- parse ----

const PIPES = /`[^`]*`|\\\||\|/g;
/** The `(was <file>:<line>)` that ends an evidence. Parentheses in the path are balanced, so an earlier "(was " that closes before the end is never it. */
const WAS = /\(was\s+`?((?:[^`()]|\([^()]*\))+?):(\d+)(?:-\d+)?`?\)\.?$/;
/** A reply without findings; references/edge-cases.md takes the second as an answer too. */
const CLEAN = /^(?:No findings\.?$|\W*not applicable\b)/i;

/** The dimension and shard a `### ` line of findings-raw.md names, or null for any other line. */
function headerOf(line) {
  const m = line.startsWith("### ") ? /^(\S+)(?: · shard (\d+)\/(\d+))?$/.exec(line.slice(4)) : null;
  return m && DIMENSIONS.includes(m[1]) ? { dim: m[1], k: Number(m[2] ?? 1), m: Number(m[3] ?? 1) } : null;
}

/** The fields of one finding line, or null when they cannot be told apart. The first four pipes outside `\|` and code spans separate them. */
function fieldsOf(text) {
  const cuts = [...text.matchAll(PIPES)].filter((m) => m[0] === "|").slice(0, 4).map((m) => m.index);
  if (cuts.length < 4) return null;
  const [severity, dimension, at, claim, evidence] = [-1, ...cuts].map((cut, i) => text.slice(cut + 1, cuts[i]).trim());
  const place = /^(.+?):(\d+)\b/.exec(at.replaceAll("`", "").replace(/^\.\//, ""));
  if (!place || !(SEVERITIES.includes(severity) || severity === STILL_OPEN)) return null;
  const plain = (field) => field.replaceAll("\\|", "|");
  return { severity, dimension, file: place[1], line: Number(place[2]), claim: plain(claim), evidence: plain(evidence) };
}

/**
 * findings-raw.md taken apart. A line's `block` is its header; its dimension is the block's, or its own field when it stands under none.
 * @param {string} text
 * @returns {{ lines: object[], unparsed: string[], blocks: Map<string, { dim: string, k: number, m: number, count: number, answered: boolean }>,
 *   loose: { raw: string, block: string }[] }} `count` is a block's number of finding lines; it is `answered` when an auditor's line could be read or the reply
 *   says there is none; `loose` are the `unparsed` lines with their block
 */
export function parseRaw(text) {
  const blocks = new Map();
  const lines = [];
  const loose = [];
  let header = "";
  const seen = new Set();
  for (const raw of text.split("\n").map((l) => l.trimEnd())) {
    const block = headerOf(raw);
    if (block) {
      header = raw;
      if (!blocks.has(raw)) blocks.set(raw, { ...block, count: 0, answered: false });
      continue;
    }
    // checkpoint.mjs run twice files a block twice.
    const key = `${header}\n${raw}`;
    if (raw === "" || seen.has(key)) continue;
    seen.add(key);
    const current = blocks.get(header);
    if (current && CLEAN.test(raw.trim())) current.answered = true;
    if (raw.trim() === "No findings.") continue;
    if (current && FINDING_LINE.test(raw)) current.count++;
    const fields = fieldsOf(raw);
    const dims = current ? [current.dim] : (fields?.dimension.split("+") ?? []).filter((d) => DIMENSIONS.includes(d));
    if (!fields || dims.length === 0) {
      loose.push({ raw, block: header });
      continue;
    }
    if (current && !isCensusFact(fields)) current.answered = true;
    const was = WAS.exec(fields.evidence);
    lines.push({ ...fields, dims, block: header, order: lines.length, raw, was: was && { file: was[1], line: Number(was[2]) } });
  }
  return { lines, unparsed: loose.map((l) => l.raw), blocks, loose };
}

/** The headers of the blocks this run planned. */
function plannedBlocks(scope, { blocks, lines }) {
  const planned = [];
  for (const [dim, { shards }] of Object.entries(scope.dims)) {
    if (isScriptDim(dim)) continue;
    const plain = blockHeader({ dim });
    // Step 2 files this one under a plain header, however many shards scope.json planned.
    if (lines.some((f) => f.block === plain && isCensusFact(f))) continue;
    // Without planned shards the lists were the session's own: the blocks that stand say how many there are.
    const m = shards ? shards.length : blocks.has(plain) ? 1 : Math.max(1, ...[...blocks.values()].filter((b) => b.dim === dim).map((b) => b.m));
    for (let k = 1; k <= Math.max(1, m); k++) planned.push(blockHeader({ dim, k, m }));
  }
  return planned;
}

/** Eight characters that stand for `text` in an id or a file name. */
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 8);

// ---- dedupe and priors ----

/** Lines between two places. A prior read from an old report may have no line number: its file is all there is to go by. */
const distance = (a, b) => (a.file !== b.file ? Infinity : a.line === undefined || b.line === undefined ? NEAR : Math.abs(a.line - b.line));

/** Whether the auditor of `block` was handed the priors of `route`; one without a shard went to every shard of its dimension. */
const handedTo = (block, { dim, shard }) => block?.dim === dim && (shard === undefined || block.k === shard);

/** The new lines as findings: each keeps one line and lists all of its `lines`. */
function dedupe(lines) {
  const best = [...lines].sort((a, b) => compareKeys(
    [SEVERITIES.indexOf(a.severity), -a.evidence.length, a.order], [SEVERITIES.indexOf(b.severity), -b.evidence.length, b.order]));
  const kept = [];
  for (const line of best) {
    const [home] = kept.filter((f) => distance(f, line) <= NEAR && !f.lines.some((l) => l.block === line.block))
      .sort((a, b) => distance(a, line) - distance(b, line));
    if (home) home.lines.push(line);
    else kept.push({ ...line, lines: [line] });
  }
  return kept;
}

/**
 * How well `line` names prior `p`, as sort keys, or null when it does not. First a `still-open` line, which no skeptic can refute; then a prior its auditor was
 * handed; then how sure the place is: 0 the line's own with the same claim, 1 the one `(was …)` names, 2 the line's own, 3 only close; then the same claim,
 * `(was …)`, the nearest line and the order of priors-routed.json. Only a `still-open` line may match by its own place.
 */
function fit(line, p, blocks) {
  const moved = line.was ? distance(line.was, p) : Infinity;
  const own = line.severity === STILL_OPEN ? distance(line, p) : Infinity;
  const best = Math.min(moved, own);
  if (best > NEAR) return null;
  const sameClaim = p.claim === line.claim;
  const sure = own === 0 && sameClaim ? 0 : moved === 0 ? 1 : own === 0 ? 2 : 3;
  const handed = handedTo(blocks.get(line.block), p.route);
  return [line.severity === STILL_OPEN ? 0 : 1, handed ? 0 : 1, sure, sameClaim ? 0 : 1, moved <= NEAR ? 0 : 1, best, p.order, line.order];
}

/**
 * Gives each line its prior in `line.prior`. One auditor's lines are different defects, so each takes a prior of its own: a line whose priors are all taken
 * makes another one move to a further prior it fits. A `still-open` line still left has none; a new line whose `(was …)` repeats another's shares its prior.
 */
function matchPriors(lines, priors, blocks) {
  const pairs = lines.flatMap((line) => priors.map((p) => ({ line, p, keys: fit(line, p, blocks) }))).filter((x) => x.keys)
    .sort((a, b) => compareKeys(a.keys, b.keys));
  const holders = new Map();
  const slot = ({ line, p }) => `${line.block}\n${p.id}`;
  const give = (pair) => {
    pair.line.prior = pair.p;
    holders.set(slot(pair), pair);
    return true;
  };
  for (const pair of pairs) if (!pair.line.prior && !holders.has(slot(pair))) give(pair);

  const place = (line, tried) => pairs.filter((x) => x.line === line).some((pair) => {
    if (tried.has(pair.p)) return false;
    tried.add(pair.p);
    const holder = holders.get(slot(pair));
    // A line at its own place with its own claim is this prior and never moves, nor does a `still-open` one for a new line.
    if (holder && (holder.keys[2] === 0 || holder.keys[0] < pair.keys[0] || !place(holder.line, tried))) return false;
    return give(pair);
  });
  for (const line of lines) {
    if (!line.prior && !place(line, new Set()) && line.severity !== STILL_OPEN) line.prior = pairs.find((x) => x.line === line)?.p;
  }
}

const rankKeys = (f) => [SEVERITIES.indexOf(f.severity), DIMENSIONS.indexOf(f.dims[0]), f.file, f.line ?? 0];

/** Adds `target` to findings in rank order, then to the lines folded into them: `<file>:<line>`, with `#2`, `#3` for further ones on the same line. */
function nameTargets(findings) {
  const used = new Map();
  for (const f of [...findings, ...findings.flatMap((f) => f.lines.slice(1))]) {
    const at = oneLine(`${f.file}:${f.line}`); // a target is printed and typed back
    const n = (used.get(at) ?? 0) + 1;
    used.set(at, n);
    f.target = n === 1 ? at : `${at}#${n}`;
  }
}

/**
 * Everything the inputs settle by themselves. Pure.
 * @param {{ raw: string, routed: object[], priorRun: { findings: object[] } | null, scope: object }} input
 * @returns {{ missing: string[], unanswered: string[], unparsed: string[], blocks: Map, priors: object[], confirmed: Map<string, object>, findings: object[],
 *   questions: object[] }}
 *   `missing` and `unanswered` name planned blocks, without their `### `; `priors` are the routed ones this script settles; `confirmed` holds the
 *   `still-open` line per prior id; a finding's `priors` are those the evidence of its lines names, its `home` the confirmed prior a Minor folds into unless a
 *   question makes it another one; a question's `line` is the one close to its prior, of `finding`, or `raw`, a line that found no prior
 */
export function settle({ raw, routed, priorRun, scope }) {
  const parsed = parseRaw(raw);
  const byId = new Map((priorRun?.findings ?? []).map((f) => [f.id, f]));
  const priors = routed.filter((r) => !MERGED_LATER.has(r.route)).map((r, order) => {
    if (!priorRun) throw new Error(`--prior is required: priors-routed.json holds ${r.id}`);
    if (!byId.has(r.id)) throw new Error(`the prior has no finding ${r.id}`);
    return { ...byId.get(r.id), route: r, order };
  });
  const handed = priors.filter((p) => p.route.route === "auditor");
  matchPriors(parsed.lines, handed, parsed.blocks);

  const old = parsed.lines.filter((l) => l.severity === STILL_OPEN);
  const loose = [...parsed.loose, ...old.filter((l) => !l.prior).map((l) => ({ raw: l.raw, block: l.block, line: l }))];
  const standing = old.filter((l) => l.prior);
  const confirmed = new Map();
  for (const l of standing) {
    const first = confirmed.get(l.prior.id);
    if (first) first.dims = inOrder([...first.dims, ...l.dims]);
    else confirmed.set(l.prior.id, l);
  }

  const fresh = parsed.lines.filter((l) => l.severity !== STILL_OPEN);
  const findings = [true, false].flatMap((fact) => dedupe(fresh.filter((l) => isCensusFact(l) === fact)));
  for (const f of findings) {
    f.dims = inOrder(f.lines.flatMap((l) => l.dims));
    f.priors = [...new Set(f.lines.map((l) => l.prior).filter(Boolean))];
    const beside = isHigh(f) || f.priors.length ? [] : standing.filter((l) => distance(l, f) <= NEAR && !f.lines.some((x) => x.block === l.block));
    f.home = beside.sort((a, b) => distance(a, f) - distance(b, f))[0]?.prior;
  }
  findings.sort((a, b) => compareKeys([...rankKeys(a), a.order], [...rankKeys(b), b.order]));
  nameTargets(findings);

  const isNear = (l, p) => [p, ...standing.filter((x) => x.prior === p)].some((at) => distance(l, at) <= NEAR);
  const mayBe = (l, p) => l.was?.file === p.file || isNear(l, p);
  // The priors that stay open whatever a skeptic says. One that only a kept Critical or Important line names is resolved when that line is refuted, and so is
  // one that only such a line folded into it names, when the kept line is that prior too or an answer may say so.
  const falls = (l, kept) => isHigh(l) && l.prior && (kept.prior ? kept.prior === l.prior : mayBe(kept, l.prior));
  const lasting = (f) => (isHigh(f) ? f.lines.slice(1).filter((l) => !falls(l, f.lines[0])) : f.lines);
  const named = new Set([...standing, ...findings.flatMap(lasting)].map((l) => l.prior?.id));
  const isClose = (l, p) => (named.has(p.id) ? isNear(l, p) : mayBe(l, p));
  // A line whose evidence names its prior is settled; one folded beside it is not, least of all the kept line, the only one the skeptic reads.
  const questions = findings.flatMap((f) => f.lines.filter((l) => !l.prior).flatMap((l) => handed
    .filter((p) => (!named.has(p.id) || (isHigh(l) && (l === f.lines[0] || !f.priors.includes(p)))) && isClose(l, p))
    .map((p) => ({ id: `${p.id}@${l.target ?? f.target}`, prior: p, finding: f, line: l }))));
  for (const { raw: text, block, line } of loose.filter((l) => CONFIRMS.test(l.raw) || WAS.test(l.raw))) {
    for (const p of handed.filter((x) => !named.has(x.id) && handedTo(parsed.blocks.get(block), x.route) && text.includes(x.file))) {
      questions.push({ id: `${p.id}@unparsed-${digest(`${block}\n${text}`)}`, prior: p, line, raw: text });
    }
  }
  const planned = plannedBlocks(scope, parsed);
  const names = (test) => planned.filter((header) => test(parsed.blocks.get(header))).map((header) => header.slice(4));
  return {
    missing: names((b) => !b), unanswered: names((b) => b && !b.answered), unparsed: loose.map((l) => l.raw), blocks: parsed.blocks, priors, confirmed,
    findings, questions,
  };
}

// ---- skeptics ----

/** Who needs a skeptic: every Critical and Important finding, then every re-check. */
const skepticTargets = ({ findings, priors }) => [
  ...findings.filter((f) => isHigh(f) && !isCensusFact(f)).map((f) => ({ target: f.target, isPrior: false, finding: f })),
  ...priors.filter((p) => p.route.route === "recheck").map((p) => ({ target: p.id, isPrior: true, finding: p })),
];

/** The change that deleted `rel`, cut to DIFF_LINES and fenced by more backticks than it holds, so nothing in it reads as the prompt's own text. */
function deletion(repo, rel) {
  let diff = "";
  try {
    diff = gitSafe(repo, ["log", "--diff-filter=D", "-1", "-p", "--no-color", "--no-textconv", "--no-ext-diff", "--", `:(literal)${rel}`], {
      encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  } catch {
    // not a git repo, or no commit yet
  }
  const lines = diff.split("\n");
  const cut = lines.length > DIFF_LINES ? `\n(cut: ${lines.length - DIFF_LINES} more lines)` : "";
  if (!diff) return "deleted, not in git history";
  const patch = lines.slice(0, DIFF_LINES).join("\n") + cut;
  const fence = "`".repeat((patch.match(/`+/g) ?? []).reduce((length, run) => Math.max(length, run.length + 1), 3));
  return `${fence}\n${patch}\n${fence}`;
}

function skepticPrompt({ finding: f, isPrior }, repo) {
  const cited = isPrior ? [...new Set([f.file, ...(f.cited ?? []).map((c) => c.path)])] : [];
  // A prior's fields come from the checkout's committed record, so each is held to its own place in the text.
  const [at, claim, evidence] = [f.line === undefined ? f.file : `${f.file}:${f.line}`, f.claim, f.evidence ?? ""].map((v) => oneLine(String(v)));
  return [
    `Re-read the code around \`${at}\` in \`${repo}\`. A prior auditor claims: "${claim}". Its
stated evidence: "${evidence}". Your job is to **refute** this, not to confirm it — read the
actual lines, and follow the callers when the claim depends on them. Default to REFUTED
whenever you are uncertain: an unproven finding is worse than a missing one. Reply with
exactly one line and nothing else — \`UPHELD | <reason>\` or \`REFUTED | <reason>\`. If the
code you read contains a secret value (key, password, token), your reason names its
identifier and writes the value as \`<REDACTED>\` — never the value itself.`,
    fs.statSync(path.join(repo, ".codegraph"), { throwIfNoEntry: false })?.isDirectory() && codegraphLine(repo),
    ...cited.filter((rel) => !fs.existsSync(path.join(repo, rel)))
      .map((rel) => `\`${oneLine(rel)}\` has since been deleted; here is the change that removed it.\n\n${deletion(repo, rel)}`),
  ].filter(Boolean).join("\n\n") + "\n";
}

/** A target's prompt file. The digest keeps apart two targets that read the same once the characters a file name cannot hold are gone. */
function promptFile(state, target) {
  return path.join(state, "skeptics", `${target.replace(/[^\w.-]+/g, "-").slice(-80)}-${digest(target)}.md`);
}

/** The verdict that stands for a target, or undefined. */
const verdictOf = (verified, { target, isPrior }) => verdictLines(verified, verdictPrefix(target, isPrior))[0];

// ---- findings.json ----

/** The files a finding cites: its own, then each path of `versions` the evidence names with a line. A path may hold spaces and brackets. */
function citedIn(f, versions) {
  const text = f.evidence.replace(WAS, "");
  const inName = (i) => i >= 0 && /[\w./@-]/.test(text[i]);
  const paths = [f.file];
  for (const { index: end } of text.matchAll(/:\d/g)) {
    // The longest known path that ends here and is not the tail of a longer name.
    for (let start = Math.max(0, end - 400); start < end; start++) {
      if (inName(start - 1) && !(text.slice(start - 2, start) === "./" && !inName(start - 3))) continue;
      const rel = text.slice(start, end);
      if (!Object.hasOwn(versions, rel)) continue;
      paths.push(rel);
      break;
    }
  }
  return paths;
}

const citedPaths = (p) => (p.cited?.length ? p.cited.map((c) => c.path) : [p.file]);

/** One object of findings.json. Its evidence loses the closing `(was …)`: the next run's auditor would restate it, and it would name a place long left. */
const entry = (f, { fix, failureScenario = "", verification, cited, status, reason, priorId }) => ({
  dimensions: f.dims ?? f.dimensions, severity: f.severity, file: f.file, line: f.line, claim: f.claim, evidence: (f.evidence ?? "").replace(WAS, "").trimEnd(),
  ...(fix ? { fix } : {}), failureScenario, verification, cited: [...new Set(cited)].map((rel) => ({ path: rel })), status,
  ...(reason ? { reason } : {}), ...(priorId ? { priorId } : {}),
});

/** A prior's outcome in its own words. */
const priorEntry = (p, outcome) => entry(p, { cited: citedPaths(p), priorId: p.id, ...outcome });

/** The outcome of a prior nobody read again, by its route. */
const CARRIED = {
  "carried-unchanged": { verification: NOT_CHECKED },
  "carried-deferred": { verification: `${NOT_CHECKED} — over this run's read budget` },
  "carried-not-run": { verification: NOT_CHECKED, reason: "dimension not run" },
};

/**
 * findings.json, or what is still missing for it. Pure.
 * @param {ReturnType<typeof settle>} settled
 * @param {{ answers: Record<string, string>, verified: string, scenarios: Record<string, { failureScenario?: string, fix?: string }>, versions: object }} input
 *   `verified` is the text of findings-verified.md
 * @returns {{ problems: string[], findings: object[] }}
 */
export function outcomes(settled, { answers, verified, scenarios, versions }) {
  const { findings, priors, confirmed, questions, blocks, unanswered } = settled;
  const verdicts = new Map(skepticTargets(settled).map((t) => [t.target, verdictOf(verified, t)]));
  const upheld = (f) => isHigh(f) && verdicts.get(f.target)?.verdict !== "REFUTED";
  const scenario = (f) => String(scenarios[f.target]?.failureScenario ?? "").trim();
  const problems = [
    ...unanswered.map((name) => `no answer: ${name}`),
    ...questions.filter((q) => !answers[q.id]).map((q) => `unanswered question: ${q.id}`),
    ...[...verdicts].filter(([, v]) => !v).map(([target]) => `no verdict: ${target}`),
    ...findings.filter((f) => verdicts.get(f.target)?.verdict === "UPHELD" && !scenario(f)).map((f) => `no failure scenario: ${f.target}`),
  ];
  if (problems.length) return { problems, findings: [] };

  const out = [];
  /** A finding in its own words; `more` is what a prior it stands for adds. */
  const ownEntry = (f, status, { cited = [], dims = dimsOf(f), ...more } = {}) => entry({ ...f, dims }, {
    fix: scenarios[f.target]?.fix, failureScenario: isHigh(f) ? scenario(f) : "",
    verification: isCensusFact(f) ? CENSUS_VERIFIED : verdicts.get(f.target)?.reason ?? "unverified",
    cited: [...citedIn(f, versions), ...cited], status, ...more,
  });
  /** A prior confirmed by `line`: the auditor's new words and place, the prior's severity. */
  const confirmedEntry = (p, line) => entry({ ...line, severity: p.severity, dims: inOrder([...p.dimensions, ...line.dims]) }, {
    verification: CONFIRMED, status: STILL_OPEN, cited: citedPaths(p).includes(line.file) ? citedPaths(p) : [line.file, ...citedPaths(p)], priorId: p.id,
  });
  const blocksOf = (route) => [...blocks.values()].filter((b) => handedTo(b, route));
  const isSame = (q) => answers[q.id] === "same";
  /** Whether line `l` is prior `p`, by its evidence or by an answer. */
  const isPrior = (l, p) => l.prior === p || questions.some((q) => q.line === l && q.prior === p && isSame(q));
  /** The header's table for finding `f` and prior `p`: whether `f` stands for `p`, whether it is `spent`, with no entry of its own, and the folded lines that
   *  confirm `p` beside it. Null when no line of `f` is `p`. */
  const rulingOf = (f, p) => {
    const [kept, ...rest] = f.lines;
    const mine = rest.filter((l) => isPrior(l, p));
    const isIt = isPrior(kept, p);
    if (!isIt && !mine.length) return null;
    const isOther = questions.some((q) => q.line === kept && q.prior === p && !isSame(q));
    const stands = !isOther && (!isHigh(f) || upheld(f));
    return { f, stands, spent: stands || isIt, beside: stands ? [] : mine.filter((l) => !(isIt && isHigh(l))) };
  };
  const rulings = new Map(priors.map((p) => [p, findings.map((f) => rulingOf(f, p)).filter(Boolean)]));
  const ruled = [...rulings.values()].flat();
  const spent = new Set(ruled.filter((r) => r.spent).map((r) => r.f));
  const left = new Set(ruled.flatMap((r) => r.beside));
  /** The dimensions of the lines that stayed with `f`, and of those that are `p`, the prior it stands for. */
  const dimsOf = (f, p) => inOrder(f.lines.filter((l) => !left.has(l) || (p && isPrior(l, p))).flatMap((l) => l.dims));
  /** The `still-open` line of `p`, with the dimensions of the Minors that fold into it. */
  const standing = (p) => {
    const line = confirmed.get(p.id);
    return line && { ...line, dims: inOrder([...line.dims, ...folded.filter((f) => f.home === p).flatMap((f) => dimsOf(f))]) };
  };
  const folded = findings.filter((f) => f.home && !spent.has(f));
  const used = new Set();
  for (const p of priors) {
    const { route } = p.route;
    if (CARRIED[route]) {
      out.push(priorEntry(p, { status: route, ...CARRIED[route] }));
      continue;
    }
    if (route === "recheck") {
      const { verdict, reason } = verdicts.get(p.id);
      out.push(priorEntry(p, { status: recheckStatus(verdict), verification: reason, failureScenario: p.failureScenario }));
      continue;
    }
    const same = rulings.get(p);
    const standFor = same.filter((r) => r.stands).map((r) => r.f);
    const holds = standFor.filter(isHigh);
    const beside = same.flatMap((r) => r.beside);
    const late = questions.find((q) => !q.finding && q.prior === p && isSame(q));
    const line = standing(p) ?? late?.line;
    const minor = standFor.find((f) => !isHigh(f));
    // In rank order, so the first is the one with the highest severity.
    const winner = holds.find((f) => !used.has(f));
    const words = line ?? (minor && !used.has(minor) ? minor : holds.length || minor ? undefined : beside.find((l) => !used.has(l)));
    if (winner) {
      used.add(winner);
      const dims = inOrder([...p.dimensions, ...(line?.dims ?? []), ...[...holds, ...(minor ? [minor] : [])].flatMap((f) => dimsOf(f, p))]);
      out.push(ownEntry(winner, STILL_OPEN, { dims, cited: citedPaths(p), priorId: p.id }));
    } else if (words) {
      used.add(words);
      out.push({ ...confirmedEntry(p, words === minor ? { ...minor, dims: dimsOf(minor, p) } : words), failureScenario: p.failureScenario ?? "" });
    } else if (holds.length || minor || beside.length || late) {
      // The finding or the folded line already carries an earlier prior's id, or the line that confirms this one could not be read.
      out.push(priorEntry(p, { status: STILL_OPEN, verification: CONFIRMED, failureScenario: p.failureScenario }));
    } else if (same.length) {
      // The skeptic read this very defect and refuted it, so the prior is settled even when its own auditor never ran: only one nobody read is carried.
      out.push(priorEntry(p, { status: "resolved", verification: verdicts.get(same[0].f.target).reason, failureScenario: p.failureScenario }));
    } else if (!blocksOf(p.route).some((b) => b.answered)) {
      // Step 2 filed the no-test-infrastructure line and sent no auditor.
      out.push(priorEntry(p, { status: "carried-not-run", ...CARRIED["carried-not-run"] }));
    } else if (blocksOf(p.route).some((b) => b.count >= LINE_CAP)) {
      out.push(priorEntry(p, { status: "carried-not-run", verification: NOT_CHECKED, reason: "auditor at line cap" }));
    } else {
      out.push(priorEntry(p, { status: "resolved", verification: "its auditor re-checked it and no longer reports it", failureScenario: p.failureScenario }));
    }
  }
  for (const f of findings) if (!spent.has(f) && !folded.includes(f)) out.push(ownEntry(f, isHigh(f) && !upheld(f) ? "refuted" : "new"));
  const keys = (f) => [...rankKeys({ ...f, dims: f.dimensions }), f.priorId ?? "", f.claim];
  return { problems, findings: out.sort((a, b) => compareKeys(keys(a), keys(b))) };
}

// ---- the commands ----

const readIfThere = (file, fallback) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : fallback);

function readJson(file, fallback) {
  const text = fallback === undefined ? fs.readFileSync(file, "utf8") : readIfThere(file, fallback);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

const writeJson = (file, value) => writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

/** Reads what `plan` and `write` share. Throws when a planned shard has no block. */
function load(state, prior) {
  const scope = readJson(path.join(state, "scope.json"));
  const routed = readJson(path.join(state, "priors-routed.json"));
  const priorRun = prior === undefined ? null : readJson(prior);
  checkFindingIds(routed, priorRun?.findings ?? []);
  const settled = settle({ raw: readIfThere(path.join(state, "findings-raw.md"), ""), routed, priorRun, scope });
  if (settled.missing.length) throw new Error(`no block in findings-raw.md for: ${settled.missing.join(", ")}`);
  return { ...settled, versions: scope.versions ?? {}, verified: readIfThere(path.join(state, "findings-verified.md"), "") };
}

// The session acts on what stdout says line by line (`<target> <prompt path>` sends a skeptic), so no auditor's or record's text may start one.
const printUnparsed = (lines) => lines.forEach((line) => console.log(`unparsed ${oneLine(line)}`));

function plan({ state, prior }) {
  const { repo } = readJson(path.join(state, "manifest.json"));
  if (typeof repo !== "string") throw new Error("manifest.json has no repo path");
  if (hasLineBreak(repo)) throw new Error(`the repo path holds a line break: ${oneLine(repo)}`); // every prompt names it
  const settled = load(state, prior);
  const { findings, confirmed, unparsed } = settled;
  const waits = settled.unanswered.length > 0;
  const targets = (waits ? [] : skepticTargets(settled)).map((t) => ({ ...t, prompt: promptFile(state, t.target) }));
  const open = targets.filter((t) => !verdictOf(settled.verified, t));
  for (const t of open) writeAtomic(t.prompt, skepticPrompt(t, repo));
  const brief = ({ severity, file, line, claim }) => ({ severity, file, line, claim });
  const questions = settled.questions.map((q) => ({ id: q.id, prior: brief(q.prior), new: q.raw ?? brief(q.line) }));
  writeJson(path.join(state, "settle.json"), { targets: targets.map(({ target, prompt }) => ({ target, prompt })), questions, unparsed });

  const answers = readJson(path.join(state, "settle-answers.json"), "{}");
  const asked = questions.filter((q) => !answers[q.id]);
  const bySeverity = SEVERITIES.map((s) => `${findings.filter((f) => f.severity === s && !f.home).length} ${s}`).join(", ");
  const toSend = waits ? "none before every auditor has answered" : `${open.length} of ${targets.length}`;
  console.log(`new findings: ${bySeverity}; priors confirmed: ${confirmed.size}; skeptics to send: ${toSend}; ` +
    `open questions: ${asked.length} of ${questions.length}; unparsed: ${unparsed.length}`);
  for (const { target, prompt } of open) console.log(`${target} ${prompt}`);
  for (const q of asked) {
    console.log(`question ${q.id}`);
    const text = (x) => (typeof x === "string" ? x : `${x.severity} | ${x.file}${x.line === undefined ? "" : `:${x.line}`} | ${x.claim}`);
    for (const side of ["prior", "new"]) console.log(`  ${side}: ${oneLine(text(q[side]))}`);
  }
  printUnparsed(unparsed);
  for (const name of settled.unanswered) console.log(`no answer ${name}`);
  return 0;
}

function answer({ state }, args) {
  const known = new Set(readJson(path.join(state, "settle.json")).questions.map((q) => q.id));
  const given = new Map();
  for (const arg of args) {
    const at = arg.lastIndexOf("=");
    const [id, word] = [arg.slice(0, at), arg.slice(at + 1)];
    if (at < 0 || !["same", "different"].includes(word)) return usage(`not <question id>=same|different: ${arg}`);
    if (!known.has(id)) return usage(`no such question: ${id}`);
    if (given.has(id)) return usage(`answered twice: ${id}`);
    given.set(id, word);
  }
  const file = path.join(state, "settle-answers.json");
  writeJson(file, { ...readJson(file, "{}"), ...Object.fromEntries(given) });
  return 0;
}

function write({ state, prior, scenarios: file }) {
  const scenarios = file === undefined ? {} : readJson(file);
  if (scenarios === null || typeof scenarios !== "object" || Array.isArray(scenarios)) throw new Error(`${file}: not a JSON object`);
  const { versions, verified, ...settled } = load(state, prior);
  const { problems, findings } = outcomes(settled, {
    answers: readJson(path.join(state, "settle-answers.json"), "{}"), verified, versions, scenarios,
  });
  if (problems.length) {
    console.error(`settle: not written:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    return 1;
  }
  writeJson(path.join(state, "findings.json"), findings);
  console.log(`findings.json: ${findings.length} findings`);
  printUnparsed(settled.unparsed);
  return 0;
}

function usage(cause) {
  console.error(cause ? `${USAGE}\nsettle.mjs: ${cause}` : USAGE);
  return 2;
}

const COMMANDS = {
  plan: { run: plan, flags: ["state", "prior"] },
  answer: { run: answer, flags: ["state"], args: true },
  write: { run: write, flags: ["state", "prior", "scenarios"] },
};

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" }, prior: { type: "string" }, scenarios: { type: "string" } });
  const [name, ...rest] = args?.positionals ?? [];
  const command = Object.hasOwn(COMMANDS, name ?? "") ? COMMANDS[name] : null;
  if (!command || !args.values.state || Object.keys(args.values).some((f) => !command.flags.includes(f))) return usage();
  if (Boolean(command.args) !== (rest.length > 0)) return usage();
  try {
    return command.run({ ...args.values, state: path.resolve(args.values.state) }, rest);
  } catch (error) {
    console.error(`settle: ${error.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
