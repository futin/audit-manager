// Tests for history.mjs: the folding and the digest run in-process on plain arrays; the command line is spawned with a fake `gh`, no network.

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildEntries, trimSection } from "../tools/history.mjs";

const HOUR = 3_600_000;

/** An open issue as `gh issue list --json` prints it; `over` replaces fields. */
const issue = (number, over = {}) => ({
  number,
  title: `Issue ${number} breaks`,
  body: "",
  state: "OPEN",
  stateReason: "",
  createdAt: "2026-12-01T10:00:00Z",
  closedAt: null,
  ...over,
});
/** The fields of an issue closed at `closedAt` for `stateReason`. */
const closed = (closedAt, stateReason = "COMPLETED") => ({ state: "CLOSED", stateReason, closedAt });
/** A merged PR as `gh pr list --json` prints it; `closes` are the issue numbers GitHub says it closed. */
const pr = (number, { closes = [], ...over } = {}) => ({
  number,
  title: `docs: note ${number}`,
  body: "",
  createdAt: "2026-12-04T10:00:00Z",
  mergedAt: "2026-12-05T10:00:00Z",
  closingIssuesReferences: closes.map((n) => ({ number: n })),
  ...over,
});
const entriesOf = (issues, prs = []) => buildEntries(issues, prs).entries;
const only = (issues, prs = []) => {
  const entries = entriesOf(issues, prs);
  assert.equal(entries.length, 1, JSON.stringify(entries.map((e) => e.number)));
  return entries[0];
};
const numbers = (entries) => entries.map((e) => e.number).sort((a, b) => a - b);
const md = (...lines) => lines.join("\n");

// --- occurrences ---

test("a groomed pair is one entry: the original's opening date, the copy's state, PRs and texts", () => {
  const e = only(
    [
      issue(10, { ...closed("2026-12-02T09:00:00Z"), body: md("## Symptom", "", "the idea") }),
      issue(11, { ...closed("2026-12-05T11:00:00Z"), createdAt: "2026-12-02T09:00:00Z", body: md("## Symptom", "", "the plan", "", "## Cause", "", "why", "", "_From #10._") }),
    ],
    [pr(20, { closes: [11] })],
  );
  assert.equal(e.kind, "issue");
  assert.equal(e.number, 11);
  assert.equal(e.title, "Issue 11 breaks");
  assert.equal(e.state, "fixed");
  assert.equal(e.opened, "2026-12-01T10:00:00Z");
  assert.equal(e.fixed, "2026-12-05T10:00:00Z");
  assert.deepEqual(e.prs, [20]);
  assert.equal(e.symptom, "the plan");
  assert.match(e.cause, /^why/);
});

test("an original with two copies gives one entry per copy, both opened when the original was", () => {
  const entries = entriesOf(
    [
      issue(10, closed("2026-12-02T09:00:00Z")),
      issue(11, { createdAt: "2026-12-02T09:00:00Z", body: "_From #10._" }),
      issue(12, { ...closed("2026-12-05T10:01:00Z"), createdAt: "2026-12-02T09:01:00Z", body: "_From #10._" }),
    ],
    [pr(21, { closes: [12] })],
  );
  assert.deepEqual(numbers(entries), [11, 12]);
  const byNumber = Object.fromEntries(entries.map((e) => [e.number, e]));
  assert.equal(byNumber[11].opened, "2026-12-01T10:00:00Z");
  assert.equal(byNumber[12].opened, "2026-12-01T10:00:00Z");
  assert.equal(byNumber[11].state, "open");
  assert.equal(byNumber[12].state, "fixed");
});

test("a copy of a copy takes the opening date of the first original, and neither original is an entry", () => {
  const e = only([
    issue(10, closed("2026-12-02T09:00:00Z")),
    issue(11, { ...closed("2026-12-03T09:00:00Z"), createdAt: "2026-12-02T09:00:00Z", body: "_From #10._" }),
    issue(12, { createdAt: "2026-12-03T09:00:00Z", body: "_From #11._" }),
  ]);
  assert.equal(e.number, 12);
  assert.equal(e.opened, "2026-12-01T10:00:00Z");
});

test("a copy whose original was not fetched, or that names a higher number, stands alone", () => {
  const entries = entriesOf([
    issue(40, { createdAt: "2026-12-03T10:00:00Z", body: "_From #50._" }),
    issue(41, { createdAt: "2026-12-04T10:00:00Z", body: "_From #999._" }),
    issue(50, { createdAt: "2026-12-05T10:00:00Z" }),
  ]);
  assert.deepEqual(entries.map((e) => [e.number, e.opened]).sort(), [
    [40, "2026-12-03T10:00:00Z"],
    [41, "2026-12-04T10:00:00Z"],
    [50, "2026-12-05T10:00:00Z"],
  ]);
});

