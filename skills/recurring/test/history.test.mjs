// Tests for history.mjs: the folding and the digest run in-process on plain arrays; the command line is spawned with a fake `gh`, no network.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import "../../audit/test/tmp-cleanup.mjs";
import { buildEntries, renderDigest, trimSection } from "../tools/history.mjs";

const HOUR = 3_600_000;

/** An open issue as GitHub's GraphQL API answers it; `over` replaces fields. */
const issue = (number, over = {}) => ({
  number,
  title: `Issue ${number} breaks`,
  body: "",
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-12-01T10:00:00Z",
  closedAt: null,
  ...over,
});
/** The fields of an issue closed at `closedAt` for `stateReason`. */
const closed = (closedAt, stateReason = "COMPLETED") => ({ state: "CLOSED", stateReason, closedAt });
/** A merged PR as `buildEntries` takes it, its closing issues a plain array; `closes` are the issue numbers GitHub says it closed. */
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
      issue(11, {
        ...closed("2026-12-05T11:00:00Z"),
        createdAt: "2026-12-02T09:00:00Z",
        body: md("## Symptom", "", "the plan", "", "## Cause", "", "why", "", "_From #10._"),
      }),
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

test("a mention adds nothing to an issue GitHub names a closing PR for, so a follow-up fix is an occurrence of its own", () => {
  const entries = entriesOf(
    [issue(30, closed("2026-12-05T10:00:00Z"))],
    [
      pr(31, { closes: [30], mergedAt: "2026-12-05T10:00:00Z" }),
      pr(32, { title: "fix: a second cause", body: "Follows on from #30.", mergedAt: "2026-12-06T09:00:00Z" }),
      pr(33, { body: "Documents #30.", mergedAt: "2026-12-06T09:30:00Z" }),
    ],
  );
  assert.deepEqual(numbers(entries), [30, 32]);
  const e = entries.find((x) => x.number === 30);
  assert.deepEqual([e.prs, e.fixed], [[31], "2026-12-05T10:00:00Z"]);
});

test("a PR that closes an issue is not attached to another it only mentions", () => {
  const entries = entriesOf(
    [issue(30, closed("2026-12-05T09:00:00Z")), issue(40, closed("2026-12-05T10:00:00Z"))],
    [pr(41, { title: "fix: a", closes: [40], body: "Found while grooming #30." })],
  );
  assert.deepEqual(entries.map((e) => [e.number, e.prs, e.fixed]), [
    [30, [], "2026-12-05T09:00:00Z"],
    [40, [41], "2026-12-05T10:00:00Z"],
  ]);
});

test("a fix PR that mentions only a rejected issue is an occurrence of its own", () => {
  const entries = entriesOf([issue(30, closed("2026-12-05T09:00:00Z", "NOT_PLANNED"))], [pr(31, { title: "fix: a", body: "Unlike #30." })]);
  assert.deepEqual(entries.map((e) => [e.kind, e.number, e.prs]).sort((a, b) => a[1] - b[1]), [["issue", 30, []], ["pr", 31, []]]);
});

