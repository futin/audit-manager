#!/usr/bin/env node
// settle.mjs — step 4 of /audit: the auditors' lines become findings.json. The session keeps one judgment, whether a new finding close to a prior one is the
// same defect, and dispatches the skeptics; the rest is this script's (every session used to write it by hand, #428).
//
// CLI: node settle.mjs plan --state <dir> [--prior <run.json>]
//        reads findings-raw.md, priors-routed.json, scope.json and the prior; writes settle.json and one prompt per skeptic in skeptics/. Prints the counts,
//        `<target> <prompt path>` per skeptic still to send, each open `question <id>` with both claims, `unparsed <line>`,
//        and `no answer <block>` for a reply with no finding line and no `No findings.` in it, which `write` refuses.
//      node settle.mjs answer --state <dir> <question id>=same|different …     adds to settle-answers.json; the ids are those of settle.json
//      node settle.mjs write --state <dir> [--prior <run.json>] [--scenarios <file>]
//        writes findings.json from the same inputs, the answers, findings-verified.md and `{"<target>": {"failureScenario", "fix"?}}`.
//   --prior is the file reconcile.mjs got. A second run of any of them changes nothing.
//   Exit 1: a planned shard has no block, an input cannot be read, or `write` still misses something, each named; nothing is written. 2: a usage error.
//
// What makes two lines one finding:
//   - lines of different auditors in one file, at most 3 lines from the finding that is kept: the higher severity, then the longer evidence. Never chained. An
//     auditor that writes two lines means two defects. Step 2's no-test-infrastructure line folds with none: a skeptic could refute the finding it went into.
//   - a prior an auditor was handed, when a `still-open` line is that close to it or a line's evidence ends with `(was <file>:<line>)`.
//   - a new line that is only close to a prior is never matched here: two bugs in neighbouring lines are not one finding, so it is a question.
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
import { recheckStatus } from "./reconcile.mjs";
import { SEVERITIES } from "./run-schema.mjs";

const USAGE = "usage: settle.mjs plan --state <dir> [--prior <run.json>]\n" +
  "       settle.mjs answer --state <dir> <question id>=same|different ...\n" +
  "       settle.mjs write --state <dir> [--prior <run.json>] [--scenarios <file>]";
const STILL_OPEN = "still-open";
const NEAR = 3;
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
 * @returns {{ lines: object[], unparsed: string[], blocks: Map<string, { dim: string, k: number, m: number, count: number, answered: boolean }> }}
 *   `count` is a block's number of finding lines; it is `answered` when one of them could be read or the reply says there is none
 */
export function parseRaw(text) {
  const blocks = new Map();
  const lines = [];
  const unparsed = [];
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
      unparsed.push(raw);
      continue;
    }
    if (current) current.answered = true;
    const was = WAS.exec(fields.evidence);
    lines.push({ ...fields, dims, block: header, order: lines.length, raw, was: was && { file: was[1], line: Number(was[2]) } });
  }
  return { lines, unparsed, blocks };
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

// ---- dedupe and priors ----

const distance = (a, b) => (a.file === b.file ? Math.abs(a.line - b.line) : Infinity);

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
 * How well `line` names prior `p`, as sort keys, or null when it does not: `(was …)` first, then the same claim, then the nearest line, then the order of
 * priors-routed.json. Only a `still-open` line may match by its own place.
 */
function fit(line, p) {
  const moved = line.was ? distance(line.was, p) : Infinity;
  // A prior read from an old report may have no line number; its file is all there is to go by.
  const own = line.severity !== STILL_OPEN ? Infinity : p.line === undefined && p.file === line.file ? NEAR : distance(line, p);
  const best = moved <= NEAR ? moved : own;
  return best <= NEAR ? [moved === 0 ? 0 : 1, moved <= NEAR ? 0 : 1, p.claim === line.claim ? 0 : 1, best, p.order, line.order] : null;
}

