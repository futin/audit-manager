// history.mjs — writes a repo's GitHub issues and merged PRs as one digest for /recurring to group: one entry per time a problem was seen, trimmed to a
// character budget. Built-ins only, plus `gh` (signed in) and git.
//   node history.mjs --repo <path> --out <file> [--since <YYYY-MM-DD>] [--max-chars <n>]
// Library: import { buildEntries, renderDigest, trimSection } from "./history.mjs"
//
// Exit 0 with a summary on stdout; 2 with one line on stderr for bad flags, a checkout with no GitHub origin, a failed or unreadable `gh` answer, or an
// --out that cannot be written or lies inside the reviewed repo. The digest is written only once both fetches parsed, so there is never a partial one.
//
// Issue and PR text is whatever people typed, so it is data here: headings are read only outside fenced code, and everything rendered is put on one line.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isMain, parseCli } from "../../audit/cli.mjs";
import { gitSafe } from "../../audit/git.mjs";
import { readRepoFile } from "../../audit/repo-file.mjs";
import { repoSlug } from "../../improve/github.mjs";

const DAY_MS = 86_400_000;
const FILES_LIMIT = 300;
const OPENING_LIMIT = 200;
const ITEM_LIMIT = 100;
const TEXT_LIMITS = [600, 400, 250];
const DEFAULT_MAX_CHARS = 240_000;
const FETCH_LIMIT = 1000;
const FETCH_TIMEOUT_MS = 120_000;
const FETCH_MAX_BUFFER = 256 * 1024 * 1024;
const PAGE_SIZE = 100; // GitHub's largest

/**
 * The two lists read from GitHub, newest first. They go through `gh api graphql` because `gh issue list` and `gh pr list` check `--json` against the field
 * names compiled into gh, and gh 2.46.0, which Ubuntu packages, knows neither `stateReason` nor `closingIssuesReferences`.
 */
const LISTS = {
  issues: { label: "issues", filter: "", fields: "number title body state stateReason createdAt closedAt" },
  pullRequests: {
    label: "merged PRs",
    filter: "states: MERGED, ",
    fields: "number title body createdAt mergedAt closingIssuesReferences(first: 100) { nodes { number url } }",
  },
};
const USAGE = "usage: history.mjs --repo <path> --out <file> [--since <YYYY-MM-DD>] [--max-chars <n>]";

/** The headings each text is read from, best first. Issues and PRs are written to different templates, so the lists are not shared. */
const HEADINGS = {
  issue: { symptom: ["Symptom", "What exists today", "Problem", "Goal"], cause: ["Cause", "Why it should change"], files: ["Affects", "What exists today"] },
  pr: { symptom: ["The bug", "The bugs"], cause: ["Why this shape"], files: [] },
};

const TYPE_PREFIX = /^[a-z]+(\([^)]*\))?!?:\s*/i;
const FIX_TITLE = /^(fix|perf|refactor)(\([^)]*\))?!?:/i;
const TEST_CHORE = /test gap|^(cover |untested |pin |test (?!suites?\b))/i;
const DOCS_CHORE = /docs drift|doc drift|docs-sync stamp|^re-baseline/i;
/** The sections that make an item with a test-gap title a defect after all: "Pin button hangs" and "Pin four rules" start alike. */
const DEFECT_HEADINGS = { issue: ["Symptom", "Cause"], pr: ["The bug", "The bugs"] };
const LIST_ITEM = /^([-*]|\d+\.)\s/;

/**
 * One entry of the digest. Dates are GitHub's ISO strings; `symptom` and `cause` are untrimmed; `closed` is null on a PR and on an open issue;
 * `mentions` are the fix PRs among `prs` that only a mention ties to the issue, so they may have fixed something else.
 * @typedef {{ kind: "issue" | "pr", number: number, title: string, state: "open" | "fixed" | "rejected", opened: string, fixed: string | null,
 *   closed: string | null, prs: number[], symptom: string, cause: string | null, files: string[], mentions: { number: number, title: string }[] }} Entry
 * @typedef {{ kind: "issue" | "pr", number: number, title: string, state: "open" | "fixed" | "rejected" }} Chore
 */