test("closed as not planned and closed as duplicate are both rejected, with a close date and no fix", () => {
  for (const reason of ["NOT_PLANNED", "DUPLICATE"]) {
    const e = only([issue(1, closed("2026-12-02T09:00:00Z", reason))]);
    assert.equal(e.state, "rejected", reason);
    assert.equal(e.fixed, null);
    assert.equal(e.closed, "2026-12-02T09:00:00Z");
  }
});

test("an open issue stays open and unfixed when a merged PR is attached, and lists that PR", () => {
  const e = only([issue(1)], [pr(2, { closes: [1] })]);
  assert.equal(e.state, "open");
  assert.equal(e.fixed, null);
  assert.equal(e.closed, null);
  assert.deepEqual(e.prs, [2]);
});

test("fixed is the close date without a PR, and the latest merge with several", () => {
  assert.equal(only([issue(1, closed("2026-12-02T09:00:00Z"))]).fixed, "2026-12-02T09:00:00Z");
  const e = only(
    [issue(1, closed("2026-12-02T09:00:00Z"))],
    [pr(3, { closes: [1], mergedAt: "2026-12-09T10:00:00Z" }), pr(2, { closes: [1], mergedAt: "2026-12-07T10:00:00Z" })],
  );
  assert.equal(e.fixed, "2026-12-09T10:00:00Z");
  assert.deepEqual(e.prs, [2, 3]);
  assert.equal(e.closed, "2026-12-02T09:00:00Z");
});

// --- attaching ---

test("a mention attaches a PR when the issue closed within 24 hours of the merge, either way", () => {
  const merge = Date.parse("2026-12-05T10:00:00Z");
  const prsAt = (hours) => only([issue(30, closed(new Date(merge + hours * HOUR).toISOString()))], [pr(31, { body: "Part of #30." })]).prs;
  assert.deepEqual(prsAt(-23), [31]);
  assert.deepEqual(prsAt(23), [31]);
  assert.deepEqual(prsAt(-25), []);
  assert.deepEqual(prsAt(25), []);
});

test("a mention of an open issue, or of a number that is no known issue, attaches nothing", () => {
  assert.deepEqual(only([issue(30)], [pr(31, { body: "See #30." })]).prs, []);
  assert.deepEqual(entriesOf([], [pr(31, { title: "fix: x", body: "See #30." })]).map((e) => [e.kind, e.number]), [["pr", 31]]);
});

test("a mention needs the exact number and this repo: #301, other/repo#30 and &#30; are not #30", () => {
  for (const body of ["#301", "other/repo#30", "&#30;"]) {
    assert.deepEqual(only([issue(30, closed("2026-12-05T10:00:00Z"))], [pr(31, { body })]).prs, [], body);
  }
});

test("a fix PR that names only a groomed original is an occurrence of its own", () => {
  const entries = entriesOf(
    [issue(10, closed("2026-12-05T09:00:00Z")), issue(11, { createdAt: "2026-12-05T09:00:00Z", body: "_From #10._" })],
    [pr(20, { title: "fix: a first half", body: "Found while grooming #10." })],
  );
  assert.deepEqual(numbers(entries), [11, 20]);
  assert.deepEqual(entries.find((e) => e.number === 11).prs, []);
});

test("an unattached fix, perf or refactor PR is an entry, fixed at its merge", () => {
  for (const title of ["fix: a", "fix(scope)!: a", "perf: a", "refactor(x): a"]) {
    const e = only([], [pr(5, { title })]);
    assert.equal(e.kind, "pr", title);
    assert.equal(e.state, "fixed");
    assert.equal(e.title, title);
    assert.equal(e.opened, "2026-12-04T10:00:00Z");
    assert.equal(e.fixed, "2026-12-05T10:00:00Z");
    assert.equal(e.closed, null);
    assert.deepEqual(e.prs, []);
  }
});

test("an unattached PR of another type is no entry", () => {
  for (const title of ["docs: a", "chore: a", "feat: a", "fixture: a", "Fix the thing"]) assert.deepEqual(entriesOf([], [pr(5, { title })]), [], title);
});

// --- headings ---

const textsOf = (body, kind = "issue") => {
  const e = kind === "issue" ? only([issue(1, { body })]) : only([], [pr(1, { title: "fix: a", body })]);
  return [e.symptom, e.cause];
};