test("a fix PR attached by a mention alone keeps its title on the entry; other types and closing PRs do not", () => {
  const [byMention, byClosing] = entriesOf(
    [issue(30, closed("2026-12-05T10:00:00Z")), issue(40, closed("2026-12-05T10:00:00Z"))],
    [pr(32, { title: "fix: heartbeat", body: "#30" }), pr(31, { title: "perf: b", body: "#30" }), pr(33, { body: "#30" }), pr(41, { title: "fix: c", closes: [40] })],
  );
  assert.deepEqual(byMention.prs, [31, 32, 33]);
  assert.deepEqual(byMention.mentions, [{ number: 31, title: "perf: b" }, { number: 32, title: "fix: heartbeat" }]);
  assert.deepEqual(byClosing.mentions, []);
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
  for (const h of ["Symptom", "What exists today", "Problem", "Goal"])
    assert.deepEqual(textsOf(md("intro", `## ${h}`, "", "text", "## Verify", "v")), ["text", null], h);
  for (const h of ["Cause", "Why it should change"])
    assert.equal(textsOf(md("## Symptom", "s", `## ${h}`, "", "text", "", "## Fix", "f"))[1], "text", h);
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

test("a crafted heading of spaces and a line separator is read at once", () => {
  const start = performance.now();
  textsOf(`##${" ".repeat(3000)}a\u2028b`);
  assert.ok(performance.now() - start < 1000);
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
  const body = md(
    "`a/b.ts:12` and **`a/b.ts:12-40`** (a/b.ts), [link](docs/c.md#part).",
    "https://a.b/c.html <https://a.b/d.html> [x](https://a.b/e.html)",
    "plain.ts src/ and/or v1/2.0",
  );
  assert.deepEqual(filesOf(body), ["a/b.ts", "docs/c.md"]);
  assert.deepEqual(filesOf("`<runDir>/loop.json` and ~/.am/run.json"), ["~/.am/run.json"]);
});

test("a list of line numbers is cut with the punctuation after it, and anything else after a colon is no path", () => {
  assert.deepEqual(filesOf("src/a.ts:12-14:3)."), ["src/a.ts"]);
  assert.deepEqual(filesOf("src/a.ts:12x"), []);
});

test("the file list keeps whole paths up to 300 characters and ends at the first that does not fit", () => {
  const p = (name, length) => `${name}/`.padEnd(length - 3, "x") + ".ts";
  const [a, b, c, d] = [p("a", 140), p("b", 140), p("c", 40), p("d", 10)];
  assert.deepEqual(filesOf(md(a, b, c, d)), [a, b]);
});

// --- chores ---

const choreNumbers = ({ tests, docs }) => ({ tests: tests.map((c) => c.number), docs: docs.map((c) => c.number) });

test("test-gap and docs-drift items are listed and get no entry", () => {
  const tests = ["Test gaps: x", "COVER five gaps", "Test the spawn route", "Untested branches: x", "Pin four rules"];
  const docs = ["Docs drift: x", "Fix doc drift in x", "Refresh docs-sync stamps", "Re-baseline 12 docs"];
  const { entries, chores } = buildEntries(
    [...tests, ...docs].map((title, i) => issue(i + 1, { title })),
    [pr(50, { title: "fix(board): cover two gaps" }), pr(51, { title: "test: cover five gaps" })],
  );
  assert.deepEqual(entries, []);
  assert.deepEqual(choreNumbers(chores), { tests: [1, 2, 3, 4, 5, 50], docs: [6, 7, 8, 9] });
  assert.deepEqual(chores.tests[0], { kind: "issue", number: 1, title: "Test gaps: x", state: "open" });
  assert.deepEqual(chores.tests.at(-1), { kind: "pr", number: 50, title: "fix(board): cover two gaps", state: "fixed" });
});

test("a groomed chore lists the copy's number only", () => {
  const { entries, chores } = buildEntries(
    [issue(1, { title: "Test gaps: x", ...closed("2026-12-02T09:00:00Z") }), issue(2, { title: "Test gaps: x", body: "_From #1._" })],
    [],
  );
  assert.deepEqual(entries, []);
  assert.deepEqual(choreNumbers(chores), { tests: [2], docs: [] });
});

test("a test-gap title on an item that describes a defect stays an entry; a docs-drift one does not", () => {
  const { entries, chores } = buildEntries(
    [
      issue(1, { title: "Pin write routes hang when the save throws", body: md("## Symptom", "", "a hang") }),
      issue(2, { title: "Cover image is cropped", body: md("## Cause", "", "a wrong size") }),
      issue(3, { title: "Docs drift: x", body: md("## Symptom", "", "a stale line") }),
      issue(4, { title: "Cover five gaps", body: md("## Goal", "", "tests") }),
    ],
    [pr(5, { title: "fix: test server leaks its port", body: md("## The bug", "", "a leak") }), pr(6, { title: "fix: cover two gaps", body: md("## What changed", "", "x") })],
  );
  assert.deepEqual(numbers(entries), [1, 2, 5]);
  assert.deepEqual(choreNumbers(chores), { tests: [4, 6], docs: [3] });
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

// --- the digest ---

/** A digest entry; `over` replaces fields. */
const entry = (number, over = {}) => ({
  kind: "issue",
  number,
  title: `Issue ${number}`,
  state: "open",
  opened: "2026-12-01T10:00:00Z",
  fixed: null,
  closed: null,
  prs: [],
  symptom: "",
  cause: null,
  files: [],
  mentions: [],
  ...over,
});
const fixedOn = (number, day, over = {}) => entry(number, { state: "fixed", fixed: `${day}T10:00:00Z`, closed: `${day}T10:00:00Z`, ...over });
const rejectedOn = (number, day, over = {}) => entry(number, { state: "rejected", closed: `${day}T10:00:00Z`, ...over });
const NO_CHORES = { tests: [], docs: [] };
const digest = (entries, options = {}, chores = NO_CHORES) => renderDigest({ entries, chores }, { maxChars: 240_000, ...options });
const keptIn = (d) => numbers(d.written);
const NOTHING_DROPPED = { rejected: 0, fixed: 0, since: 0 };

test("digest: a whole block, the order by opening date then number, and the chores last", () => {
  const { text, written } = digest(
    [
      entry(9, { opened: "2026-12-03T10:00:00Z" }),
      entry(8, { opened: "2026-12-03T10:00:00Z" }),
      fixedOn(12, "2026-12-05", { opened: "2026-12-01T10:00:00Z", title: "A title", symptom: "what\nhappens", cause: "why", files: ["a/b.ts", "c/d.ts"] }),
    ],
    {},
    { tests: [{ kind: "issue", number: 1, title: "Test\ngaps", state: "open" }, { kind: "pr", number: 2, title: "fix: cover x", state: "fixed" }], docs: [] },
  );
  assert.equal(
    text,
    [
      "#12 fixed · opened 2026-12-01 10:00 · fixed 2026-12-05 10:00",
      "  A title",
      "  symptom: what happens",
      "  cause: why",
      "  files: a/b.ts, c/d.ts",
      "",
      "#8 open · opened 2026-12-03 10:00",
      "  Issue 8",
      "",
      "#9 open · opened 2026-12-03 10:00",
      "  Issue 9",
      "",
      "chores",
      "  test-gap (2)",
      "    #1 open · Test gaps",
      "    PR 2 fixed · fix: cover x",
      "  docs-drift (0)",
      "",
    ].join("\n"),
  );
  assert.deepEqual(written.map((e) => e.number), [12, 8, 9]);
});

test("digest: fix PRs attached by a mention alone are named under the title", () => {
  const { text } = digest([fixedOn(1, "2026-12-05", { prs: [31, 32], mentions: [{ number: 31, title: "fix: a\n#9 open" }, { number: 32, title: "perf: b" }] })]);
  assert.deepEqual(text.split("\n").slice(1, 4), ["  Issue 1", "  by mention: PR 31 fix: a #9 open; PR 32 perf: b", ""]);
});

test("digest: every form of the first line, in UTC whatever the zone", () => {
  const saved = process.env.TZ;
  process.env.TZ = "Pacific/Kiritimati";
  try {
    assert.notEqual(new Date(2026, 0, 1).getTimezoneOffset(), 0);
    const opened = "2026-12-01T23:30:59Z";
    const first = (e) => digest([{ ...e, opened }]).text.split("\n")[0];
    assert.equal(first(fixedOn(225, "2026-12-21", { prs: [258] })), "#225 fixed · opened 2026-12-01 23:30 · fixed 2026-12-21 10:00 by PR 258");
    assert.equal(first(fixedOn(225, "2026-12-21", { prs: [145, 151] })), "#225 fixed · opened 2026-12-01 23:30 · fixed 2026-12-21 10:00 by PRs 145, 151");
    assert.equal(first(fixedOn(225, "2026-12-21")), "#225 fixed · opened 2026-12-01 23:30 · fixed 2026-12-21 10:00");
    assert.equal(first(fixedOn(41, "2026-12-21", { kind: "pr", closed: null })), "PR 41 fixed · opened 2026-12-01 23:30 · fixed 2026-12-21 10:00");
    assert.equal(first(entry(7)), "#7 open · opened 2026-12-01 23:30");
    assert.equal(first(entry(7, { prs: [145] })), "#7 open · opened 2026-12-01 23:30 · PR 145");
    assert.equal(first(entry(7, { prs: [145, 151] })), "#7 open · opened 2026-12-01 23:30 · PRs 145, 151");
    assert.equal(first(rejectedOn(7, "2026-12-09")), "#7 rejected · opened 2026-12-01 23:30 · closed 2026-12-09 10:00");
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test("digest: text that imitates an entry can never start a line", () => {
  const fake = "x\r\n#12 fixed · opened 2026-12-01 10:00\u2028#13 open\u0085#14 open";
  const { text } = digest([entry(1, { title: fake, symptom: fake, cause: fake, files: ["a/b.ts"] })]);
  const starts = text.split(/[\r\n\u2028\u2029\u0085]/).filter((line) => /^(#|PR )/.test(line));
  assert.deepEqual(starts, ["#1 open · opened 2026-12-01 10:00"]);
});

const LONG = "x".repeat(700);
/** The digest's size when its texts are cut to `limit`, measured on a copy whose texts already are. */
const sizeAt = (entries, limit) => {
  const cut = (text) => text && text.slice(0, limit);
  return digest(entries.map((e) => ({ ...e, symptom: cut(e.symptom), cause: cut(e.cause) }))).text.length;
};

test("digest: the texts shrink to 400 and then 250 before anything is dropped", () => {
  const entries = [entry(1, { symptom: LONG, cause: LONG }), rejectedOn(2, "2026-12-02", { symptom: LONG }), fixedOn(3, "2026-12-02", { symptom: LONG })];
  for (const [maxChars, limit] of [
    [sizeAt(entries, 600), 600],
    [sizeAt(entries, 600) - 1, 400],
    [sizeAt(entries, 400), 400],
    [sizeAt(entries, 400) - 1, 250],
    [sizeAt(entries, 250), 250],
  ]) {
    const d = digest(entries, { maxChars });
    assert.equal(d.limit, limit);
    assert.deepEqual(d.dropped, NOTHING_DROPPED);
    assert.equal(d.overBudget, false);
    assert.deepEqual(keptIn(d), [1, 2, 3]);
    assert.equal(d.text.length, sizeAt(entries, limit));
  }
});

test("digest: rejected entries go first by oldest close, then fixed ones by oldest fix, only as many as needed", () => {
  const entries = [
    entry(1),
    rejectedOn(2, "2026-12-09"),
    rejectedOn(3, "2026-12-08"),
    fixedOn(4, "2026-12-09", { opened: "2026-11-01T10:00:00Z" }),
    fixedOn(5, "2026-12-07"),
  ];
  const size = (...kept) => digest(entries.filter((e) => kept.includes(e.number))).text.length;
  const at = (maxChars) => digest(entries, { maxChars });

  const one = at(size(1, 2, 3, 4, 5) - 1);
  assert.deepEqual(keptIn(one), [1, 2, 4, 5]);
  assert.deepEqual(one.dropped, { rejected: 1, fixed: 0, since: 0 });
  assert.equal(one.limit, 250);
  assert.equal(one.text.length, size(1, 2, 4, 5));

  const three = at(size(1, 4));
  assert.deepEqual(keptIn(three), [1, 4]);
  assert.deepEqual(three.dropped, { rejected: 2, fixed: 1, since: 0 });
  assert.equal(three.overBudget, false);
});

test("digest: open entries are all kept when they alone are over the budget, and it says so", () => {
  const d = digest([entry(1), entry(2), fixedOn(3, "2026-12-05"), rejectedOn(4, "2026-12-05")], { maxChars: 10 });
  assert.deepEqual(keptIn(d), [1, 2]);
  assert.equal(d.overBudget, true);
});

test("digest: since leaves out what was fixed or rejected before that day, and never an open entry", () => {
  const d = digest(
    [
      fixedOn(1, "2026-12-09"),
      rejectedOn(2, "2026-12-09"),
      fixedOn(3, "2026-12-10", { fixed: "2026-12-10T00:00:00Z" }),
      rejectedOn(4, "2026-12-10"),
      entry(5, { opened: "2026-11-01T10:00:00Z" }),
    ],
    { since: "2026-12-10" },
  );
  assert.deepEqual(keptIn(d), [3, 4, 5]);
  assert.deepEqual(d.dropped, { rejected: 0, fixed: 0, since: 2 });
});

// --- the command line ---

const CLI = new URL("../tools/history.mjs", import.meta.url).pathname;
const REAL_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const made = [];
process.on("exit", () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "recurring-")));
  made.push(dir);
  return dir;
};
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const script = (file, content) => {
  write(file, content);
  fs.chmodSync(file, 0o755);
};

// The fake commands are written once and shared: macOS checks a new executable on its first run, which costs about a second per file.
const GIT_ONLY = path.join(tmp(), "bin");
const GIT_AND_GH = path.join(tmp(), "bin");
for (const bin of [GIT_ONLY, GIT_AND_GH]) script(path.join(bin, "git"), `#!/bin/sh\nexec "${REAL_GIT}" "$@"\n`);
script(
  path.join(GIT_AND_GH, "gh"),
  `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const fail = (exit, stderr) => { process.stderr.write(stderr); process.exit(exit); };
if (args[0] !== "api" || args[1] !== "graphql") fail(1, 'Unknown JSON field: "stateReason"\\n');
const fields = {};
for (let i = 2; i < args.length; i += 2) {
  if (args[i] !== "-f") fail(1, "unknown flag: " + args[i] + "\\n");
  const at = args[i + 1].indexOf("=");
  fields[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1);
}
const { query, after } = fields;
const kind = query.includes("pullRequests(") ? "pr" : "issue";
const dir = process.env.FAKE_GH_DIR;
const log = dir + "/calls-" + kind + ".jsonl";
fs.appendFileSync(log, JSON.stringify({ args, fields, cwd: process.cwd() }) + "\\n");
const calls = fs.readFileSync(log, "utf8").trim().split("\\n").length;
let answer = JSON.parse(fs.readFileSync(dir + "/answers.json", "utf8"))[kind];
if (answer.exit && calls >= (answer.onCall ?? 1)) fail(answer.exit, answer.stderr);
if (answer.exit) answer = answer.items;
if (typeof answer === "string") { process.stdout.write(answer); process.exit(0); }
const from = after === undefined ? 0 : Number(/^cursor:(\\d+)$/.exec(after)[1]);
const to = Math.min(from + 100, answer.length);
const asked = ([name]) => new RegExp("\\\\b" + name + "\\\\b").test(query);
const node = (item) => {
  const refs = item.closingIssuesReferences;
  return Object.fromEntries(Object.entries({ ...item, ...(refs && { closingIssuesReferences: { nodes: refs } }) }).filter(asked));
};
const page = { nodes: answer.slice(from, to).map(node), pageInfo: { hasNextPage: to < answer.length, endCursor: "cursor:" + to } };
process.stdout.write(JSON.stringify({ data: { repository: { [kind === "pr" ? "pullRequests" : "issues"]: page } } }));
`,
);

/**
 * A git repo with `files` and an `origin`, run with git and, unless `gh` is null, a fake `gh` on PATH. That gh knows only `api graphql` and refuses every
 * other command as gh 2.46.0 refuses an unknown `--json` field. `gh` maps `issue` and `pr` to that list's items, served in pages of 100 with only the
 * fields the query names; to a string, printed as it is; or to `{ exit, stderr, onCall, items }`, which fails from call `onCall` on (the first unless
 * given) and serves `items` before it. `calls` gives a list's recorded calls: `{ args, fields, cwd }`, `fields` being the `-f` values.
 */
function setup({ remote = "https://github.com/me/thing.git", files = {}, gh = {} } = {}) {
  const dir = tmp();
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "--template=", repo]); // no sample hooks: fifteen files fewer per case
  if (remote) execFileSync("git", ["-C", repo, "remote", "add", "origin", remote]);
  for (const [rel, content] of Object.entries(files)) write(path.join(repo, rel), content);
  write(path.join(dir, "answers.json"), JSON.stringify({ issue: [], pr: [], ...gh }));
  const env = { ...process.env, PATH: gh ? GIT_AND_GH : GIT_ONLY, FAKE_GH_DIR: dir, TZ: "Pacific/Kiritimati" };
  const out = path.join(dir, "digest.txt");
  const run = (args = ["--repo", repo, "--out", out]) =>
    new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: dir, env }, (err, stdout, stderr) => {
        resolve({ status: err ? err.code : 0, stdout, stderr });
      });
    });
  const calls = (kind) => {
    const lines = fs.readFileSync(path.join(dir, `calls-${kind}.jsonl`), "utf8").trim().split("\n");
    return lines.map((line) => JSON.parse(line));
  };
  return { dir, repo, out, run, calls };
}
const lineOf = (result, name) => result.stdout.split("\n").find((line) => line.startsWith(`${name}: `));