/** Gives each line its prior in `line.prior`. One auditor's lines are different defects, so they share a prior only when nothing else fits. */
function matchPriors(lines, priors) {
  const pairs = lines.flatMap((line) => priors.map((p) => ({ line, p, keys: fit(line, p) }))).filter((x) => x.keys).sort((a, b) => compareKeys(a.keys, b.keys));
  const taken = new Set();
  for (const free of [true, false]) {
    for (const { line, p } of pairs) {
      const key = `${line.block}\n${p.id}`;
      if (line.prior || (free && taken.has(key))) continue;
      line.prior = p;
      taken.add(key);
    }
  }
}

const rankKeys = (f) => [SEVERITIES.indexOf(f.severity), DIMENSIONS.indexOf(f.dims[0]), f.file, f.line ?? 0];

/** Adds `target` to findings in rank order: `<file>:<line>`, with `#2`, `#3` for one auditor's further defects on the same line. */
function nameTargets(findings) {
  const used = new Map();
  for (const f of findings) {
    const at = `${f.file}:${f.line}`;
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
 *   `still-open` line per prior id; a finding's `priors` are those the evidence of its lines names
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
  matchPriors(parsed.lines, handed);

  const old = parsed.lines.filter((l) => l.severity === STILL_OPEN);
  const unparsed = [...parsed.unparsed, ...old.filter((l) => !l.prior).map((l) => l.raw)];
  const standing = old.filter((l) => l.prior);
  const confirmed = new Map();
  for (const l of standing) {
    const first = confirmed.get(l.prior.id);
    if (first) first.dims = inOrder([...first.dims, ...l.dims]);
    else confirmed.set(l.prior.id, l);
  }

  const findings = [];
  const fresh = parsed.lines.filter((l) => l.severity !== STILL_OPEN);
  for (const f of [true, false].flatMap((fact) => dedupe(fresh.filter((l) => isCensusFact(l) === fact)))) {
    f.dims = inOrder(f.lines.flatMap((l) => l.dims));
    f.priors = [...new Set(f.lines.map((l) => l.prior).filter(Boolean))];
    const beside = isHigh(f) || f.priors.length ? [] : standing.filter((l) => distance(l, f) <= NEAR && !f.lines.some((x) => x.block === l.block));
    if (beside.length === 0) {
      findings.push(f);
      continue;
    }
    const [home] = beside.sort((a, b) => distance(a, f) - distance(b, f));
    const line = confirmed.get(home.prior.id);
    line.dims = inOrder([...line.dims, ...f.dims]);
  }
  findings.sort((a, b) => compareKeys([...rankKeys(a), a.order], [...rankKeys(b), b.order]));
  nameTargets(findings);

  const named = new Set([...confirmed.keys(), ...findings.flatMap((f) => f.priors.map((p) => p.id))]);
  // A line whose evidence names its prior is settled; one folded beside it is not.
  const questions = findings.flatMap((f) => handed
    .filter((p) => !f.priors.includes(p) && (isHigh(f) || !named.has(p.id)) &&
      [p, ...standing.filter((l) => l.prior === p)].some((at) => f.lines.some((l) => !l.prior && distance(l, at) <= NEAR)))
    .map((p) => ({ id: `${p.id}@${f.target}`, prior: p, finding: f })));
  const planned = plannedBlocks(scope, parsed);
  const names = (test) => planned.filter((header) => test(parsed.blocks.get(header))).map((header) => header.slice(4));
  return {
    missing: names((b) => !b), unanswered: names((b) => b && !b.answered), unparsed, blocks: parsed.blocks, priors, confirmed, findings, questions,
  };
}

// ---- skeptics ----

/** Who needs a skeptic: every Critical and Important finding, then every re-check. */
const skepticTargets = ({ findings, priors }) => [
  ...findings.filter((f) => isHigh(f) && !isCensusFact(f)).map((f) => ({ target: f.target, isPrior: false, finding: f })),
  ...priors.filter((p) => p.route.route === "recheck").map((p) => ({ target: p.id, isPrior: true, finding: p })),
];

/** The change that deleted `rel`, cut to DIFF_LINES. */
function deletion(repo, rel) {
  let diff = "";
  try {
    diff = gitSafe(repo, ["log", "--diff-filter=D", "-1", "-p", "--no-color", "--", `:(literal)${rel}`], {
      encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  } catch {
    // not a git repo, or no commit yet
  }
  const lines = diff.split("\n");
  const cut = lines.length > DIFF_LINES ? `\n(cut: ${lines.length - DIFF_LINES} more lines)` : "";
  return diff ? lines.slice(0, DIFF_LINES).join("\n") + cut : "deleted, not in git history";
}

function skepticPrompt({ finding: f, isPrior }, repo) {
  const cited = isPrior ? [...new Set([f.file, ...(f.cited ?? []).map((c) => c.path)])] : [];
  return [
    `Re-read the code around \`${f.line === undefined ? f.file : `${f.file}:${f.line}`}\` in \`${repo}\`. A prior auditor claims: "${f.claim}". Its
stated evidence: "${f.evidence ?? ""}". Your job is to **refute** this, not to confirm it — read the
actual lines, and follow the callers when the claim depends on them. Default to REFUTED
whenever you are uncertain: an unproven finding is worse than a missing one. Reply with
exactly one line and nothing else — \`UPHELD | <reason>\` or \`REFUTED | <reason>\`. If the
code you read contains a secret value (key, password, token), your reason names its
identifier and writes the value as \`<REDACTED>\` — never the value itself.`,
    fs.statSync(path.join(repo, ".codegraph"), { throwIfNoEntry: false })?.isDirectory() && codegraphLine(repo),
    ...cited.filter((rel) => !fs.existsSync(path.join(repo, rel)))
      .map((rel) => `\`${rel}\` has since been deleted; here is the change that removed it.\n\n${deletion(repo, rel)}`),
  ].filter(Boolean).join("\n\n") + "\n";
}

/** A target's prompt file. The digest keeps apart two targets that read the same once the characters a file name cannot hold are gone. */
function promptFile(state, target) {
  const digest = crypto.createHash("sha256").update(target).digest("hex").slice(0, 8);
  return path.join(state, "skeptics", `${target.replace(/[^\w.-]+/g, "-").slice(-80)}-${digest}.md`);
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

/** One object of findings.json, its fields in the order of references/merge.md. */
const entry = (f, { fix, failureScenario = "", verification, cited, status, reason, priorId }) => ({
  dimensions: f.dims ?? f.dimensions, severity: f.severity, file: f.file, line: f.line, claim: f.claim, evidence: f.evidence ?? "",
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
  const ownEntry = (f, status, { cited = [], dims = f.dims, ...more } = {}) => entry({ ...f, dims }, {
    fix: scenarios[f.target]?.fix, failureScenario: isHigh(f) ? scenario(f) : "",
    verification: isCensusFact(f) ? CENSUS_VERIFIED : verdicts.get(f.target)?.reason ?? "unverified",
    cited: [...citedIn(f, versions), ...cited], status, ...more,
  });
  /** A prior confirmed by `line`: the auditor's new words and place, the prior's severity. */
  const confirmedEntry = (p, line) => entry({ ...line, severity: p.severity, dims: inOrder([...p.dimensions, ...line.dims]) }, {
    verification: CONFIRMED, status: STILL_OPEN, cited: citedPaths(p).includes(line.file) ? citedPaths(p) : [line.file, ...citedPaths(p)], priorId: p.id,
  });
  const atCap = ({ dim, shard }) => [...blocks.values()].some((b) => b.dim === dim && (shard === undefined || b.k === shard) && b.count >= LINE_CAP);

  const matches = (f, p) => f.priors.includes(p) || questions.some((q) => q.finding === f && q.prior === p && answers[q.id] === "same");
  const used = new Set();
  const absorbed = new Set();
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
    const same = findings.filter((f) => matches(f, p));
    for (const f of same) absorbed.add(f);
    const holds = same.filter(upheld);
    const line = confirmed.get(p.id);
    const minor = same.find((f) => !isHigh(f));
    // In rank order, so the first is the one with the highest severity.
    const winner = holds.find((f) => !used.has(f));
    const words = line ?? (minor && !used.has(minor) ? minor : undefined);
    if (winner) {
      used.add(winner);
      const dims = inOrder([...p.dimensions, ...(line?.dims ?? []), ...[...holds, ...(minor ? [minor] : [])].flatMap((f) => f.dims)]);
      out.push(ownEntry(winner, STILL_OPEN, { dims, cited: citedPaths(p), priorId: p.id }));
    } else if (words) {
      used.add(words);
      out.push({ ...confirmedEntry(p, words), failureScenario: p.failureScenario ?? "" });
    } else if (holds.length || minor) {
      // The finding already carries an earlier prior's id.
      out.push(priorEntry(p, { status: STILL_OPEN, verification: CONFIRMED, failureScenario: p.failureScenario }));
    } else if (same.length) {
      out.push(priorEntry(p, { status: "resolved", verification: verdicts.get(same[0].target).reason, failureScenario: p.failureScenario }));
    } else if (atCap(p.route)) {
      out.push(priorEntry(p, { status: "carried-not-run", verification: NOT_CHECKED, reason: "auditor at line cap" }));
    } else {
      out.push(priorEntry(p, { status: "resolved", verification: "its auditor re-checked it and no longer reports it", failureScenario: p.failureScenario }));
    }
  }
  for (const f of findings) if (!absorbed.has(f)) out.push(ownEntry(f, isHigh(f) && !upheld(f) ? "refuted" : "new"));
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
  const settled = settle({
    raw: readIfThere(path.join(state, "findings-raw.md"), ""), routed: readJson(path.join(state, "priors-routed.json")),
    priorRun: prior === undefined ? null : readJson(prior), scope,
  });
  if (settled.missing.length) throw new Error(`no block in findings-raw.md for: ${settled.missing.join(", ")}`);
  return { ...settled, versions: scope.versions ?? {}, verified: readIfThere(path.join(state, "findings-verified.md"), "") };
}

function plan({ state, prior }) {
  const settled = load(state, prior);
  const { findings, confirmed, unparsed } = settled;
  const targets = skepticTargets(settled).map((t) => ({ ...t, prompt: promptFile(state, t.target) }));
  const open = targets.filter((t) => !verdictOf(settled.verified, t));
  if (open.length) {
    const { repo } = readJson(path.join(state, "manifest.json"));
    for (const t of open) writeAtomic(t.prompt, skepticPrompt(t, repo));
  }
  const brief = ({ severity, file, line, claim }) => ({ severity, file, line, claim });
  const questions = settled.questions.map((q) => ({ id: q.id, prior: brief(q.prior), new: brief(q.finding) }));
  writeJson(path.join(state, "settle.json"), { targets: targets.map(({ target, prompt }) => ({ target, prompt })), questions, unparsed });

  const answers = readJson(path.join(state, "settle-answers.json"), "{}");
  const asked = questions.filter((q) => !answers[q.id]);
  const bySeverity = SEVERITIES.map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`).join(", ");
  console.log(`new findings: ${bySeverity}; priors confirmed: ${confirmed.size}; skeptics to send: ${open.length} of ${targets.length}; ` +
    `open questions: ${asked.length} of ${questions.length}; unparsed: ${unparsed.length}`);
  for (const { target, prompt } of open) console.log(`${target} ${prompt}`);
  for (const q of asked) {
    console.log(`question ${q.id}`);
    for (const side of ["prior", "new"]) console.log(`  ${side}: ${q[side].severity} | ${q[side].file}:${q[side].line} | ${q[side].claim}`);
  }
  for (const line of unparsed) console.log(`unparsed ${line}`);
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