test("an issue's symptom and cause come from each heading of its list", () => {
  for (const h of ["Symptom", "What exists today", "Problem", "Goal"]) assert.deepEqual(textsOf(md("intro", `## ${h}`, "", "text", "## Verify", "v")), ["text", null], h);
  for (const h of ["Cause", "Why it should change"]) assert.equal(textsOf(md("## Symptom", "s", `## ${h}`, "", "text", "", "## Fix", "f"))[1], "text", h);
});

test("a PR's symptom and cause come from each heading of its list", () => {
  for (const h of ["The bug", "The bugs"]) assert.deepEqual(textsOf(md("intro", `## ${h}`, "", "text", "## Verification", "v"), "pr"), ["text", null], h);
  assert.deepEqual(textsOf(md("## The bug", "b", "## Why this shape", "w", "## Result", "r"), "pr"), ["b", "w"]);
});

test("the first heading of the list wins, whatever the order in the body", () => {
  assert.deepEqual(textsOf(md("## Goal", "g", "## Problem", "p", "## What exists today", "w", "## Symptom", "s")), ["s", null]);
  assert.deepEqual(textsOf(md("## Goal", "g", "## Problem", "p", "## What exists today", "w")), ["w", null]);
  assert.deepEqual(textsOf(md("## Goal", "g", "## Problem", "p")), ["p", null]);
  assert.equal(textsOf(md("## Why it should change", "w", "## Cause", "c"))[1], "c");
  assert.equal(textsOf(md("## The bugs", "bs", "## The bug", "b"), "pr")[0], "b");
});

test("issues and PRs do not share their heading lists", () => {
  const issueBody = md("## The bug", "b", "## Why this shape", "w");
  assert.deepEqual(textsOf(issueBody), [issueBody, null]);
  const prBody = md("## Symptom", "s", "## Cause", "c");
  assert.deepEqual(textsOf(prBody, "pr"), [prBody, null]);
});

test("a body with no known heading is the symptom itself", () => {
  assert.deepEqual(textsOf("just text"), ["just text", null]);
});

test("CRLF line endings do not hide the headings or the _From line", () => {
  assert.deepEqual(textsOf("## Symptom\r\n\r\ntext\r\n\r\n## Cause\r\n\r\nwhy\r\n"), ["text", "why"]);
  assert.deepEqual(numbers(entriesOf([issue(10, closed("2026-12-02T09:00:00Z")), issue(11, { body: "a\r\n\r\n_From #10._\r\n" })])), [11]);
});

test("a heading or a _From line inside a fenced block is text", () => {
  for (const [open, close] of [["```md", "```"], ["~~~", "~~~"], ["````", "````"]]) {
    const inner = open === "````" ? ["```", "## Cause", "```"] : ["## Cause"];
    const [symptom, cause] = textsOf(md("## Symptom", "s", open, ...inner, "not it", close, "after"));
    assert.match(symptom, /not it[^]*after$/, open);
    assert.equal(cause, null, open);
    const body = md(open, "_From #10._", close);
    assert.deepEqual(numbers(entriesOf([issue(10), issue(11, { body })])), [10, 11], open);
  }
});

test("a null or empty body gives an entry with its title and nothing else", () => {
  for (const body of [null, ""]) {
    for (const e of [only([issue(1, { body })]), only([], [pr(1, { title: "fix: a", body })])]) {
      assert.ok(e.title);
      assert.equal(e.symptom, "");
      assert.equal(e.cause, null);
      assert.deepEqual(e.files, []);
    }
  }
});

// --- files ---

const filesOf = (body) => only([issue(1, { body })]).files;

test("files come from Affects, else What exists today, else the body", () => {
  const affects = md("body/x.ts", "## What exists today", "today/y.ts", "## Affects", "- `aff/z.ts`");
  assert.deepEqual(filesOf(affects), ["aff/z.ts"]);
  assert.deepEqual(filesOf(md("body/x.ts", "## What exists today", "today/y.ts")), ["today/y.ts"]);
  assert.deepEqual(filesOf(md("body/x.ts", "## Symptom", "sym/w.ts")), ["body/x.ts", "sym/w.ts"]);
  assert.deepEqual(filesOf(md("body/x.ts", "## Affects", "the whole board")), ["body/x.ts"]);
});

test("a PR's files come from the whole body even with an Affects heading", () => {
  const e = only([], [pr(1, { title: "fix: a", body: md("body/x.ts", "## Affects", "aff/z.ts") })]);
  assert.deepEqual(e.files, ["body/x.ts", "aff/z.ts"]);
});