/** The lines of `text` as `{ line, fenced }`; a fence's own two lines count as fenced. An unclosed fence runs to the end, as Markdown has it. */
function fenceLines(text) {
  let fence = null;
  return text.split(/\r\n?|\n/).map((line) => {
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      return { line, fenced: true };
    }
    fence = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1] ?? null;
    return { line, fenced: fence !== null };
  });
}

/** One pass over a body: its text, its `## ` sections by heading (the first of a repeated one) and the number its `_From #N._` line names. */
function parseBody(body) {
  const lines = fenceLines(body ?? "");
  const sections = new Map();
  let current = null;
  let from = null;
  for (const { line, fenced } of lines) {
    // Not a regex: a line can hold U+2028, which `.` does not match, and `(.+?)\s*$` then backtracks for minutes on a long run of spaces.
    const heading = !fenced && line.startsWith("## ") && line.slice(3).trim();
    if (heading) {
      current = [];
      if (!sections.has(heading)) sections.set(heading, current);
      continue;
    }
    if (!fenced) from ??= /^_From #(\d+)\._\s*$/.exec(line)?.[1] ?? null;
    current?.push(line);
  }
  return {
    text: lines.map((l) => l.line).join("\n").trim(),
    sections: new Map([...sections].map(([heading, content]) => [heading, content.join("\n").trim()])),
    from: from === null ? null : Number(from),
  };
}

const sectionOf = (parsed, headings) => parsed.sections.get(headings.find((h) => parsed.sections.has(h))) ?? null;

const CLOSING_PUNCTUATION = new Set(")]}*_.:!?");

/** `token` without the punctuation that ends it, its `#…` part and its line numbers (`:12`, `:12-14:3`). Any other text after a `:` is kept. */
function bareToken(token) {
  let end = token.length;
  while (end > 0 && CLOSING_PUNCTUATION.has(token[end - 1])) end--;
  const [text] = token.slice(0, end).split("#", 1);
  const colon = text.indexOf(":");
  if (colon < 0) return text;
  return text.slice(colon + 1).split(":").every((part) => /^\d+(-\d+)?$/.test(part)) ? text.slice(0, colon) : text;
}

/**
 * The file paths in `text`, in order and once each: a token with a folder and an extension, without its line numbers. URLs are not paths. Anyone can open
 * an issue, so the work grows with the length of the text: a URL's scheme is read up to 32 characters, and a token's end is found from its end.
 */