/** Asserts exit 2 with one stderr line matching `pattern`, nothing on stdout and no digest. */
async function refuses(s, args, pattern) {
  const r = await s.run(args);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^[^\n]+\n$/);
  assert.match(r.stderr, pattern);
  assert.equal(r.stdout, "");
  assert.ok(!fs.existsSync(s.out));
}

// Each case has its own folder, so they can overlap; four at a time keeps a small machine usable.
describe("cli", { concurrency: 4 }, () => {
  test("a full run writes the digest and prints the summary", async () => {
    const s = setup({
      gh: {
        issue: [
          issue(1, { ...closed("2026-12-05T10:01:00Z"), body: "## Symptom\n\nboom" }),
          issue(2, { title: "Test gaps: x" }),
          issue(3, { title: "Docs drift: x" }),
          issue(4, closed("2026-12-09T23:00:00Z", "NOT_PLANNED")),
        ],
        pr: [pr(5, { closes: [1] })],
      },
    });
    const r = await s.run();
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
    const text = fs.readFileSync(s.out, "utf8");
    assert.equal(
      r.stdout,
      [
        "repo: me/thing",
        "entries: 2",
        "chores: 1 test-gap, 1 docs-drift",
        "range: 2026-12-01 to 2026-12-09",
        `lines: ${text.split("\n").length - 1}`,
        "not covered: nothing",
        "filing: print only",
        "",
      ].join("\n"),
    );
    assert.match(text, /^#1 fixed · opened 2026-12-01 10:00 · fixed 2026-12-05 10:00 by PR 5\n {2}Issue 1 breaks\n {2}symptom: boom\n/);
    for (const kind of ["issue", "pr"]) {
      const [{ args, fields, cwd }, ...more] = s.calls(kind);
      assert.deepEqual(more, []);
      assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
      assert.deepEqual(Object.keys(fields), ["query", "owner", "name"]);
      assert.equal(fields.owner, "me");
      assert.equal(fields.name, "thing");
      assert.match(fields.query, /first: 100, after: \$after, orderBy: \{ ?field: CREATED_AT, direction: DESC ?\}/);
      // Every issue, open or closed, but only the PRs that were merged.
      assert.equal(/states: MERGED\b/.test(fields.query), kind === "pr");
      assert.equal(/\bstates:/.test(fields.query), kind === "pr");
      assert.ok(!cwd.startsWith(s.repo), cwd);
    }
    assert.equal(execFileSync("git", ["-C", s.repo, "status", "--porcelain"], { encoding: "utf8" }), "");
  });

  test("a relative --repo and --out work, and an issue GitHub closed in another repo is not this repo's", async () => {
    const elsewhere = { number: 1, url: "https://github.com/me/other/issues/1" };
    const here = { number: 2, url: "https://github.com/Me/Thing/issues/2" };
    const s = setup({ gh: { issue: [issue(1), issue(2)], pr: [{ ...pr(5), closingIssuesReferences: [elsewhere, here] }] } });
    assert.equal((await s.run(["--repo", "repo", "--out", "digest.txt"])).status, 0);
    const text = fs.readFileSync(s.out, "utf8");
    assert.match(text, /^#1 open · opened 2026-12-01 10:00$/m);
    assert.match(text, /^#2 open · opened 2026-12-01 10:00 · PR 5$/m);
  });

  test("each step taken for size, and the entries before --since, are named under not covered", async () => {
    const body = `## Symptom\n\n${LONG}`;
    const s = setup({
      gh: {
        issue: [
          issue(1, { body }),
          issue(2, { ...closed("2026-12-02T10:00:00Z"), body }),
          issue(3, { ...closed("2026-12-03T10:00:00Z", "DUPLICATE"), body }),
        ],
      },
    });
    const notCovered = async (...extra) => lineOf(await s.run(["--repo", s.repo, "--out", s.out, ...extra]), "not covered");
    assert.equal(await notCovered("--max-chars", "1900"), "not covered: texts cut to 400 characters");
    assert.equal(await notCovered("--max-chars", "1300"), "not covered: texts cut to 250 characters");
    assert.equal(await notCovered("--max-chars", "900"), "not covered: texts cut to 250 characters; 1 rejected and 0 fixed entries dropped for size");
    assert.equal(
      await notCovered("--max-chars", "5"),
      "not covered: texts cut to 250 characters; 1 rejected and 1 fixed entries dropped for size; over budget with open entries alone",
    );
    assert.equal(await notCovered("--since", "2026-12-03"), "not covered: 1 entries before 2026-12-03");
  });

  test("1,000 issues or merged PRs are reported as a truncated history, 999 are not", async () => {
    const many = (n, make) => Array.from({ length: n }, (_, i) => make(i + 1));
    const notCovered = async (gh) => lineOf(await setup({ gh }).run(), "not covered");
    assert.equal(await notCovered({ issue: many(1000, (n) => issue(n)) }), "not covered: issues older than the newest 1000");
    assert.equal(await notCovered({ pr: many(1000, (n) => pr(n)) }), "not covered: merged PRs older than the newest 1000");
    assert.equal(await notCovered({ issue: many(999, (n) => issue(n)), pr: many(999, (n) => pr(n)) }), "not covered: nothing");
  });

  test("a list longer than a page is read page by page, each call after the first from the cursor before it", async () => {
    const issues = (n) => Array.from({ length: n }, (_, i) => issue(i + 1));
    const two = setup({ gh: { issue: issues(101) } });
    assert.equal(lineOf(await two.run(), "entries"), "entries: 101");
    assert.deepEqual(two.calls("issue").map((call) => call.fields.after), [undefined, "cursor:100"]);
    assert.match(fs.readFileSync(two.out, "utf8"), /^#101 open /m);

    const one = setup({ gh: { issue: issues(100) } });
    assert.equal(lineOf(await one.run(), "entries"), "entries: 100");
    assert.equal(one.calls("issue").length, 1);
  });

  test("a list with more than 1,000 items stops after ten calls and is reported as truncated", async () => {
    const s = setup({ gh: { issue: Array.from({ length: 1001 }, (_, i) => issue(i + 1)) } });
    const r = await s.run();
    assert.equal(lineOf(r, "entries"), "entries: 1000");
    assert.equal(lineOf(r, "not covered"), "not covered: issues older than the newest 1000");
    assert.equal(s.calls("issue").length, 10);
  });

  test("a failure on a later page is exit 2 and leaves no digest", async () => {
    const items = Array.from({ length: 101 }, (_, i) => pr(i + 1));
    const s = setup({ gh: { pr: { items, onCall: 2, exit: 1, stderr: "gh: Something went wrong\n" } } });
    await refuses(s, undefined, /^history: gh api graphql \(merged PRs\) failed: gh: Something went wrong$/m);
    assert.equal(s.calls("pr").length, 2);
  });

  test("a repo with no issues and no PRs is a valid, empty digest", async () => {
    const s = setup();
    const r = await s.run();
    assert.equal(r.status, 0);
    assert.equal(lineOf(r, "entries"), "entries: 0");
    assert.equal(lineOf(r, "range"), "range: none");
    assert.equal(fs.readFileSync(s.out, "utf8"), "chores\n  test-gap (0)\n  docs-drift (0)\n");
  });

  test("filing is github only when backlog/source.json names this repo; a files store is not covered", async () => {
    const marker = (kind, repo) => ({ "backlog/source.json": JSON.stringify({ kind, repo }) });
    const store = "item files in backlog/";
    for (const [name, files, filing, notCovered] of [
      ["same repo in another case", marker("github", "Me/THING"), "github", "nothing"],
      ["another repo", marker("github", "me/other"), "print only", "nothing"],
      ["no backlog/", {}, "print only", "nothing"],
      ["no marker", { "backlog/bugs/1.md": "x" }, "print only", store],
      ["an unreadable marker", { "backlog/source.json": "{" }, "print only", store],
      ["a marker that is null", { "backlog/source.json": "null" }, "print only", store],
      ["another kind", marker("files", "me/thing"), "print only", store],
    ]) {
      const r = await setup({ files }).run();
      assert.equal(r.status, 0, name);
      assert.equal(lineOf(r, "filing"), `filing: ${filing}`, name);
      assert.equal(lineOf(r, "not covered"), `not covered: ${notCovered}`, name);
    }
  });

  test("a gh that is missing, signed out or answers with no list is exit 2 with one line", async () => {
    await refuses(setup({ gh: null }), undefined, /gh .*not (found|installed)/);
    await refuses(setup({ gh: { pr: { exit: 4, stderr: "To get started, run: gh auth login\nmore\n" } } }), undefined, /To get started, run: gh auth login$/m);
    await refuses(setup({ gh: { issue: { exit: 1, stderr: "" } } }), undefined, /^history: gh api graphql \(issues\) failed: exit 1$/m);
    const noList = (list) => new RegExp(`^history: gh api graphql \\(${list}\\) did not answer with a list$`, "m");
    await refuses(setup({ gh: { issue: "[{" } }), undefined, noList("issues"));
    await refuses(setup({ gh: { pr: "{}" } }), undefined, noList("merged PRs"));
    await refuses(setup({ gh: { pr: '{"data":{"repository":{"pullRequests":{"nodes":null}}}}' } }), undefined, noList("merged PRs"));
    await refuses(setup({ gh: { issue: '{"data":{"repository":null}}' } }), undefined, noList("issues"));
  });

  test("a checkout with no GitHub origin is exit 2", async () => {
    await refuses(setup({ remote: "https://gitlab.com/me/thing.git" }), undefined, /GitHub/);
    await refuses(setup({ remote: null }), undefined, /GitHub/);
    const s = setup();
    await refuses(s, ["--repo", path.join(s.dir, "absent"), "--out", s.out], /GitHub/);
  });

  test("bad flags are exit 2", async () => {
    const s = setup();
    const base = ["--repo", s.repo, "--out", s.out];
    await refuses(s, [...base, "--nope"], /usage/);
    await refuses(s, [...base, "stray"], /usage/);
    await refuses(s, ["--repo", s.repo], /usage/);
    await refuses(s, ["--out", s.out], /usage/);
    await refuses(s, [...base, "--since", "2026-13-40"], /--since/);
    await refuses(s, [...base, "--since", "2026-02-30"], /--since/);
    await refuses(s, [...base, "--max-chars", "0"], /--max-chars/);
    await refuses(s, [...base, "--max-chars", "abc"], /--max-chars/);
  });

  test("an --out that cannot be written is exit 2", async () => {
    const s = setup();
    await refuses(s, ["--repo", s.repo, "--out", path.join(s.dir, "no", "such", "x.txt")], /cannot write/);
    await refuses(s, ["--repo", s.repo, "--out", s.dir], /cannot write/);
  });

  test("an --out inside the reviewed repo is refused, also from a subfolder, through a link and before anything is fetched", async () => {
    const s = setup({ files: { "sub/x.txt": "x" } });
    fs.symlinkSync(s.repo, path.join(s.dir, "link"));
    fs.symlinkSync(path.join(s.repo, "sub", "x.txt"), path.join(s.dir, "file-link"));
    fs.symlinkSync(path.join(s.repo, "new.txt"), path.join(s.dir, "dangling"));
    for (const [repo, out] of [
      [s.repo, path.join(s.repo, "x.txt")],
      [path.join(s.repo, "sub"), path.join(s.repo, "x.txt")],
      [s.repo, path.join(s.dir, "link", "x.txt")],
      [s.repo, path.join(s.dir, "file-link")],
      [s.repo, path.join(s.dir, "dangling")],
      [s.repo, path.join(s.repo, "no", "such", "x.txt")],
    ]) {
      await refuses(s, ["--repo", repo, "--out", out], /inside the reviewed repo|cannot write/);
    }
    assert.equal(fs.readFileSync(path.join(s.repo, "sub", "x.txt"), "utf8"), "x");
    assert.ok(!fs.existsSync(path.join(s.repo, "new.txt")));
    assert.ok(!fs.existsSync(path.join(s.dir, "call-issue.json")));
  });
});

// --- every gh call under skills/ ---

/** The `--json` fields gh added after 2.46.0, which Ubuntu packages. That gh refuses the whole call when a list names one of them. */
const FIELDS_AFTER_2_46 = [
  ...["stateReason", "closingIssuesReferences", "baseRefOid", "isPinned", "closedByPullRequestsReferences", "issueType"],
  ...["subIssues", "subIssuesSummary", "blockedBy", "blocking", "fullDatabaseId"],
].join("|");
/** A name is in a field list when a comma with no space joins it to another name, or when it is the value right after `--json`. */
const NEW_FIELD = new RegExp(`\\w,(${FIELDS_AFTER_2_46})\\b|\\b(${FIELDS_AFTER_2_46}),\\w|--json["'\`]?[\\s,=]+["'\`]?(${FIELDS_AFTER_2_46})\\b`);
/** `file:line` of each line of `text` whose gh field list names a field gh 2.46.0 does not know. */
const newFieldLines = (file, text) => text.split("\n").flatMap((line, i) => (NEW_FIELD.test(line) ? [`${file}:${i + 1}`] : []));

test("the guard's matcher reports a gh field list and passes GraphQL text and property reads", () => {
  for (const line of [
    'const ISSUE_FIELDS = "number,title,body,state,stateReason,createdAt,closedAt";',
    'const PR_FIELDS = "number,title,body,createdAt,mergedAt,closingIssuesReferences";',
    'gh(wt, "pr", "view", "--json", "baseRefOid")',
    "gh issue view 1 --json stateReason --jq .stateReason",
    "gh issue view 1 --json=stateReason,title",
  ]) {
    assert.deepEqual(newFieldLines("x.mjs", `first\n${line}`), ["x.mjs:2"], line);
  }
  for (const line of [
    "nodes { number title body state stateReason createdAt closedAt }",
    'return issue.stateReason === "NOT_PLANNED";',
    "{ ...pr, closingIssuesReferences: refs }",
    'gh pr view 1 --json title,body',
  ]) {
    assert.deepEqual(newFieldLines("x.mjs", line), [], line);
  }
});

test("no gh call under skills/ asks --json for a field gh 2.46.0 does not know", () => {
  const skills = new URL("../../", import.meta.url).pathname;
  const files = fs.readdirSync(skills, { recursive: true }).filter((file) => /\.(mjs|md)$/.test(file) && !file.split(path.sep).includes("test"));
  assert.ok(files.includes(path.join("recurring", "tools", "history.mjs")), "the scan reaches the tools");
  assert.deepEqual(files.flatMap((file) => newFieldLines(`skills/${file}`, fs.readFileSync(path.join(skills, file), "utf8"))), []);
});