test("line numbers and duplicates are removed, and a URL is not a path", () => {
  const body = md("`a/b.ts:12` and **`a/b.ts:12-40`** (a/b.ts), [link](docs/c.md#part).", "https://a.b/c.html <https://a.b/d.html> [x](https://a.b/e.html)", "plain.ts src/ and/or v1/2.0");
  assert.deepEqual(filesOf(body), ["a/b.ts", "docs/c.md"]);
});

test("the file list keeps whole paths up to 300 characters and ends at the first that does not fit", () => {
  const p = (name, length) => `${name}/`.padEnd(length - 3, "x") + ".ts";
  const [a, b, c, d] = [p("a", 140), p("b", 140), p("c", 40), p("d", 10)];
  assert.deepEqual(filesOf(md(a, b, c, d)), [a, b]);
});

// --- chores ---

test("test-gap and docs-drift items are listed by number and get no entry", () => {
  const tests = ["Test gaps: x", "COVER five gaps", "Test the spawn route", "Untested branches: x", "Pin four rules"];
  const docs = ["Docs drift: x", "Fix doc drift in x", "Refresh docs-sync stamps", "Re-baseline 12 docs"];
  const { entries, chores } = buildEntries(
    [...tests, ...docs].map((title, i) => issue(i + 1, { title })),
    [pr(50, { title: "fix(board): cover two gaps" }), pr(51, { title: "test: cover five gaps" })],
  );
  assert.deepEqual(entries, []);
  assert.deepEqual(chores, { tests: [1, 2, 3, 4, 5, 50], docs: [6, 7, 8, 9] });
});

test("a groomed chore lists the copy's number only", () => {
  const { entries, chores } = buildEntries(
    [issue(1, { title: "Test gaps: x", ...closed("2026-12-02T09:00:00Z") }), issue(2, { title: "Test gaps: x", body: "_From #1._" })],
    [],
  );
  assert.deepEqual(entries, []);
  assert.deepEqual(chores, { tests: [2], docs: [] });
});

test("titles that only resemble a chore stay entries", () => {
  const titles = ["Test suites flood CI", "Test suite hangs", "Tests leak dirs", "docs-sync crashes on x", "Coverage credits reads"];
  const { entries, chores } = buildEntries(titles.map((title, i) => issue(i + 1, { title })), []);
  assert.deepEqual(entries.map((e) => e.title), titles);
  assert.deepEqual(chores, { tests: [], docs: [] });
});

// --- trimSection ---

const PARAGRAPH = "p".repeat(300);
const item = (letter) => `- ${letter.repeat(998)}`;
const list = (letters) => [PARAGRAPH, "", ...[...letters].map(item)].join("\n");
const head = (letters) => ["p".repeat(200), ...[...letters].map((l) => item(l).slice(0, 100))].join(" ");

test("trimSection: an over-long list keeps the opening and the start of every item", () => {
  assert.equal(trimSection(list("abc"), 600), head("abc"));
});

test("trimSection: many items are then cut at the limit, with the same piece sizes at a smaller limit", () => {
  const at600 = trimSection(list("abcdef"), 600);
  assert.equal(at600, head("abcdef").slice(0, 600));
  assert.equal(at600.length, 600);
  assert.ok(at600.endsWith("dddd"));
  const at250 = trimSection(list("abcdef"), 250);
  assert.equal(at250, head("abcdef").slice(0, 250));
  assert.equal(at250.length, 250);
  assert.ok(at250.endsWith("aaaa"));
});

test("trimSection: *, N. and indented or fenced markers", () => {
  const long = "x".repeat(700);
  assert.equal(trimSection(`* a${long}\n12. b${long}`, 600), `* a${"x".repeat(97)} 12. b${"x".repeat(95)}`);
  const nested = `- a${long}\n  - nested\n\`\`\`\n- fenced\n\`\`\`\n- b${long}`;
  assert.equal(trimSection(nested, 600), `- a${"x".repeat(97)} - b${"x".repeat(97)}`);
  assert.equal(trimSection(`**bold** ${long}\n-dash`, 600), `**bold** ${long}`.slice(0, 600));
});

test("trimSection: without a list the first characters are kept; a short section is whole, on one line", () => {
  assert.equal(trimSection("y".repeat(900), 600), "y".repeat(600));
  assert.equal(trimSection("a\n\n- b\t c\n- d ", 600), "a - b c - d");
  assert.equal(trimSection("", 600), "");
});
