// history.mjs — folds a repo's GitHub issues and merged PRs into occurrences: one entry per time a problem was seen. Built-ins only.
// Library: import { buildEntries, trimSection } from "./history.mjs"
//
// Issue and PR text is whatever people typed, so it is data here: headings are read only outside fenced code, and everything rendered is put on one line.

const DAY_MS = 86_400_000;
const FILES_LIMIT = 300;
const OPENING_LIMIT = 200;
const ITEM_LIMIT = 100;

/** The headings each text is read from, best first. Issues and PRs are written to different templates, so the lists are not shared. */
const HEADINGS = {
  issue: { symptom: ["Symptom", "What exists today", "Problem", "Goal"], cause: ["Cause", "Why it should change"], files: ["Affects", "What exists today"] },
  pr: { symptom: ["The bug", "The bugs"], cause: ["Why this shape"], files: [] },
};

const TYPE_PREFIX = /^[a-z]+(\([^)]*\))?!?:\s*/i;
const FIX_TITLE = /^(fix|perf|refactor)(\([^)]*\))?!?:/i;
const TEST_CHORE = /test gap|^(cover |untested |pin |test (?!suites?\b))/i;
const DOCS_CHORE = /docs drift|doc drift|docs-sync stamp|^re-baseline/i;
const LIST_ITEM = /^([-*]|\d+\.)\s/;

/**
 * One entry of the digest. Dates are GitHub's ISO strings; `symptom` and `cause` are untrimmed; `closed` is null on a PR and on an open issue.
 * @typedef {{ kind: "issue" | "pr", number: number, title: string, state: "open" | "fixed" | "rejected", opened: string, fixed: string | null,
 *   closed: string | null, prs: number[], symptom: string, cause: string | null, files: string[] }} Entry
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
    const heading = fenced ? null : /^## +(.+?)\s*$/.exec(line)?.[1];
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

/** The file paths in `text`, in order and once each: a token with a folder and an extension, without its line numbers. URLs are not paths. */
function pathsIn(text) {
  const found = new Set();
  for (const raw of text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").split(/[\s`"'<>|,;—]+|\]\(/)) {
    const token = raw
      .replace(/^[([{]*(\*{1,2}(?=[^/*]))?/, "")
      .replace(/[)\]}*_.:!?]+$/, "")
      .replace(/#.*$/, "")
      .replace(/(:\d+(-\d+)?)+$/, "");
    if (/^[^:]*\/[^/:]*\.[a-z][a-z0-9]*$/i.test(token)) found.add(token);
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

function choreKind(title) {
  const bare = title.replace(TYPE_PREFIX, "");
  if (TEST_CHORE.test(bare)) return "tests";
  return DOCS_CHORE.test(bare) ? "docs" : null;
}

function stateOf(issue) {
  if (issue.state === "OPEN") return "open";
  return issue.stateReason === "NOT_PLANNED" || issue.stateReason === "DUPLICATE" ? "rejected" : "fixed";
}

/**
 * Folds the arrays `gh issue list` and `gh pr list` print into occurrences. A groomed copy (its body has a `_From #N._` line naming a lower, fetched
 * number) and its original are one entry: the copy's, opened when the original was. A PR belongs to an issue GitHub says it closed, or to one it mentions
 * that closed within a day of the merge; a `fix`, `perf` or `refactor` PR that belongs to none is an entry of its own.
 * @returns {{ entries: Entry[], chores: { tests: number[], docs: number[] } }}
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
  const add = (entry) => {
    const chore = choreKind(entry.title);
    if (chore) chores[chore].push(entry.number);
    else entries.push(entry);
  };

  const attached = new Map();
  for (const pr of prs) {
    const near = (number) => {
      const closedAt = parsed.get(number)?.issue.closedAt;
      return Boolean(closedAt) && Math.abs(Date.parse(closedAt) - Date.parse(pr.mergedAt)) <= DAY_MS;
    };
    const mentioned = [...(pr.body ?? "").matchAll(/(?<![\w&/])#(\d+)\b/g)].map((m) => Number(m[1])).filter(near);
    const targets = new Set([...(pr.closingIssuesReferences ?? []).map((ref) => ref.number), ...mentioned].filter((n) => parsed.has(n) && !originals.has(n)));
    for (const number of targets) attached.set(number, [...(attached.get(number) ?? []), pr]);
    if (targets.size > 0 || !FIX_TITLE.test(pr.title)) continue;
    const { number, title, createdAt, mergedAt } = pr;
    add({ kind: "pr", number, title, state: "fixed", opened: createdAt, fixed: mergedAt, closed: null, prs: [], ...textsOf("pr", parseBody(pr.body)) });
  }

  for (const { issue, ...body } of parsed.values()) {
    const { number, title } = issue;
    if (originals.has(number)) continue;
    const own = (attached.get(number) ?? []).sort((a, b) => a.number - b.number);
    const state = stateOf(issue);
    const closed = state === "open" ? null : issue.closedAt;
    const lastMerge = own.map((pr) => pr.mergedAt).sort().at(-1);
    const fixed = state === "fixed" ? lastMerge ?? closed : null;
    add({ kind: "issue", number, title, state, opened: openedAt(number), fixed, closed, prs: own.map((pr) => pr.number), ...textsOf("issue", body) });
  }

  chores.tests.sort((a, b) => a - b);
  chores.docs.sort((a, b) => a - b);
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