function pathsIn(text) {
  const found = new Set();
  for (const raw of text.replace(/\b[a-z][a-z0-9+.-]{0,31}:\/\/\S+/gi, " ").split(/[\s`"'<>|,;—]+|\]\(/)) {
    const token = bareToken(raw.replace(/^[([{]*(\*{1,2}(?=[^/*]))?/, ""));
    if (/^[^:]+\/[^/:]*\.[a-z][a-z0-9]*$/i.test(token)) found.add(token);
  }
  return [...found];
}

/** `paths` up to the first that would take the list, joined by `, `, over the limit. */
function capFiles(paths) {
  const kept = [];
  let length = 0;
  for (const p of paths) {
    length += p.length + (kept.length ? 2 : 0);
    if (length > FILES_LIMIT) break;
    kept.push(p);
  }
  return kept;
}

/** The texts and files an entry of `kind` takes from its body. */
function textsOf(kind, parsed) {
  const headings = HEADINGS[kind];
  const fromSections = headings.files.map((h) => pathsIn(parsed.sections.get(h) ?? "")).find((paths) => paths.length > 0);
  return {
    symptom: sectionOf(parsed, headings.symptom) ?? parsed.text,
    cause: sectionOf(parsed, headings.cause),
    files: capFiles(fromSections ?? pathsIn(parsed.text)),
  };
}

function choreKind({ kind, title }, sections) {
  const bare = title.replace(TYPE_PREFIX, "");
  if (TEST_CHORE.test(bare)) return DEFECT_HEADINGS[kind].some((h) => sections.has(h)) ? null : "tests";
  return DOCS_CHORE.test(bare) ? "docs" : null;
}

function stateOf(issue) {
  if (issue.state === "OPEN") return "open";
  return issue.stateReason === "NOT_PLANNED" || issue.stateReason === "DUPLICATE" ? "rejected" : "fixed";
}

/**
 * Folds the issues and merged PRs `fetchHistory` returns into occurrences. A groomed copy (its body has a `_From #N._` line naming a lower, fetched
 * number) and its original are one entry: the copy's, opened when the original was. A PR belongs to the issues GitHub says it closed. A
 * mention counts only where GitHub is silent on both sides: the PR closed no issue, and the issue, closed as completed within a day of the merge, has no
 * closing PR. Otherwise a follow-up fix that names the first one would vanish into it. A `fix`, `perf` or `refactor` PR that belongs to none is an entry.
 * @returns {{ entries: Entry[], chores: { tests: Chore[], docs: Chore[] } }}
 */
export function buildEntries(issues, prs) {
  const parsed = new Map(issues.map((issue) => [issue.number, { issue, ...parseBody(issue.body) }]));
  const originalOf = (number) => {
    const { from } = parsed.get(number);
    return from !== null && from < number && parsed.has(from) ? from : null;
  };
  // An original is closed as completed the moment it is groomed, so a PR near that date says nothing about it: it takes no PRs and gets no entry.
  const originals = new Set(issues.map((issue) => originalOf(issue.number)));
  const openedAt = (number) => {
    const original = originalOf(number);
    return original === null ? parsed.get(number).issue.createdAt : openedAt(original);
  };

  const entries = [];
  const chores = { tests: [], docs: [] };
  const add = (entry, { sections }) => {
    const chore = choreKind(entry, sections);
    const { kind, number, title, state } = entry;
    if (chore) chores[chore].push({ kind, number, title, state });
    else entries.push(entry);
  };

  const known = (number) => parsed.has(number) && !originals.has(number);
  const closedBy = (pr) => (pr.closingIssuesReferences ?? []).map((ref) => ref.number).filter(known);
  const withClosingPr = new Set(prs.flatMap(closedBy));
  const mentionedBy = (pr) => {
    const near = (number) => {
      const { issue } = parsed.get(number);
      return stateOf(issue) === "fixed" && Math.abs(Date.parse(issue.closedAt) - Date.parse(pr.mergedAt)) <= DAY_MS;
    };
    const numbers = [...(pr.body ?? "").matchAll(/(?<![\w&/])#(\d+)\b/g)].map((m) => Number(m[1]));
    return numbers.filter((n) => known(n) && !withClosingPr.has(n) && near(n));
  };
  const attached = new Map();
  for (const pr of prs) {
    const closes = closedBy(pr);
    const targets = new Set(closes.length > 0 ? closes : mentionedBy(pr));
    for (const number of targets) attached.set(number, [...(attached.get(number) ?? []), pr]);
    if (targets.size > 0 || !FIX_TITLE.test(pr.title)) continue;
    const { number, title, createdAt, mergedAt } = pr;
    const body = parseBody(pr.body);
    add({ kind: "pr", number, title, state: "fixed", opened: createdAt, fixed: mergedAt, closed: null, prs: [], ...textsOf("pr", body), mentions: [] }, body);
  }

  for (const { issue, ...body } of parsed.values()) {
    const { number, title } = issue;
    if (originals.has(number)) continue;
    const own = (attached.get(number) ?? []).sort((a, b) => a.number - b.number);
    const state = stateOf(issue);
    const closed = state === "open" ? null : issue.closedAt;
    const lastMerge = own.map((pr) => pr.mergedAt).sort().at(-1);
    const fixed = state === "fixed" ? lastMerge ?? closed : null;
    const mentions = withClosingPr.has(number) ? [] : own.filter((pr) => FIX_TITLE.test(pr.title)).map((pr) => ({ number: pr.number, title: pr.title }));
    const prNumbers = own.map((pr) => pr.number);
    add({ kind: "issue", number, title, state, opened: openedAt(number), fixed, closed, prs: prNumbers, ...textsOf("issue", body), mentions }, body);
  }

  for (const list of [chores.tests, chores.docs]) list.sort((a, b) => a.number - b.number);
  return { entries, chores };
}

/** `text` on one line: every run of whitespace and control characters is one space, so no text can start a line of the digest. */
const oneLine = (text) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

/**
 * A section on one line, at most `limit` characters. An over-long one is often a list of several defects, where cutting the tail would hide whole defects:
 * it keeps its opening paragraph (200 characters) and the start of every top-level item (100 each), and only then is cut at the limit.
 */
export function trimSection(text, limit) {
  const whole = oneLine(text);
  if (whole.length <= limit) return whole;
  const pieces = [[]];
  for (const { line, fenced } of fenceLines(text)) {
    if (!fenced && LIST_ITEM.test(line)) pieces.push([]);
    pieces.at(-1).push(line);
  }
  if (pieces.length === 1) return whole.slice(0, limit);
  const cut = pieces.map((lines, i) => oneLine(lines.join("\n")).slice(0, i === 0 ? OPENING_LIMIT : ITEM_LIMIT));
  return cut.filter(Boolean).join(" ").slice(0, limit);
}

const byDate = (field) => (a, b) => (a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : a.number - b.number);
/** An ISO string from GitHub (always UTC) to the minute. */
const minute = (iso) => iso.slice(0, 16).replace("T", " ");
const prList = (prs) => (prs.length === 0 ? "" : `${prs.length === 1 ? "PR" : "PRs"} ${prs.join(", ")}`);

const idOf = ({ kind, number }) => `${kind === "pr" ? "PR " : "#"}${number}`;

function firstLine(e) {
  const prs = prList(e.prs);
  let ending = prs && ` · ${prs}`;
  if (e.state === "fixed") ending = ` · fixed ${minute(e.fixed)}${prs && ` by ${prs}`}`;
  if (e.state === "rejected") ending = ` · closed ${minute(e.closed)}`;
  return `${idOf(e)} ${e.state} · opened ${minute(e.opened)}${ending}`;
}

function renderEntry(e, limit) {
  const lines = [firstLine(e), `  ${oneLine(e.title)}`];
  if (e.mentions.length) lines.push(`  by mention: ${e.mentions.map((m) => `PR ${m.number} ${oneLine(m.title)}`).join("; ")}`);
  const symptom = trimSection(e.symptom, limit);
  const cause = trimSection(e.cause ?? "", limit);
  if (symptom) lines.push(`  symptom: ${symptom}`);
  if (cause) lines.push(`  cause: ${cause}`);
  if (e.files.length) lines.push(`  files: ${e.files.map(oneLine).join(", ")}`);
  return lines.join("\n");
}

/** Chores keep their titles: a title is all that made them chores, so the reader has to be able to see a misread one. */
function renderChores({ tests, docs }) {
  const group = (label, list) => [`  ${label} (${list.length})`, ...list.map((c) => `    ${idOf(c)} ${c.state} · ${oneLine(c.title)}`)];
  return ["chores", ...group("test-gap", tests), ...group("docs-drift", docs)].join("\n");
}

/**
 * The digest as text: entries in opening order, then the chores. Over `maxChars` the texts shrink first; if that is not enough, rejected entries go and
 * then fixed ones, oldest first and one at a time. An open entry is never dropped, so the digest can stay over budget. `since` (YYYY-MM-DD, UTC) leaves out
 * entries fixed or rejected before that day.
 * @param {{ entries: Entry[], chores: { tests: Chore[], docs: Chore[] } }} history
 * @param {{ maxChars: number, since?: string }} options
 * @returns {{ text: string, written: Entry[], limit: number, dropped: { rejected: number, fixed: number, since: number }, overBudget: boolean }}
 */
export function renderDigest({ entries, chores }, { maxChars, since }) {
  const recent = entries.filter((e) => !since || e.state === "open" || (e.fixed ?? e.closed) >= since).sort(byDate("opened"));
  const last = renderChores(chores);
  let limit;
  let blocks;
  let size;
  for (limit of TEXT_LIMITS) {
    blocks = new Map(recent.map((e) => [e, renderEntry(e, limit)]));
    size = last.length + 1;
    for (const block of blocks.values()) size += block.length + 2;
    if (size <= maxChars) break;
  }
  const dropped = { rejected: 0, fixed: 0, since: entries.length - recent.length };
  const oldest = (state, field) => recent.filter((e) => e.state === state).sort(byDate(field));
  for (const e of [...oldest("rejected", "closed"), ...oldest("fixed", "fixed")]) {
    if (size <= maxChars) break;
    size -= blocks.get(e).length + 2;
    blocks.delete(e);
    dropped[e.state] += 1;
  }
  return { text: `${[...blocks.values(), last].join("\n\n")}\n`, written: [...blocks.keys()], limit, dropped, overBudget: size > maxChars };
}

/** What the digest leaves out, one reason each, in the order a reader needs them. */
function notCovered({ issues, prs, digest, since, filesStore }) {
  const { limit, dropped, overBudget } = digest;
  return [
    issues.length >= FETCH_LIMIT && `issues older than the newest ${FETCH_LIMIT}`,
    prs.length >= FETCH_LIMIT && `merged PRs older than the newest ${FETCH_LIMIT}`,
    limit < TEXT_LIMITS[0] && `texts cut to ${limit} characters`,
    dropped.rejected + dropped.fixed > 0 && `${dropped.rejected} rejected and ${dropped.fixed} fixed entries dropped for size`,
    overBudget && "over budget with open entries alone",
    dropped.since > 0 && `${dropped.since} entries before ${since}`,
    filesStore && "item files in backlog/",
  ].filter(Boolean);
}

/** From the first opening to the last date of any kind, as days. */
function rangeOf(written) {
  if (written.length === 0) return "none";
  const dates = written.flatMap((e) => [e.opened, e.fixed, e.closed]).filter(Boolean).sort();
  return `${written[0].opened.slice(0, 10)} to ${dates.at(-1).slice(0, 10)}`;
}

/** Whether an item filed from this checkout lands on `slug`, and whether `backlog/` holds item files, which this script does not read. */
function backlogStore(root, slug) {
  if (!fs.existsSync(path.join(root, "backlog"))) return { filing: "print only", filesStore: false };
  let marker = null;
  try {
    marker = JSON.parse(readRepoFile(root, "backlog/source.json"));
  } catch {
    // An unreadable marker counts as no marker.
  }
  if (marker?.kind !== "github") return { filing: "print only", filesStore: true };
  return { filing: String(marker.repo).toLowerCase() === slug.toLowerCase() ? "github" : "print only", filesStore: false };
}

/** A failure the user reads as one line. */
class Refusal extends Error {}

const queryOf = (key) => `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    ${key}(${LISTS[key].filter}first: ${PAGE_SIZE}, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { ${LISTS[key].fields} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** One page of the list `key`, from one `gh` call. It runs outside the reviewed repo, so nothing in that checkout can configure it. */
function ghPage(key, variables, signal) {
  const name = `gh api graphql (${LISTS[key].label})`;
  const args = ["api", "graphql", ...Object.entries({ query: queryOf(key), ...variables }).flatMap(([field, value]) => ["-f", `${field}=${value}`])];
  return new Promise((resolve, reject) => {
    execFile("gh", args, { cwd: os.tmpdir(), timeout: FETCH_TIMEOUT_MS, maxBuffer: FETCH_MAX_BUFFER, signal }, (err, stdout, stderr) => {
      if (err?.code === "ENOENT") return reject(new Refusal("gh was not found on PATH"));
      if (err) {
        const reason = err.killed ? `timed out or was stopped (${err.code ?? err.signal})` : oneLine(stderr.trim().split("\n")[0]) || `exit ${err.code}`;
        return reject(new Refusal(`${name} failed: ${reason}`));
      }
      let page;
      try {
        page = JSON.parse(stdout)?.data?.repository?.[key];
      } catch {
        // Reported below, as an answer of the wrong shape is.
      }
      return Array.isArray(page?.nodes) && page.pageInfo ? resolve(page) : reject(new Refusal(`${name} did not answer with a list`));
    });
  });
}

/** The list `key` of `slug`, page by page, in as many calls as FETCH_LIMIT items need at most. gh's own `--paginate` has no such limit. */
async function ghList(key, slug, signal) {
  const [owner, name] = slug.split("/");
  const items = [];
  let after = {};
  for (let call = 0; call < FETCH_LIMIT / PAGE_SIZE; call += 1) {
    const { nodes, pageInfo } = await ghPage(key, { owner, name, ...after }, signal);
    items.push(...nodes);
    if (!pageInfo.hasNextPage) break;
    after = { after: pageInfo.endCursor };
  }
  return items;
}

/** Every issue, open or closed, and every merged PR of `slug`, up to FETCH_LIMIT each. */
async function fetchHistory(slug) {
  const abort = new AbortController();
  try {
    const [issues, prs] = await Promise.all([ghList("issues", slug, abort.signal), ghList("pullRequests", slug, abort.signal)]);
    // A PR can close an issue of another repo, whose number means something else here.
    const home = `/${slug}/issues/`.toLowerCase();
    const ownRefs = (refs) => (refs?.nodes ?? []).filter((ref) => !ref.url || ref.url.toLowerCase().includes(home));
    return { issues, prs: prs.map((pr) => ({ ...pr, closingIssuesReferences: ownRefs(pr.closingIssuesReferences) })) };
  } catch (err) {
    abort.abort();
    throw err;
  }
}

/** Where writing `file` would land, links resolved; throws when its folder is missing or it is a link to nothing. */
function landingPath(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })) return fs.realpathSync.native(file);
  return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
}

const cannotWrite = (out, err) => new Refusal(`cannot write ${out}: ${err.code}`);

function checkOut(out, root) {
  let landing;
  try {
    landing = landingPath(path.resolve(out));
  } catch (err) {
    throw cannotWrite(out, err);
  }
  const rel = path.relative(fs.realpathSync.native(root), landing);
  if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) throw new Refusal(`--out ${out} is inside the reviewed repo`);
}

function parseFlags(argv) {
  const parsed = parseCli(argv, { repo: { type: "string" }, out: { type: "string" }, since: { type: "string" }, "max-chars": { type: "string" } });
  const { repo, out, since, "max-chars": maxChars = String(DEFAULT_MAX_CHARS) } = parsed?.values ?? {};
  if (!repo || !out || parsed.positionals.length > 0) throw new Refusal(USAGE);
  if (since !== undefined) {
    const time = /^\d{4}-\d{2}-\d{2}$/.test(since) ? Date.parse(since) : NaN;
    if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== since) throw new Refusal(`--since is not a YYYY-MM-DD date: ${since}`);
  }
  if (!/^\d+$/.test(maxChars) || Number(maxChars) === 0) throw new Refusal(`--max-chars is not a positive whole number: ${maxChars}`);
  return { repo: path.resolve(repo), out, since, maxChars: Number(maxChars) };
}

async function main(argv) {
  const { repo, out, since, maxChars } = parseFlags(argv);
  const git = (args) => gitSafe(repo, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  // repoSlug's runner gets `git -C <dir> …`; gitSafe adds its own -C, so the first two arguments go.
  const runner = (_command, args) => {
    try {
      return { status: 0, stdout: git(args.slice(2)) };
    } catch {
      return { status: 1, stdout: "" };
    }
  };
  const slug = repoSlug(runner, repo);
  if (!slug) throw new Refusal(`${repo} has no GitHub origin remote`);
  const root = git(["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
  checkOut(out, root);

  const { issues, prs } = await fetchHistory(slug);
  const history = buildEntries(issues, prs);
  const digest = renderDigest(history, { maxChars, since });
  try {
    fs.writeFileSync(out, digest.text);
  } catch (err) {
    throw cannotWrite(out, err);
  }
  const { filing, filesStore } = backlogStore(root, slug);
  const summary = [
    `repo: ${slug}`,
    `entries: ${digest.written.length}`,
    `chores: ${history.chores.tests.length} test-gap, ${history.chores.docs.length} docs-drift`,
    `range: ${rangeOf(digest.written)}`,
    `lines: ${digest.text.split("\n").length - 1}`,
    `not covered: ${notCovered({ issues, prs, digest, since, filesStore }).join("; ") || "nothing"}`,
    `filing: ${filing}`,
  ];
  process.stdout.write(`${summary.join("\n")}\n`);
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`history: ${oneLine(err.message)}\n`);
    process.exitCode = 2;
  });
}
