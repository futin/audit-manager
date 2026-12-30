import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { coveredFraction, readSpans, READ_THRESHOLD, transcriptUsage, WHOLE_READ_CAP } from "../reads.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECKPOINT_PATH = path.join(__dirname, "..", "checkpoint.mjs");

const ROOT = "/abs/repo";
let nextId = 0;

/** Two JSONL records: the assistant tool_use and the user tool_result answering it. */
function call(name, input, { isError = false, result = "ok", cwd } = {}) {
  const id = `toolu_${++nextId}`;
  const a = { type: "assistant", message: { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] } };
  const u = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: result }] } };
  if (cwd) { a.cwd = cwd; u.cwd = cwd; }
  return [JSON.stringify(a), JSON.stringify(u)];
}
const jsonl = (...calls) => calls.flat().join("\n") + "\n";
/** `N\tline` result text for lines first..last, the way Read prints it. */
const numbered = (first, last) => Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => `${String(first + i).padStart(6)}\ttext`).join("\n");
/** A Read call. `opts.shows` = [first, last] says which lines the result shows; the default is the requested range (limit 2,000 when none is given). */
const read = (file_path, extra = {}, opts = {}) => {
  const { shows, ...callOpts } = opts;
  const offset = Number(extra.offset) || 1;
  const limit = Number(extra.limit) > 0 ? Number(extra.limit) : 2000;
  const [first, last] = shows ?? [offset, offset + limit - 1];
  return call("Read", { file_path, ...extra }, { result: numbered(first, last), ...callOpts });
};
/** `n` lines of shell output. */
const printed = (n) => Array.from({ length: n }, () => "text").join("\n");
/** A Bash call. The default result is longer than anything a test here prints, so only a test of the output itself has to say what it was. */
const bash = (command, opts) => call("Bash", { command }, { result: printed(5000), ...opts });
const lines = (map) => (rel) => map[rel] ?? 100;
const spansOf = (j, lineMap = {}, opts = {}) => readSpans(j, { repoRoot: ROOT, aliases: [], lineCount: lines(lineMap), ...opts });

test("constants", () => {
  assert.equal(READ_THRESHOLD, 0.5);
  assert.equal(WHOLE_READ_CAP, 2000);
});

const BIG = `${ROOT}/src/big.ts`;
const only = (j, rel, n) => spansOf(j, { [rel]: n }).get(rel);

test("Read with no offset/limit of a 5000-line file credits the lines its result shows", () => {
  const e = only(jsonl(read(BIG, {}, { shows: [1, 1400] })), "src/big.ts", 5000);
  assert.deepEqual(e.spans, [[1, 1400]]);
  assert.equal(coveredFraction(e, 5000), 0.28);
});

test("Read with no limit whose result stops at line 800 of 1,500 credits [1,800]", () => {
  assert.deepEqual(only(jsonl(read(BIG, {}, { shows: [1, 800] })), "src/big.ts", 1500).spans, [[1, 800]]);
});

test("a carriage return or U+2028 inside a line's content does not forge a line number", () => {
  for (const sep of ["\r", "\u2028", "\u2029"]) {
    const text = numbered(1, 800).replace("5\ttext", `5\tfoo${sep}1500\tbar`);
    assert.ok(text.includes(`${sep}1500\t`));
    const e = only(jsonl(call("Read", { file_path: BIG }, { result: text })), "src/big.ts", 1500);
    assert.deepEqual(e.spans, [[1, 800]]);
  }
});

test("Read window to the end of the file credits [801,1500]", () => {
  assert.deepEqual(only(jsonl(read(BIG, { offset: 801, limit: 1000 }, { shows: [801, 1500] })), "src/big.ts", 1500).spans, [[801, 1500]]);
});

test("Read window cut short by the result credits only what it shows", () => {
  assert.deepEqual(only(jsonl(read(BIG, { offset: 1, limit: 1000 }, { shows: [1, 600] })), "src/big.ts", 1500).spans, [[1, 600]]);
});

test("Read of a 2,549-line file past the old 2,000 cap credits all of it", () => {
  const e = only(jsonl(read(BIG, {}, { shows: [1, 2549] })), "src/big.ts", 2549);
  assert.deepEqual(e.spans, [[1, 2549]]);
  assert.equal(coveredFraction(e, 2549), 1);
});

test("size refusal returned as an error credits nothing", () => {
  const refusal = "File content (27710 tokens) exceeds maximum allowed tokens (25000).";
  const e = only(jsonl(call("Read", { file_path: BIG }, { isError: true, result: refusal })), "src/big.ts", 1500);
  assert.deepEqual(e, { spans: [], okReads: 0, errored: true });
});

test("size refusal returned as plain text credits nothing but counts as a successful read", () => {
  const refusal = "File content (27710 tokens) exceeds maximum allowed tokens (25000).";
  const e = only(jsonl(call("Read", { file_path: BIG }, { result: refusal })), "src/big.ts", 1500);
  assert.deepEqual(e, { spans: [], okReads: 1, errored: false });
});

test("Read result with no numbered line credits nothing", () => {
  const e = only(jsonl(call("Read", { file_path: BIG }, { result: "ok" })), "src/big.ts", 1500);
  assert.deepEqual(e.spans, []);
  assert.equal(e.okReads, 1);
});

test("Read result showing a trailing empty line past the file end is clamped to the line count", () => {
  assert.deepEqual(only(jsonl(read(BIG, { offset: 330, limit: 140 }, { shows: [330, 449] })), "src/big.ts", 448).spans, [[330, 448]]);
});

test("Read result beyond the request is clamped to the request", () => {
  assert.deepEqual(only(jsonl(read(BIG, { offset: 101, limit: 100 }, { shows: [90, 250] })), "src/big.ts", 500).spans, [[101, 200]]);
});

test("Read result as an array of text blocks is read like a string", () => {
  const j = jsonl(call("Read", { file_path: BIG, offset: 101, limit: 100 }, { result: [{ type: "text", text: numbered(101, 150) }] }));
  assert.deepEqual(only(j, "src/big.ts", 500).spans, [[101, 150]]);
});

test("a partial Read then a window over the rest union to the whole file", () => {
  const e = only(jsonl(read(BIG, {}, { shows: [1, 800] }), read(BIG, { offset: 801, limit: 700 }, { shows: [801, 1500] })), "src/big.ts", 1500);
  assert.deepEqual(e.spans, [[1, 1500]]);
  assert.equal(e.okReads, 2);
});

test("Read offset 101 limit 100 covers [101,200]", () => {
  const m = spansOf(jsonl(read(`${ROOT}/src/a.ts`, { offset: 101, limit: 100 })), { "src/a.ts": 500 });
  assert.deepEqual(m.get("src/a.ts").spans, [[101, 200]]);
});

test("overlapping reads are unioned, not summed", () => {
  const m = spansOf(jsonl(read(`${ROOT}/src/a.ts`, { offset: 1, limit: 100 }), read(`${ROOT}/src/a.ts`, { offset: 50, limit: 101 })), { "src/a.ts": 500 });
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 150]]);
  assert.equal(m.get("src/a.ts").okReads, 2);
});

test("an errored Read covers nothing and flags errored", () => {
  const m = spansOf(jsonl(call("Read", { file_path: `${ROOT}/src/a.ts` }, { isError: true })));
  assert.deepEqual(m.get("src/a.ts"), { spans: [], okReads: 0, errored: true });
});

test("empty file: a successful read covers it fully; an errored-only read covers nothing", () => {
  const ok = spansOf(jsonl(read(`${ROOT}/empty.ts`)), { "empty.ts": 0 }).get("empty.ts");
  assert.equal(coveredFraction(ok, 0), 1);
  const bad = spansOf(jsonl(call("Read", { file_path: `${ROOT}/empty.ts` }, { isError: true })), { "empty.ts": 0 }).get("empty.ts");
  assert.equal(coveredFraction(bad, 0), 0);
});

test("coveredFraction clamps both ends of a span: one past the end of the file covers nothing and never cancels real coverage", () => {
  assert.equal(coveredFraction({ spans: [[1, 100], [150, 200]], okReads: 1 }, 100), 1);
  assert.equal(coveredFraction({ spans: [[150, 200]], okReads: 1 }, 100), 0);
  assert.equal(coveredFraction({ spans: [[90, 120]], okReads: 1 }, 100), 0.11);
  assert.equal(coveredFraction({ spans: [[0, 10]], okReads: 1 }, 100), 0.1);
});

test("Bash read commands", () => {
  const cases = [
    ["sed -n '10,20p' src/a.ts", [[10, 20]]],
    ["sed -n '5p' src/a.ts", [[5, 5]]],
    ["sed -n 1,80p src/a.ts", [[1, 80]]],
    ["head -n 30 src/a.ts", [[1, 30]]],
    ["head -30 src/a.ts", [[1, 30]]],
    ["head src/a.ts", [[1, 10]]],
    ["tail -n 5 src/a.ts", [[96, 100]]],
    ["cat src/a.ts", [[1, 100]]],
    ["nl src/a.ts", [[1, 100]]],
    ["tail -n +90 src/a.ts", [[90, 100]]],
    ["tail -n +150 src/a.ts", []],
    ["sed -n '95,$p' src/a.ts", [[95, 100]]],
    ["sed -n '1,5p;20,30p' src/a.ts", [[1, 5], [20, 30]]],
    ["sed -n -e '40,50p' src/a.ts", [[40, 50]]],
    ["sed -ne '7p' src/a.ts", [[7, 7]]],
    ["cat src/a.ts 2>/dev/null", [[1, 100]]],
    ["head -n 20 src/a.ts 2> /dev/null", [[1, 20]]],
  ];
  for (const [command, spans] of cases) {
    const m = spansOf(jsonl(bash(command, { cwd: ROOT })), { "src/a.ts": 100 });
    assert.deepEqual(m.get("src/a.ts")?.spans, spans, command);
  }
});

test("Bash: sed without -n, or with a script other than line ranges, covers nothing", () => {
  for (const command of ["sed '10,20p' src/a.ts", "sed -n '/foo/p' src/a.ts", "sed -n '1,5p;/x/p' src/a.ts", "sed -n"]) {
    const m = spansOf(jsonl(bash(command, { cwd: ROOT })), { "src/a.ts": 100 });
    assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0, command);
  }
});

test("Bash: head and tail byte reads (-c, --bytes) cover nothing, and the byte count is never taken for a file", () => {
  for (const command of [
    "head -c 200 src/a.ts",
    "tail -c 50 src/a.ts",
    "head -c200 src/a.ts",
    "head --bytes=200 src/a.ts",
    "head --bytes 200 src/a.ts",
    "tail -qc 200 src/a.ts",
    "head -vc200 src/a.ts",
  ]) {
    const m = spansOf(jsonl(bash(command, { cwd: ROOT })), { "src/a.ts": 100, "200": 100, "50": 100 });
    assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0, command);
    assert.equal(m.has("200"), false, command);
    assert.equal(m.has("50"), false, command);
  }
});

/** `[rel, spans]` of every file `command` credits lines in, over `lineMap`, run at the repo root. */
const credits = (command, lineMap, opts = {}) =>
  Object.fromEntries([...spansOf(jsonl(bash(command, { cwd: ROOT })), lineMap, opts)].filter(([, e]) => e.spans.length).map(([rel, e]) => [rel, e.spans]));

test("Bash: a multi-file sed -n numbers lines across its files, so each file is credited only its own part of the stream", () => {
  const cases = [
    ["sed -n '1,200p' src/a.ts src/b.ts", { "src/a.ts": 300, "src/b.ts": 100 }, { "src/a.ts": [[1, 200]] }],
    ["sed -n '250,350p' src/a.ts src/b.ts", { "src/a.ts": 300, "src/b.ts": 100 }, { "src/a.ts": [[250, 300]], "src/b.ts": [[1, 50]] }],
    ["sed -n '95,$p' src/a.ts src/b.ts", { "src/a.ts": 100, "src/b.ts": 20 }, { "src/a.ts": [[95, 100]], "src/b.ts": [[1, 20]] }],
    ["sed -n '125p' src/a.ts src/b.ts src/c.ts", { "src/a.ts": 100, "src/b.ts": 20, "src/c.ts": 10 }, { "src/c.ts": [[5, 5]] }],
  ];
  for (const [command, lineMap, expected] of cases) assert.deepEqual(credits(command, lineMap), expected, command);
});

test("Bash: sed -s numbers each file on its own", () => {
  const both = { "src/a.ts": [[1, 10]], "src/b.ts": [[1, 10]] };
  for (const flags of ["-s -n", "-ns", "-sn", "--separate -n"]) {
    assert.deepEqual(credits(`sed ${flags} '1,10p' src/a.ts src/b.ts`, { "src/a.ts": 100, "src/b.ts": 20 }), both, flags);
  }
});

test("Bash: a sed over a glob numbers lines across the matches", () => {
  const files = ["src/a.ts", "src/b.ts", "src/c.js", "src/sub/d.ts"];
  const lineMap = { "src/a.ts": 100, "src/b.ts": 20 };
  assert.deepEqual(credits("sed -n '1,120p' src/*.ts", lineMap, { files }), { "src/a.ts": [[1, 100]], "src/b.ts": [[1, 20]] });
  assert.deepEqual(credits("sed -n '1,50p' src/*.ts", lineMap, { files }), { "src/a.ts": [[1, 50]] });
});

/** A git repo of `{ rel: line count }` files plus `ignored` ones, and what a command run at its root credits, through git's own file list. */
function globRepo(tracked, ignored = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-reads-glob-")));
  const all = { ...tracked, ...ignored };
  for (const [rel, n] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), "x\n".repeat(n));
  }
  fs.writeFileSync(path.join(repo, ".gitignore"), Object.keys(ignored).join("\n"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: repo });
  const creditsIn = (...calls) => {
    const m = readSpans(jsonl(...calls), { repoRoot: repo, aliases: [], lineCount: (rel) => all[rel] ?? 0 });
    return Object.fromEntries([...m].filter(([, e]) => e.spans.length).map(([rel, e]) => [rel, e.spans]));
  };
  return { repo, creditsIn, run: (command) => creditsIn(bash(command, { cwd: repo })) };
}

test("Bash: a sed over a glob that also matches an ignored file credits nothing from the glob on", () => {
  const { run } = globRepo({ "src/a.ts": 30, "src/b.ts": 20, "src/c.js": 10, "lib/c.ts": 10 }, { "src/aa.local.ts": 40 });
  // Prints a.ts 1–30 and aa.local.ts 1–15, nothing of b.ts.
  assert.deepEqual(run("sed -n '1,45p' src/*.ts"), {});
  assert.deepEqual(run("sed -n '1,45p' s*/*.ts"), {});
  assert.deepEqual(run("sed -n '1,45p' lib/c.ts src/*.ts src/c.js"), { "lib/c.ts": [[1, 10]] });
  // Files numbered on their own, or a glob the ignored file is not in, are not in doubt.
  assert.deepEqual(run("sed -ns '1,45p' src/*.ts"), { "src/a.ts": [[1, 30]], "src/b.ts": [[1, 20]] });
  assert.deepEqual(run("sed -n '1,45p' src/?.ts"), { "src/a.ts": [[1, 30]], "src/b.ts": [[1, 15]] });
  assert.deepEqual(run("for f in src/*.ts; do sed -n '1,5p' $f; done"), { "src/a.ts": [[1, 5]], "src/b.ts": [[1, 5]] });
});

test("Bash: a sed over a glob credits its files when the matches on disk are git's, directories aside", () => {
  const { repo, run } = globRepo({ "src/a.ts": 30, "src/b.ts": 20, "src/dir.ts/x.js": 5 });
  assert.deepEqual(run("sed -n '1,45p' src/*.ts"), { "src/a.ts": [[1, 30]], "src/b.ts": [[1, 15]] });
  fs.rmSync(path.join(repo, "src/a.ts")); // still in git's index, no longer matched by bash
  assert.deepEqual(run("sed -n '1,45p' src/*.ts"), {});
});

test("Bash: a sed over a glob whose order depends on the shell's locale credits nothing from the glob on", () => {
  const cases = [
    [["src/audit.md", "src/CHANGELOG.md"], false],
    [["src/a.md", "src/A.md"], false],
    [["src/a.md", "src/ab.md"], false], // en_US.UTF-8 puts ab.md first
    [["src/a-b.md", "src/a.md"], false],
    [["src/a.md", "src/\u00e9.md"], false],
    [["src/App.md", "src/bar.md"], true],
    [["src/a1.md", "src/ab.md"], true],
    [["src/x.md", "src/x.mdx"], true],
  ];
  for (const [files, certain] of cases) {
    const got = credits("sed -n '1,15p' src/*.m* z.ts", { [files[0]]: 10, [files[1]]: 10, "z.ts": 10 }, { files });
    assert.deepEqual(got, certain ? { [files[0]]: [[1, 10]], [files[1]]: [[1, 5]] } : {}, files.join(" "));
  }
});

test("a persisted sed whose printed lines are in doubt ends the layout: nothing after it is credited", () => {
  const { creditsIn, repo } = globRepo({ "src/a.ts": 30, "src/b.ts": 20, "lib/c.ts": 10 }, { "src/aa.local.ts": 40 });
  const persisted = bash("cat lib/c.ts; sed -n '1,45p' src/*.ts; cat src/b.ts", { cwd: repo, result: persistedTo(SAVED) });
  assert.deepEqual(creditsIn(persisted, read(SAVED, { offset: 1, limit: 40 })), { "lib/c.ts": [[1, 10]] });
});

/** What a Read of output lines `[1, limit]` credits after `command`'s output was persisted. */
const creditsSaved = ({ repo, creditsIn }, command, limit) =>
  creditsIn(bash(command, { cwd: repo, result: persistedTo(SAVED) }), read(SAVED, { offset: 1, limit }));

test("a persisted read over a glob git's list has no match for ends the layout: nothing after it is credited", () => {
  const r = globRepo({ "b.ts": 100, "lib/c.ts": 10 }, { "gen/x.ts": 500 });
  const glob = "gen/*.ts";
  for (const reader of ["sed -n 1,500p", "sed -ns 1,500p", "cat", "nl", "head -n 500", "tail -n 500"]) {
    assert.deepEqual(creditsSaved(r, `cat lib/c.ts; ${reader} ${glob}; cat b.ts`, 100), { "lib/c.ts": [[1, 10]] }, reader);
    assert.deepEqual(creditsSaved(r, `${reader} ${glob} b.ts`, 100), {}, `${reader}, same command`);
  }
  for (const loop of ["cat $f", "sed -n 1,500p $f", "echo $f", "cat $f | head -n 500"]) {
    assert.deepEqual(creditsSaved(r, `for f in ${glob}; do ${loop}; done; cat b.ts`, 100), {}, loop);
  }
  assert.deepEqual(creditsSaved(r, `for d in gen; do for f in $d/*.ts; do cat $f; done; done; cat b.ts`, 100), {});
  // Output nobody sees takes no lines, whatever the glob matches.
  assert.deepEqual(creditsSaved(r, `cat ${glob} > /dev/null; cat b.ts`, 100), { "b.ts": [[1, 100]] });
  assert.deepEqual(creditsSaved(r, `for f in ${glob}; do cat $f; done > /dev/null; cat b.ts`, 100), { "b.ts": [[1, 100]] });
});

test("a persisted read over a glob whose matches or order are in doubt ends the layout", () => {
  const ignored = globRepo({ "src/a.ts": 30, "src/b.ts": 20, "lib/c.ts": 10 }, { "src/aa.local.ts": 40 });
  for (const command of ["cat src/*.ts", "sed -ns '1,45p' src/*.ts", "head -n 50 src/*.ts", "for f in src/*.ts; do cat $f; done", "for f in src/*.ts; do echo; done; cat src/b.ts"]) {
    assert.deepEqual(creditsSaved(ignored, `cat lib/c.ts; ${command}`, 60), { "lib/c.ts": [[1, 10]] }, command);
  }
  // The files themselves were printed, so a direct read still credits them.
  assert.deepEqual(ignored.run("cat src/*.ts"), { "src/a.ts": [[1, 30]], "src/b.ts": [[1, 20]] });
  const order = globRepo({ "src/audit.md": 30, "src/CHANGELOG.md": 20 });
  assert.deepEqual(creditsSaved(order, "cat src/*.md", 20), {});
  const sure = globRepo({ "src/a.ts": 30, "src/b.ts": 20 });
  assert.deepEqual(creditsSaved(sure, "cat src/*.ts", 40), { "src/a.ts": [[1, 30]], "src/b.ts": [[1, 10]] });
});

test("a persisted read of a file whose length is unknown (outside the repo, no lines counted) ends the layout", () => {
  const r = globRepo({ "b.ts": 100 }, { "gen/x.ts": 500 });
  fs.rmSync(path.join(r.repo, "gen"), { recursive: true });
  for (const file of ["/etc/hosts", "/etc/[gh]osts", "gen/x-none.ts", "$f"]) assert.deepEqual(creditsSaved(r, `cat ${file}; cat b.ts`, 100), {}, file);
});

test("a later read of a persisted output whose layout ends in doubt trusts no position counted from its end", () => {
  const { repo, creditsIn } = globRepo({ "b.ts": 100, "lib/c.ts": 10 }, { "gen/x.ts": 500 });
  const persisted = bash("cat lib/c.ts gen/*.ts", { cwd: repo, result: persistedTo(SAVED) });
  const then = (command) => creditsIn(persisted, bash(command, { cwd: repo }));
  assert.deepEqual(then(`sed -n '11,60p' ${SAVED} b.ts`), {});
  assert.deepEqual(then(`tail -n 5 ${SAVED}`), {});
  for (const whole of [`cat ${SAVED}`, `head -n 50 ${SAVED}`, `tail -n +1 ${SAVED}`, `sed -n '1,$p' ${SAVED}`]) assert.deepEqual(then(whole), { "lib/c.ts": [[1, 10]] }, whole);
});

test("Bash: a [..] word is its literal file only when nothing on disk matches it as a class", () => {
  const literal = { "src/[id].ts": 100, "b.ts": 100 };
  const plain = globRepo(literal);
  assert.deepEqual(plain.run("sed -n 101,150p src/[id].ts b.ts"), { "b.ts": [[1, 50]] });
  assert.deepEqual(plain.run("cat src/[id].ts"), { "src/[id].ts": [[1, 100]] });
  assert.deepEqual(creditsSaved(plain, "cat src/[id].ts b.ts", 150), { "src/[id].ts": [[1, 100]], "b.ts": [[1, 50]] });
  // Bash expands it to d.ts, or keeps the literal when zsh meets it as the value of an unquoted `$f`: no position after it is trusted.
  const ignored = globRepo(literal, { "src/d.ts": 500 });
  assert.deepEqual(ignored.run("cat src/[id].ts"), {});
  for (const r of [ignored, globRepo({ ...literal, "src/d.ts": 500 })]) {
    assert.deepEqual(r.run("sed -n 101,150p src/[id].ts b.ts"), {});
    assert.deepEqual(creditsSaved(r, "cat src/[id].ts; cat b.ts", 150), {});
    assert.deepEqual(creditsSaved(r, "for f in src/[id].ts; do cat $f; done; cat b.ts", 150), {});
  }
});

test("Bash: a [..] directory is entered literally only when nothing on disk matches it as a class, and is no glob for the words after the cd", () => {
  const tracked = { "app/[id]/a.ts": 100, "app/[id]/c.ts": 10, "b.ts": 100 };
  const plain = globRepo(tracked);
  assert.deepEqual(plain.run("cd app/[id]; sed -n 101,150p a.ts ../../b.ts"), { "b.ts": [[1, 50]] });
  assert.deepEqual(plain.run("cd app/[id] && cat *.ts"), { "app/[id]/a.ts": [[1, 100]], "app/[id]/c.ts": [[1, 10]] });
  const both = globRepo(tracked, { "app/d/a.ts": 500 });
  assert.deepEqual(both.run("cd app/[id]; sed -n 101,150p a.ts ../../b.ts"), {});
  assert.deepEqual(both.run("cd app/[id]; cat a.ts"), {});
  // The session already stands in the literal directory: its name is no pattern.
  const inside = globRepo({ ...tracked, "app/d/a.ts": 5 });
  const m = inside.creditsIn(bash("cat *.ts", { cwd: `${inside.repo}/app/[id]` }));
  assert.deepEqual(m, { "app/[id]/a.ts": [[1, 100]], "app/[id]/c.ts": [[1, 10]] });
});

test("Bash: a sed over a glob shells expand differently (** and letter ranges) credits nothing from the glob on", () => {
  const { run } = globRepo({ "src/x/a.ts": 10, "src/x/y/b.ts": 10, "src/x/C.ts": 10, "z.ts": 50 });
  assert.deepEqual(run("sed -n '1,40p' src/**/*.ts z.ts"), {}); // bash with globstar, and zsh, go deeper
  assert.deepEqual(run("sed -n '1,40p' src/x/[a-d].ts z.ts"), {}); // some locales' a-d holds C
  assert.deepEqual(run("sed -n '1,40p' src/x/[a].ts z.ts"), { "src/x/a.ts": [[1, 10]], "z.ts": [[1, 30]] });
});

test("onEvent: a piped read over a glob in doubt names its matches and nothing else", () => {
  const { repo } = globRepo({ "src/a.ts": 30, "src/b.ts": 20 }, { "src/aa.local.ts": 40 });
  const events = [];
  readSpans(jsonl(bash("cat src/*.ts | grep x", { cwd: repo })), { repoRoot: repo, aliases: [], lineCount: () => 1, onEvent: (e) => events.push(e) });
  assert.deepEqual(events[0].files, [{ rel: "src/a.ts", kind: "filtered" }, { rel: "src/b.ts", kind: "filtered" }]);
});

test("Bash: a sed operand of unknown length (outside the repo, an unmatched glob, no lines counted) leaves the files after it uncredited", () => {
  const lineMap = { "src/a.ts": 100, "src/b.ts": 20, "src/gone.ts": 0 };
  for (const unknown of ["/etc/hosts", "dist/*.js", "src/gone.ts", "<(echo hi)"]) {
    assert.deepEqual(credits(`sed -n '1,110p' src/a.ts ${unknown} src/b.ts`, lineMap, { files: [] }), { "src/a.ts": [[1, 100]] }, unknown);
  }
});

test("Bash: a sed that starts with stdin or a process substitution leaves the files after it uncredited", () => {
  for (const command of ["sed -n '4,5p' - src/b.ts < src/a.ts", "sed -n '4,5p' <(echo hi) src/b.ts", "echo x; sed -n -e 4p - src/b.ts <<< hi"]) {
    assert.deepEqual(credits(command, { "src/a.ts": 100, "src/b.ts": 20 }), {}, command);
  }
  assert.deepEqual(credits("sed -ns '4,5p' - src/b.ts < src/a.ts", { "src/b.ts": 20 }), { "src/b.ts": [[4, 5]] });
});

test("Bash: sed credits every -e script, in any spelling, and takes every other word for a file", () => {
  const cases = [
    ["sed -n -e '1,300p' -e '400,450p' src/a.ts", [[1, 300], [400, 450]]],
    ["sed -n --expression=5p -e7p src/a.ts", [[5, 5], [7, 7]]],
    ["sed -n --expression 5p src/a.ts", [[5, 5]]],
    ["sed -ne 5p -e 7p src/a.ts", [[5, 5], [7, 7]]],
    ["sed -n src/a.ts -e 5p", [[5, 5]]],
    ["sed -n '5p\n7p' src/a.ts", [[5, 5], [7, 7]]],
  ];
  for (const [command, spans] of cases) assert.deepEqual(credits(command, { "src/a.ts": 450 }), { "src/a.ts": spans }, command);
});

test("Bash: a sed with one script that is no line range, a script file or an in-place edit covers nothing", () => {
  for (const command of ["sed -n -e 5p -e '/x/p' src/a.ts", "sed -n -f s.sed -e 5p src/a.ts", "sed -n -i 5p src/a.ts", "sed -n --in-place=.bak 5p src/a.ts", "sed -n -e"]) {
    assert.deepEqual(credits(command, { "src/a.ts": 100 }), {}, command);
  }
});

test("Bash: a read whose stdout is redirected away covers nothing, and the target is never taken for a file", () => {
  for (const command of [
    "cat src/a.ts > /tmp/x",
    "cat src/a.ts >/tmp/x",
    "cat src/a.ts>/tmp/x",
    "cat src/a.ts >> out",
    "cat src/a.ts 1> out",
    "cat src/a.ts 1>>out",
    "cat src/a.ts >| out",
    "cat src/a.ts >& out",
    "> out cat src/a.ts",
    "sed -n '1,400p' src/a.ts >/dev/null",
    "head -n 20 src/a.ts &> out",
    "cat src/a.ts &>/dev/null",
    "cat src/a.ts &>> out",
    "cat src/a.ts > out 2>&1",
    "cat src/a.ts 2>/dev/null >&2",
    "cat src/a.ts 1<>out",
    "cat src/a.ts 1<> out",
    "cat src/a.ts 1<&-",
    "cat src/a.ts 2<>out 1<&2",
    "{ echo x; cat src/a.ts; } 1<>out",
    "for f in src/a.ts; do cat $f; done > out",
    "{ echo x; cat src/a.ts; } > out",
    "while true; do\n cat src/a.ts\ndone > out",
    "(echo hi; cat src/a.ts; echo bye) > /tmp/x",
    "(\ncat src/a.ts\n) > /tmp/x",
    "(echo $(date); cat src/a.ts; echo bye) &> out",
    "(echo x; (echo hi; cat src/a.ts; echo bye)) > out",
    "((echo x; cat src/a.ts; echo y) > out; echo z)",
    "((echo x; cat src/a.ts; echo y) > out)",
    "(echo x; cat src/a.ts > out)",
    "(echo x; cat src/a.ts; echo y) | grep x > out",
    "(echo x; cat src/a.ts; echo y) | grep x",
    "{ echo x; cat src/a.ts; } | grep x",
    "ls | while read x; do echo $x; cat src/a.ts; done > /tmp/x",
    "echo a | while read x; do\ncat src/a.ts\ndone | grep x",
    "echo a | {\ncat src/a.ts\n} > out",
    "time {\ncat src/a.ts\n} > out",
    "! {\ncat src/a.ts\n} > out",
    "f() {\ncat src/a.ts\n}  > out",
    "function f {\ncat src/a.ts\n} > out",
    "ls | while read x; do cat src/a.ts; done | while read y; do echo $y; done",
    "if true; then echo x | while read x; do cat src/a.ts; done; fi > out",
    "if false; then :; elif {\ncat src/a.ts\n} > out; then :; fi",
    "(for x in 1; do echo $x; cat src/a.ts; done) > out",
    "(echo x; case $x in a) echo;; esac; cat src/a.ts; echo y) > out",
    "(\ncase $x in\na)\ncat src/a.ts\n;;\nesac\n) > out",
    "(\ncase $x in\n(a|b)\necho x;;\ndone)\ncat src/a.ts\n;;\nesac\n) | grep x",
    "(echo x; case $(uname) in a) (echo y);; b) echo;; esac; cat src/a.ts; echo y) > out",
    "case $x in\n(a|b)\n{\ncat src/a.ts\n} > out\n;;\nesac",
    "(y=$(case $x in a) echo;; esac); cat src/a.ts; echo z) > out",
    "(diff <(case $x in a) echo;; esac) b; cat src/a.ts; echo z) > out",
    "(case $x in esac; cat src/a.ts; echo z) > out",
    "(cat src/b.ts; case $x in a) echo;; esac; cat src/a.ts; case $x in a) echo; esac) > out",
    "(cat src/a.ts >&2) 2>/dev/null",
    "(cat src/a.ts 1>&2) 2>&-",
    "(cat src/a.ts > /dev/stderr) &> out",
    "(echo x; (cat src/a.ts >&2; echo hi) 2>/dev/null)",
    "(echo x; (cat src/a.ts >&2; echo hi)) 2>/dev/null",
    "{ echo x; cat src/a.ts >&2; } 2>/dev/null",
    "for f in src/a.ts; do cat $f >&2; done 2>/dev/null",
    "((cat src/a.ts >&2; echo x) 2>&1) > out",
    "(cat src/a.ts >&2; echo x) 2>&1 | grep x",
    "(cat src/a.ts >&2; echo x) |& grep x",
    "x=$(\ncat src/a.ts\n)",
    "x=$(true; cat src/a.ts )",
    "x=$(true; cat src/a.ts ; true)",
    "x=$(\n(cat src/a.ts; true)\n)",
    "x=$(\n{ echo x\ncat src/a.ts >&2\n} 2>&1\n)",
    "x=$(for f in src/a.ts; do\ncat src/a.ts\ndone)",
    "x=$(true; y=$(\ncat src/a.ts\n); echo)",
    "x=`\ncat src/a.ts\n`",
    "x=`true; cat src/a.ts `",
    "cat src/a.ts $(true; echo) > out",
  ]) {
    assert.deepEqual([...spansOf(jsonl(bash(command, { cwd: ROOT })), { "src/a.ts": 100 }).keys()], [], command);
  }
});

test("Bash: a read that still prints to the agent is credited whatever else is redirected", () => {
  for (const command of [
    "cat src/a.ts >&2",
    "cat src/a.ts 1>&2",
    "cat src/a.ts 2>&1",
    "cat src/a.ts 2>&-",
    "cat src/a.ts 2>err.log",
    "cat src/a.ts 2>> err.log",
    "cat src/a.ts 1<&2",
    "(echo x; cat src/a.ts)",
    "( echo x; cat src/a.ts )",
    "(echo x; cat src/a.ts >&2)",
    "(echo x; cat src/a.ts 1>&2)",
    "(echo x; cat src/a.ts 2>&1)",
    "(echo x; cat src/a.ts > /dev/stderr)",
    "(echo q; (echo x; cat src/a.ts >&2))",
    "(echo x; cat src/a.ts >&2) > out",
    "{ echo x\ncat src/a.ts >&2\n} > /dev/null",
    "(cat src/a.ts >&2; echo x) | grep x",
    "(cat src/a.ts >&2) 2>&1",
    "(cat src/a.ts >&2; echo x) 2>&1 >/dev/null",
    "x=$(\ncat src/a.ts >&2\n)",
    "x=$(true; echo); cat src/a.ts",
    "x=$(true; echo) && cat src/a.ts",
    "x=`true; echo`; cat src/a.ts",
    "x=$(\necho\n)\ncat src/a.ts",
    "for f in src/a.ts; do (echo $f; cat $f >&2); done",
    "cat src/a.ts 2<>err.log",
    "cat src/a.ts <> in.txt",
    "cat src/a.ts < in.txt",
    "cat src/a.ts <&-",
    "echo hi > out; cat src/a.ts",
    "echo hi > out && cat src/a.ts",
    "cd src > /dev/null && cat a.ts",
    "for f in src/a.ts; do cat $f; done 2>/dev/null",
    "{ echo x; } > out; cat src/a.ts",
    "cat src/a.ts > /dev/stdout",
    "cat src/a.ts >> /dev/stderr",
    "cat src/a.ts &> /dev/fd/2",
    "(echo x; cat src/a.ts; echo y > out)",
    "(echo x; cat src/a.ts; echo y | grep y)",
    "(echo x; cat src/a.ts; echo y) 2>/dev/null",
    "(echo x; echo y) > out; cat src/a.ts",
    "echo $(date) > out; cat src/a.ts",
    "echo done; echo }; cat src/a.ts; echo done > out; echo } | grep x",
    "cat src/a.ts; echo $(for x in 1; do echo; done) > out",
    "cat src/a.ts; function f { echo x; }",
    "case $x in\na)\ncat src/a.ts\n;;\nesac",
    "cat src/a.ts; case $x in a) echo;; esac > out",
    "echo a | while read x; do\ncat src/a.ts\ndone",
    "echo a | while read x; do echo $x; done > out; cat src/a.ts",
    "for x in 1; do case $x in done) echo;; esac; done; cat src/a.ts",
    "cat src/a.ts; echo a | while read x; do echo $x; done > out",
    "cat src/a.ts; ! { echo x; } > out",
    "cat src/a.ts; time { echo x; } > out",
    "cat src/a.ts; if false; then :; elif { echo x; } > out; then :; fi",
    "cat src/a.ts; f() { echo x; } > out",
    "cat src/a.ts; f () { echo x; } > out",
    "cat src/a.ts; (function f { echo x; } > out; f)",
    "cat src/a.ts; case $x in a) { echo x; } > out;; esac",
    "cat src/a.ts; (case $x in a) echo;; b) echo;; esac; echo y) > out",
    "cat src/a.ts; (echo $(case $x in a) echo;; esac); echo z) > out",
    "cat src/a.ts; (diff <(case $x in a) echo;; esac) b; echo z) > out",
    "cat src/a.ts\nfor x in 1; do\ncase $x in\ndone) echo;;\nesac\ndone > out",
    "(# it's here\ncat src/a.ts\n)",
    "echo '>' && cat src/a.ts",
  ]) {
    const m = spansOf(jsonl(bash(command, { cwd: ROOT })), { "src/a.ts": 100 });
    assert.deepEqual([...m].map(([rel, e]) => [rel, e.spans]), [["src/a.ts", [[1, 100]]]], command);
  }
});

test("Bash: a multi-command $(…) among a read's operands leaves the read itself credited", () => {
  assert.deepEqual(credits("cat src/a.ts $(true; echo)", { "src/a.ts": 100, "$(true": 0 }), { "src/a.ts": [[1, 100]] });
});

test("Bash: a cd inside a subshell moves the reads after it only up to the subshell's )", () => {
  const lineMap = { "package.json": 64, "bin/package.json": 5, "src/a.ts": 100, "src/package.json": 7 };
  const root = { "package.json": [[1, 64]] };
  const bin = { "bin/package.json": [[1, 5]] };
  const src = { "src/package.json": [[1, 7]] };
  const cases = [
    ["(cd bin && cat package.json)", bin],
    ["( cd bin && cat package.json )", bin],
    ["(cd bin; sed -n '1,3p' package.json)", { "bin/package.json": [[1, 3]] }],
    ["(cd bin && cat package.json; ls)", bin],
    ["(cd bin && ls); cat package.json", root],
    ["(cd bin && cat package.json) && cat package.json", { ...bin, ...root }],
    ["(cat package.json)", root],
    ["((cd bin; ls); cat package.json)", root],
    ["(cd bin; (cd ../src; cat package.json); cat package.json)", { ...src, ...bin }],
    ["cd bin; (cd ../src; ls); cat package.json", bin],
    ["(cd bin && cat package.json) > out; cat src/a.ts", { "src/a.ts": [[1, 100]] }],
    ["for d in bin; do (cd $d && cat package.json); done", bin],
    ["for d in bin src; do (cd $d && cat package.json); done; cat package.json", { ...bin, ...src, ...root }],
    ["(for d in bin; do cd $d; cat package.json; done); cat src/a.ts", { ...bin, "src/a.ts": [[1, 100]] }],
    ["(cd bin; for f in package.json; do cat $f; done)", bin],
    ["x=$(cd bin && pwd); cat package.json", root],
    ["x=$(true; cd bin; pwd); cat package.json", root],
    ["x=`true; cd bin; pwd`; cat package.json", root],
  ];
  for (const [command, expected] of cases) assert.deepEqual(credits(command, lineMap, { files: [] }), expected, command);
});

test("Bash: after a cd whose effect the parse cannot tell, only absolute paths and a new absolute cd are credited, up to the subshell's )", () => {
  const lineMap = { "package.json": 64, "bin/package.json": 5, "src/a.ts": 100 };
  const files = ["package.json", "bin/package.json", "src/a.ts"];
  for (const command of [
    "(true; { cd bin; cat package.json; })",
    "(if true; then cd bin; fi; cat package.json)",
    "(if true; then cd bin; fi; cat *.json)",
    "if true; then (cd bin && ls | head; true) | (cd bin; cat package.json); fi",
    "echo a | (cd bin; cat package.json)",
    "echo a | while read x; do cd bin; cat package.json; done",
    "x=$(cd bin; cat package.json; ls)",
    "{ cd bin; cat package.json; }",
    "(! cd bin; cat package.json)",
  ]) {
    assert.deepEqual(credits(command, lineMap, { files }), {}, command);
  }
  assert.deepEqual(credits(`{ cd bin; cat ${ROOT}/src/a.ts; }`, lineMap), { "src/a.ts": [[1, 100]] });
  assert.deepEqual(credits(`{ cd bin; cd ${ROOT}/src; cat a.ts; }`, lineMap), { "src/a.ts": [[1, 100]] });
  assert.deepEqual(credits("(true; { cd bin; ls; }); cat package.json", lineMap), { "package.json": [[1, 64]] });
});

test("Bash: a # comment is skipped up to its newline, and a # inside a word is text", () => {
  const lineMap = { "src/a.ts": 100, "src/b.ts": 20, "a#b": 5 };
  const a = { "src/a.ts": [[1, 100]] };
  const cases = [
    ["# what's in the parser\ncat src/a.ts", a],
    ["cat src/a.ts # it's here\ncat src/b.ts", { ...a, "src/b.ts": [[1, 20]] }],
    ["true;# it's here\ncat src/a.ts", a],
    ["cat src/a.ts # src/b.ts", a],
    ["echo a#b; cat src/a.ts", a],
    ["echo ${#x}; cat src/a.ts", a],
    ["echo '# not a comment'; cat src/a.ts", a],
    ["cat a#b", { "a#b": [[1, 5]] }],
    ["cat \\#x", { "#x": [[1, 100]] }],
  ];
  for (const [command, expected] of cases) assert.deepEqual(credits(command, lineMap), expected, command);
});

test("Bash: a here-document's body is no command", () => {
  const lineMap = { "a.ts": 40, "b.ts": 40 };
  const a = { "a.ts": [[1, 40]] };
  const cases = [
    // What a body says earns nothing, however its delimiter is quoted.
    ["cat > /tmp/x <<'EOF'\nsed -n '1,40p' a.ts\nEOF", {}],
    ["cat > /tmp/x <<EOF\nsed -n '1,40p' a.ts\nEOF", {}],
    ['cat > /tmp/x <<"EOF"\nsed -n \'1,40p\' a.ts\nEOF', {}],
    ["cat > /tmp/x <<\\EOF\nsed -n '1,40p' a.ts\nEOF", {}],
    // Nor does it change how the commands after it are read.
    ["node - <<'EOF'\n// what's here\nEOF\ncat a.ts", a],
    ["node - <<'EOF'\n// 5\" wide\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<EOF\ncd /elsewhere\nEOF\ncat a.ts", a],
    ["x=$(cat <<'EOF'\nit's\nEOF\n)\ncat a.ts", a],
    ["for f in a.ts b.ts; do node - <<'EOF'\n// it's\nEOF\nhead -3 $f; done", { "a.ts": [[1, 3]], "b.ts": [[1, 3]] }],
    ["for f in a.ts b.ts; do cat > /tmp/x <<EOF\ndone\n}\n)\nEOF\nhead -3 $f; done", { "a.ts": [[1, 3]], "b.ts": [[1, 3]] }],
    // Which line ends a body.
    ["cat > /tmp/x <<-EOF\n\tcat b.ts\n\tEOF\ncat a.ts", a],
    ["cat > /tmp/x <<-EOF\n EOF\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<EOF\n\tEOF\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<EOF\nEOF2\n EOF\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<'*E O'\ncat b.ts\n*E O\ncat a.ts", a],
    ["cat > /tmp/x <<''\ncat b.ts\n\ncat a.ts", a],
    ["cat > /tmp/x <<A 3<<'B'\ncat b.ts\nA\nit's\nB\ncat a.ts", a],
    ["cat > /tmp/x <<EOF\ncat a.ts", {}],
    ["cat > /tmp/x <<EOF\nx \\\nEOF\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > '/tmp/x' <<EOF\nx \\\nEOF\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<EOF\nx \\\\\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<EOF\nEO\\\nF\ncat a.ts", a],
    ["cat > /tmp/x <<'EOF'\nx \\\nEOF\ncat a.ts", a],
    // In a `$(…)` or `<(…)` a line that starts with the delimiter and holds a `)` ends the body too, and in backquotes the closing one does.
    ["x=$(cat <<EOF\nit's\nEOF)\ncat a.ts", a],
    ["x=$(cat <<'EOF'\nit's\nEOF ); cat a.ts", a],
    ["x=$(cat <<-EOF\n\tit's\n\tEOF)\ncat a.ts", a],
    ["x=$( (cat <<EOF\nit's\nEOF) )\ncat a.ts", a],
    ["x=$(cat <<A <<B\nit's\nA\nit's\nB)\ncat a.ts", a],
    ["x=$(cat <<EOF\nEO\\\nF)\ncat a.ts", a],
    ["x=$(cat <<EOF\nit's\nEOF \\\n)\ncat a.ts", a],
    ["cat <(cat <<EOF\nit's\nEOF)\ncat a.ts", a],
    ["x=$(cat <<EOF\nit's\nEOF); cat a.ts \\\nb.ts \\\n/dev/null", { ...a, "b.ts": [[1, 40]] }],
    ["x=$(cat <<EOF\nEOF2\nsome text)\ncat b.ts\nEOF\n)\ncat a.ts", a],
    ["x=$(cat <<EOF\nnot EOF)\ncat b.ts\nEOF\n)\ncat a.ts", a],
    ["(cat > /tmp/x <<EOF\nEOF)\ncat b.ts\nEOF\n)\ncat a.ts", a],
    ["x=`cat <<EOF\nit's\nEOF`\ncat a.ts", a],
    ["x=`cat <<'EOF'\n\\` it's\nEOF`; cat a.ts", a],
    ["x=`cat <<EOF\nEOF)\ncat b.ts\nEOF\n`\ncat a.ts", a],
    // Backquotes that close on the opening line leave no body behind; with a `$(…)` or `<(…)` it still follows that line.
    ["v=`cat <<EOF`\ncat a.ts", a],
    ["v=`cat <<'EOF' `\ncat a.ts", a],
    ["v=`cat <<EOF`; cat a.ts\ncat b.ts", { ...a, "b.ts": [[1, 40]] }],
    ["v=`(cat <<EOF)`\ncat a.ts", a],
    ["v=`cat <<A; cat <<B`\ncat a.ts", a],
    ["v=`echo $(cat <<EOF)`\ncat a.ts", a],
    ["v=`cat <<A\nit's\nA\ncat <<B`\ncat a.ts", a],
    ["cat > /tmp/x <<EOF; v=`cat <<B`\ncat b.ts\nEOF\ncat a.ts", a],
    ["v=`cat <<B`; cat > /tmp/x <<EOF\ncat b.ts\nEOF\ncat a.ts", a],
    ["(cat > /tmp/x <<EOF); v=`echo 1`\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<`E`\ncat b.ts\n`E`\ncat a.ts", a],
    ["v=$(cat <<EOF)\ncat b.ts\nEOF\ncat a.ts", a],
    ["v=$(cat <<EOF)\ncat b.ts\nEOF)\ncat a.ts", {}],
    ["diff /dev/null <(cat <<'EOF')\ncat b.ts\nEOF\ncat a.ts", a],
    ["cat > /tmp/x <<$(E)\ncat b.ts\n$(E)\ncat a.ts", a],
    // The rest of the opening line is commands.
    ["cat > /tmp/x <<EOF; cat a.ts\ncat b.ts\nEOF", a],
    ["cat <<EOF > /tmp/x && cat a.ts\ncat b.ts\nEOF", a],
    ["cat <<EOF | wc -l\ncat b.ts\nEOF\ncat a.ts", a],
    ["(cat > /tmp/x <<EOF)\ncat b.ts\nEOF\ncat a.ts", a],
    // A `<<` that opens no here-document.
    ["echo $((1<<3))\ncat a.ts", a],
    ["((x=1<<3))\ncat a.ts", a],
    ["echo $(( (1<<3) + 1 ))\ncat a.ts", a],
    ["echo $(( $(cat > /tmp/x <<'EOF'\nit's\nEOF\n) + 1 ))\ncat a.ts", a],
    ["cat > /tmp/x <<< \"it's\"\ncat a.ts", a],
    ["true # <<EOF\ncat a.ts", a],
    // A shell prints what its body reads, but that is not worked out: the file is read again.
    ["bash <<'EOF'\ncat a.ts\nEOF", {}],
  ];
  for (const [command, expected] of cases) assert.deepEqual(credits(command, lineMap), expected, command);
});

test("Bash: a backslash-newline joins two lines and is no operand", () => {
  const lineMap = { "src/a.ts": 100, "src/b.ts": 20 };
  assert.deepEqual(credits("sed -n '1,110p' \\\n  src/a.ts \\\n  src/b.ts", lineMap), { "src/a.ts": [[1, 100]], "src/b.ts": [[1, 10]] });
  assert.deepEqual([...spansOf(jsonl(bash("cat \\\n src/a.ts \\\n src/b\\\n.ts", { cwd: ROOT })), lineMap).keys()], ["src/a.ts", "src/b.ts"]);
});

test("Bash: & ends a command, and |& pipes it", () => {
  const lineMap = { "src/a.ts": 100, "src/b.ts": 20 };
  assert.deepEqual(credits("sed -n '1,5p' src/a.ts & sed -n '1,5p' src/b.ts", lineMap), { "src/a.ts": [[1, 5]], "src/b.ts": [[1, 5]] });
  for (const pipe of ["|", "|&"]) assert.deepEqual(credits(`cat src/a.ts ${pipe} cat src/b.ts`, lineMap), {}, pipe);
});

test("Bash: piped reads, grep and rg cover nothing", () => {
  for (const command of ["cat src/a.ts | grep x", "cat src/a.ts | head -5", "grep -n foo src/a.ts", "rg foo", "grep -r foo .", "case $x in cat) grep foo src/a.ts;; esac"]) {
    const m = spansOf(jsonl(bash(command, { cwd: ROOT })), { "src/a.ts": 100 });
    assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0, command);
  }
});

test("Bash: segments split on && and ; and a cd inside the command moves later relative paths", () => {
  const m = spansOf(jsonl(bash(`cd ${ROOT}/src && sed -n 1,10p a.ts; cat b.ts`, { cwd: ROOT })), { "src/a.ts": 100, "src/b.ts": 20 });
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 10]]);
  assert.deepEqual(m.get("src/b.ts").spans, [[1, 20]]);
});

test("Bash: || ends a segment (both sides are read), and an unquoted backslash escapes a space inside a path", () => {
  const m = spansOf(jsonl(bash("cat src/a.ts || cat src/b.ts", { cwd: ROOT })), { "src/a.ts": 100, "src/b.ts": 20 });
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 100]]);
  assert.deepEqual(m.get("src/b.ts").spans, [[1, 20]]);
  const esc = spansOf(jsonl(bash("cat src/a\\ b.ts", { cwd: ROOT })), { "src/a b.ts": 30 });
  assert.deepEqual(esc.get("src/a b.ts").spans, [[1, 30]]);
});

test("Grep tool calls cover nothing", () => {
  const m = spansOf(jsonl(call("Grep", { pattern: "x", path: `${ROOT}/src/a.ts` })));
  assert.equal(m.size, 0);
});

test("path mapping: absolute, ./, bare relative and alias all key the same; outside paths dropped", () => {
  const alias = "/abs/alias";
  const j = jsonl(
    read(`${ROOT}/src/a.ts`, { offset: 1, limit: 1 }),
    read(`./src/a.ts`, { offset: 2, limit: 1 }),
    read(`src/a.ts`, { offset: 3, limit: 1 }),
    read(`${alias}/src/a.ts`, { offset: 4, limit: 1 }),
    read("/etc/hosts"),
    read("../other/x.ts"),
  );
  const m = spansOf(j, { "src/a.ts": 100 }, { aliases: [alias] });
  assert.deepEqual([...m.keys()], ["src/a.ts"]);
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 4]]);
});

test("a quoted path with a space and ü maps verbatim", () => {
  const m = spansOf(jsonl(bash(`cat "docs/ü file.md"`, { cwd: ROOT }), bash(`sed -n '1,2p' '${ROOT}/docs/ü file.md'`, { cwd: ROOT })), { "docs/ü file.md": 4 });
  assert.deepEqual([...m.keys()], ["docs/ü file.md"]);
  assert.deepEqual(m.get("docs/ü file.md").spans, [[1, 4]]);
});

test("transcriptUsage counts each message.id once", () => {
  const rec = (id, usage) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: [], usage } });
  const u = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 };
  const j = [rec("m1", u), rec("m1", u), rec("m1", u), rec("m2", { input_tokens: 1, output_tokens: 2 })].join("\n");
  assert.deepEqual(transcriptUsage(j), { inputTotal: 116, input: 11, cacheRead: 100, cacheCreation: 5, output: 9, messages: 2, toolCalls: 0, peakContext: 115, compacted: 0 });
});

test("transcriptUsage: the last record of a message wins, since the earlier ones hold a partial output count", () => {
  const j = [
    textRec("m1", { input_tokens: 10, output_tokens: 1 }), textRec("m1", { input_tokens: 10, output_tokens: 40 }),
    textRec("m2", { input_tokens: 3, output_tokens: 5 }), textRec("m1", { input_tokens: 10, output_tokens: 250 }),
  ].join("\n");
  assert.deepEqual(transcriptUsage(j), { ...ZERO_USAGE, inputTotal: 13, input: 13, output: 255, messages: 2, peakContext: 10 });
});

const toolRec = (id, toolId) => JSON.stringify({
  type: "assistant", message: { id, role: "assistant", content: [{ type: "tool_use", id: toolId, name: "Read", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } },
});
const textRec = (id, usage) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text: "x" }], usage } });
const ZERO_USAGE = { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: 0, toolCalls: 0, peakContext: 0, compacted: 0 };

test("transcriptUsage: one message in three records, two with a tool_use block → messages 1, toolCalls 2", () => {
  const u = { input_tokens: 1, output_tokens: 1 };
  const u2 = transcriptUsage([toolRec("m1", "t1"), textRec("m1", u), toolRec("m1", "t2")].join("\n"));
  assert.equal(u2.messages, 1);
  assert.equal(u2.toolCalls, 2);
});

test("transcriptUsage: the same tool_use id in two records counts once", () => {
  assert.equal(transcriptUsage([toolRec("m1", "t1"), toolRec("m1", "t1")].join("\n")).toolCalls, 1);
});

test("transcriptUsage: peakContext is the largest per-message input total", () => {
  const j = [
    textRec("m1", { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 }),
    textRec("m2", { input_tokens: 100, cache_read_input_tokens: 150, cache_creation_input_tokens: 50, output_tokens: 1 }),
  ].join("\n");
  assert.equal(transcriptUsage(j).peakContext, 300);
});

test("transcriptUsage: compacted is 1 for any compact_boundary system record, 0 without", () => {
  const boundary = JSON.stringify({ type: "system", subtype: "compact_boundary" });
  assert.equal(transcriptUsage([boundary, boundary].join("\n")).compacted, 1);
  assert.equal(transcriptUsage(textRec("m1", { input_tokens: 1 })).compacted, 0);
});

test("transcriptUsage of the empty string is zero in all nine keys", () => {
  assert.deepEqual(transcriptUsage(""), ZERO_USAGE);
});

/** A one-file git repo `src/a.ts` (two lines) at a realpath'd temp dir. */
function gitRepo() {
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-reads-")));
  fs.mkdirSync(path.join(real, "src"));
  fs.writeFileSync(path.join(real, "src", "a.ts"), "1\n2\n");
  const g = ["-c", "user.name=t", "-c", "user.email=t@t"];
  execFileSync("git", ["init", "-q"], { cwd: real });
  execFileSync("git", ["add", "-A"], { cwd: real });
  execFileSync("git", [...g, "commit", "-q", "-m", "c"], { cwd: real });
  return real;
}

function siblingWorktree(real) {
  const wt = path.join(fs.realpathSync(os.tmpdir()), `audit-wt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  execFileSync("git", ["worktree", "add", "-q", "--detach", wt], { cwd: real });
  return wt;
}

test("aliases default to the repo root and its realpath: a symlinked spelling merges", () => {
  const real = gitRepo();
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-link-")), "repo");
  fs.symlinkSync(real, link);
  const j = jsonl(read(`${real}/src/a.ts`, { offset: 1, limit: 1 }), read(`${link}/src/a.ts`, { offset: 2, limit: 1 }));
  const m = readSpans(j, { repoRoot: link, lineCount: () => 2 });
  assert.deepEqual([...m.keys()], ["src/a.ts"]);
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 2]]);
});

test("a sibling worktree's copy of a file is never credited to the audited checkout", () => {
  const real = gitRepo();
  const wt = siblingWorktree(real);
  const j = jsonl(read(`${real}/src/a.ts`, { offset: 1, limit: 1 }), read(`${wt}/src/a.ts`, { offset: 2, limit: 1 }));
  const m = readSpans(j, { repoRoot: real, lineCount: () => 2 });
  assert.deepEqual([...m.keys()], ["src/a.ts"]);
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 1]]);
});

test("a worktree nested under the repo keeps its own path and is not folded onto the repo's file", () => {
  const real = gitRepo();
  execFileSync("git", ["worktree", "add", "-q", "--detach", path.join(real, ".worktrees", "x")], { cwd: real });
  const m = readSpans(jsonl(read(`${real}/.worktrees/x/src/a.ts`, { offset: 1, limit: 1 })), { repoRoot: real, lineCount: () => 2 });
  assert.deepEqual([...m.keys()], [".worktrees/x/src/a.ts"]);
});

test("an explicit aliases option still credits another directory's reads", () => {
  const real = gitRepo();
  const wt = siblingWorktree(real);
  const j = jsonl(read(`${real}/src/a.ts`, { offset: 1, limit: 1 }), read(`${wt}/src/a.ts`, { offset: 2, limit: 1 }));
  const m = readSpans(j, { repoRoot: real, aliases: [wt], lineCount: () => 2 });
  assert.deepEqual([...m.keys()], ["src/a.ts"]);
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 2]]);
});

test("checkpoint CLI with --spans writes the spans file and still appends the reply", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cp-spans-"));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-cp-repo-")));
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "a\nb\nc\nd\n");
  const dir = path.join(home, ".claude", "projects", "-repo", "session-1", "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const reply = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No findings." }] } });
  fs.writeFileSync(path.join(dir, "agent-ag1.jsonl"), jsonl(read(`${repo}/src/a.ts`, { offset: 1, limit: 2 })) + reply + "\n");
  const out = path.join(home, "findings-raw.md");
  const spansDir = path.join(home, "spans");
  const r = spawnSync(process.execPath, [CHECKPOINT_PATH, "ag1", out, "--header", "bugs", "--spans", spansDir, "--dim", "bugs", "--repo", repo], {
    encoding: "utf8", env: { ...process.env, HOME: home },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(out, "utf8"), "### bugs\nNo findings.\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(spansDir, "ag1.json"), "utf8")), {
    agentId: "ag1", dim: "bugs", files: { "src/a.ts": { spans: [[1, 2]], okReads: 1, errored: false } },
  });
  const miss = spawnSync(process.execPath, [CHECKPOINT_PATH, "nope", out, "--spans", spansDir, "--dim", "bugs"], { encoding: "utf8", env: { ...process.env, HOME: home } });
  assert.equal(miss.status, 1);
  assert.equal(fs.existsSync(path.join(spansDir, "nope.json")), false);
});

test("Bash read whose output Claude Code persisted to a file covers nothing (the agent saw a 2 KB preview)", () => {
  const persisted = "<persisted-output>\nOutput too large (61.2KB). Full output saved to: /Users/x/.claude/projects/p/tool-results/b1.txt\n\nPreview (first 2KB):\nline 1\n";
  const asText = spansOf(jsonl(bash("cat src/big.ts", { result: persisted })), { "src/big.ts": 1500 });
  assert.equal(asText.get("src/big.ts")?.spans.length ?? 0, 0);
  assert.equal(asText.get("src/big.ts")?.okReads ?? 0, 0);
  const asBlocks = spansOf(jsonl(bash("sed -n '1,900p' src/big.ts", { result: [{ type: "text", text: persisted }] })), { "src/big.ts": 1500 });
  assert.equal(asBlocks.get("src/big.ts")?.spans.length ?? 0, 0);
  // An ordinary result still counts.
  assert.deepEqual(spansOf(jsonl(bash("cat src/big.ts", { result: "line 1\nline 2\n" })), { "src/big.ts": 2 }).get("src/big.ts").spans, [[1, 2]]);
});

test("a fully shown result that quotes the persisted-output tag in line 61 of 201 still counts", () => {
  const shown = Array.from({ length: 201 }, (_, i) => (i === 60 ? '  return text.includes("<persisted-output>");' : "text")).join("\n");
  const e = only(jsonl(bash("sed -n '500,700p' skills/audit/reads.mjs", { result: shown })), "skills/audit/reads.mjs", 1200);
  assert.deepEqual(e?.spans, [[500, 700]]);
  assert.equal(e.okReads, 1);
});

test("the persisted-output tag inside one file's lines does not cost the command's other file its credit", () => {
  const j = jsonl(bash("sed -n '1,3p' src/a.ts; sed -n '1,2p' src/b.ts", { result: "a\nx <persisted-output> y\nc\nd\ne" }));
  const m = spansOf(j, { "src/a.ts": 10, "src/b.ts": 10 });
  assert.deepEqual(m.get("src/a.ts")?.spans, [[1, 3]]);
  assert.deepEqual(m.get("src/b.ts")?.spans, [[1, 2]]);
});

// --- loops, globs and persisted output (2026-12-01: a deep run's fe-be auditor read ~all 64 files through `for f in …; do cat -n $f; done` loops
// whose output Claude Code persisted, and was credited with 1) -------------------------------------------------------------------------------------

const FILES = ["src/a.ts", "src/b.ts", "src/c.js", "src/sub/d.ts"];
const LOOP_LINES = { "src/a.ts": 100, "src/b.ts": 20 };
const SAVED = "/Users/x/.claude/projects/p/s/tool-results/bloop.txt";
const persistedTo = (saved) => `<persisted-output>\nOutput too large (42.9KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\n=== src/a.ts\n`;

test("Bash: a for loop over listed files credits each file the body reads", () => {
  const m = spansOf(jsonl(bash(`for f in src/a.ts src/b.ts; do echo "=== $f"; cat -n "$f"; done`, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual(m.get("src/a.ts")?.spans, [[1, 100]]);
  assert.deepEqual(m.get("src/b.ts")?.spans, [[1, 20]]);
});

test("Bash: ${var} in a loop body and a newline-separated loop are expanded too", () => {
  const m = spansOf(jsonl(bash("for x in src/a.ts\ndo\n  sed -n '1,10p' ${x}\ndone", { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual(m.get("src/a.ts")?.spans, [[1, 10]]);
});

test("Bash: a glob argument expands against the repo's files — * stays inside one directory, an unmatched glob covers nothing", () => {
  const m = spansOf(jsonl(bash("cat -n src/*.ts nope/*.ts", { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual([...m.keys()].sort(), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(m.get("src/b.ts").spans, [[1, 20]]);
});

test("Bash: with no files option a glob expands against git ls-files — tracked and untracked match, ignored does not", () => {
  // Production callers (checkpoint.mjs, seed-ledger.mjs) never pass `files`, so this is the path every real glob read takes.
  const real = gitRepo();
  fs.writeFileSync(path.join(real, "src", "new.ts"), "1\n");
  fs.writeFileSync(path.join(real, "src", "skip.ts"), "1\n");
  fs.writeFileSync(path.join(real, ".gitignore"), "src/skip.ts\n");
  const m = readSpans(jsonl(bash("cat -n src/*.ts", { cwd: real })), { repoRoot: real, aliases: [], lineCount: () => 2 });
  assert.deepEqual([...m.keys()].sort(), ["src/a.ts", "src/new.ts"]);
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 2]]);
});

test("Bash: with no files option outside a git repo a glob matches nothing and readSpans does not throw", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-reads-nogit-")));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "1\n2\n");
  const m = readSpans(jsonl(bash("cat -n src/*.ts", { cwd: dir })), { repoRoot: dir, aliases: [], lineCount: () => 2 });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
});

test("Bash: a for loop over a glob credits every match", () => {
  const m = spansOf(jsonl(bash(`cd ${ROOT}/src && for f in *.ts; do cat -n $f; done`, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual([...m.keys()].sort(), ["src/a.ts", "src/b.ts"]);
});

test("Bash: a loop whose output is piped after done covers nothing", () => {
  const m = spansOf(jsonl(bash("for f in src/a.ts; do cat $f; done | grep -n foo", { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
});

test("persisted Bash output the agent then Reads in full credits the files the command printed", () => {
  const cmd = `for f in src/a.ts src/b.ts; do echo "=== $f"; cat -n $f; done`;
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED)), LOOP_LINES, { files: FILES });
  assert.deepEqual(m.get("src/a.ts")?.spans, [[1, 100]]);
  assert.deepEqual(m.get("src/b.ts")?.spans, [[1, 20]]);
});

test("persisted Bash output read only in part credits only the lines the agent saw (echo lines count as output)", () => {
  // Output layout: 1 echo line, a.ts 1–100 at lines 2–101, 1 echo line, b.ts 1–20 at lines 103–122.
  const cmd = `for f in src/a.ts src/b.ts; do echo "=== $f"; cat -n $f; done`;
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED, { offset: 1, limit: 51 })), LOOP_LINES, { files: FILES });
  assert.deepEqual(m.get("src/a.ts")?.spans, [[1, 50]]);
  assert.equal(m.get("src/b.ts")?.spans?.length ?? 0, 0);
  const tail = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED, { offset: 101 })), LOOP_LINES, { files: FILES });
  assert.deepEqual(tail.get("src/a.ts")?.spans, [[100, 100]]);
  assert.deepEqual(tail.get("src/b.ts")?.spans, [[1, 20]]);
});

test("a later Bash sed -n or cat of a persisted output file credits the source lines the saved layout maps them to", () => {
  // Output layout: 1 echo line, a.ts 1–100 at lines 2–101, 1 echo line, b.ts 1–20 at lines 103–122.
  const cmd = `for f in src/a.ts src/b.ts; do echo "=== $f"; cat -n $f; done`;
  const persisted = bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) });
  const part = spansOf(jsonl(persisted, bash(`sed -n '2,51p' ${SAVED}`, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual(part.get("src/a.ts")?.spans, [[1, 50]]);
  assert.equal(part.get("src/b.ts")?.spans?.length ?? 0, 0);
  const whole = spansOf(jsonl(persisted, bash(`cat ${SAVED}`, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual(whole.get("src/a.ts")?.spans, [[1, 100]]);
  assert.deepEqual(whole.get("src/b.ts")?.spans, [[1, 20]]);
});

test("a persisted multi-file sed the agent then Reads credits the same spans as the direct sed", () => {
  const cmd = "sed -n '250,350p' src/a.ts src/b.ts";
  const lineMap = { "src/a.ts": 300, "src/b.ts": 100 };
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED)), lineMap, { files: FILES });
  assert.deepEqual(m.get("src/a.ts").spans, [[250, 300]]);
  assert.deepEqual(m.get("src/b.ts").spans, [[1, 50]]);
  // Output layout: a.ts 250–300 at lines 1–51, b.ts 1–50 at lines 52–101.
  const part = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED, { offset: 50, limit: 4 })), lineMap, { files: FILES });
  assert.deepEqual(part.get("src/a.ts").spans, [[299, 300]]);
  assert.deepEqual(part.get("src/b.ts").spans, [[1, 2]]);
});

test("the ==> file <== headings of a head or tail over several files take lines in a persisted layout", () => {
  const lineMap = { "a.ts": 30, "b.ts": 20, "c.ts": 10 };
  /** The source line each output line of `command` shows, as `a.ts:1`; a line that shows none (a heading, a blank) is left out. */
  const shows = (command, last) => {
    const at = {};
    for (let n = 1; n <= last; n++) {
      const m = spansOf(jsonl(bash(command, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED, { offset: n, limit: 1 })), lineMap, { files: Object.keys(lineMap) });
      for (const [rel, e] of m) for (const [lo] of e.spans) at[n] = `${rel}:${lo}`;
    }
    return at;
  };
  const headed = { 2: "a.ts:1", 3: "a.ts:2", 6: "b.ts:1", 7: "b.ts:2" };
  const bare = { 1: "a.ts:1", 2: "a.ts:2", 3: "b.ts:1", 4: "b.ts:2" };
  for (const command of ["head -n 2 a.ts b.ts", "head -2 a.ts b.ts", "head -n 2 [ab].ts", "head -qv -n 2 a.ts b.ts"]) assert.deepEqual(shows(command, 9), headed, command);
  for (const flag of ["-q -n 2", "-qn 2", "-qn2", "-vqn2", "--quiet --lines=2", "--silent --lines 2"]) assert.deepEqual(shows(`head ${flag} a.ts b.ts`, 9), bare, flag);
  assert.deepEqual(shows("tail -n 2 a.ts b.ts", 9), { 2: "a.ts:29", 3: "a.ts:30", 6: "b.ts:19", 7: "b.ts:20" });
  assert.deepEqual(shows("tail -n +29 a.ts b.ts; cat c.ts", 7), { 2: "a.ts:29", 3: "a.ts:30", 6: "c.ts:1", 7: "c.ts:2" });
  // One file has no heading unless -v asks for it, and each run of a loop is a command of its own.
  assert.deepEqual(shows("tail -n 2 a.ts", 5), { 1: "a.ts:29", 2: "a.ts:30" });
  for (const flag of ["-v -n 2", "-vn 2", "--verbose -n 2"]) assert.deepEqual(shows(`head ${flag} a.ts`, 5), { 2: "a.ts:1", 3: "a.ts:2" }, flag);
  assert.deepEqual(shows("for f in a.ts b.ts; do head -n 2 $f; done", 6), bare);
  // Standard input has a heading too, and content we know nothing of: nothing after it is credited.
  assert.deepEqual(shows("head -n 2 a.ts - b.ts", 12), { 2: "a.ts:1", 3: "a.ts:2" });
});

test("a heading after a file whose last line has no newline takes one line, not two", () => {
  const { repo, creditsIn } = globRepo({ "a.ts": 3, "b.ts": 2, "c.ts": 2 });
  fs.writeFileSync(path.join(repo, "a.ts"), "x\nx\nx"); // still three lines
  const at = (command, line) => creditsIn(bash(command, { cwd: repo, result: persistedTo(SAVED) }), read(SAVED, { offset: line, limit: 1 }));
  // Output: 1 heading, 2-4 a.ts, 5 heading, 6-7 b.ts, 8 blank, 9 heading, 10-11 c.ts.
  for (const command of ["head -n 5 a.ts b.ts c.ts", "tail -n +1 a.ts b.ts c.ts"]) {
    const want = { 4: { "a.ts": [[3, 3]] }, 5: {}, 6: { "b.ts": [[1, 1]] }, 7: { "b.ts": [[2, 2]] }, 8: {}, 9: {}, 10: { "c.ts": [[1, 1]] } };
    for (const [line, credit] of Object.entries(want)) assert.deepEqual(at(command, Number(line)), credit, `${command}, line ${line}`);
  }
  // A head that stops before that last line prints whole lines only: 1 heading, 2-3 a.ts, 4 blank, 5 heading, 6 b.ts.
  assert.deepEqual([at("head -n 2 a.ts b.ts", 5), at("head -n 2 a.ts b.ts", 6)], [{}, { "b.ts": [[1, 1]] }]);
});

test("a tail with an old-style count over several files credits none of them: GNU tail refuses it", () => {
  const credits = (...calls) => Object.fromEntries([...spansOf(jsonl(...calls), {}, { files: ["a.ts", "b.ts"] })].map(([rel, e]) => [rel, e.spans]));
  assert.deepEqual(credits(bash("tail -20 a.ts b.ts; cat c.ts", { cwd: ROOT })), { "c.ts": [[1, 100]] });
  assert.deepEqual(credits(bash("tail -20 a.ts b.ts; cat c.ts", { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED)), {}, "BSD tail prints them, so the layout ends in doubt");
  assert.deepEqual(credits(bash("tail -20 a.ts", { cwd: ROOT })), { "a.ts": [[81, 100]] });
  assert.deepEqual(credits(bash("head -20 a.ts b.ts", { cwd: ROOT })), { "a.ts": [[1, 20]], "b.ts": [[1, 20]] });
});

test("a persisted sed lays its ranges out in line order, whatever order the scripts came in", () => {
  const persisted = bash("sed -n -e '50,59p' -e '1,10p' src/a.ts", { cwd: ROOT, result: persistedTo(SAVED) });
  const m = spansOf(jsonl(persisted, read(SAVED, { offset: 1, limit: 10 })), LOOP_LINES, { files: FILES });
  assert.deepEqual(m.get("src/a.ts").spans, [[1, 10]]);
});

test("a sed over a persisted output file and another file numbers lines across both", () => {
  const persisted = bash("cat src/a.ts", { cwd: ROOT, result: persistedTo(SAVED) });
  const m = spansOf(jsonl(persisted, bash(`sed -n '91,110p' ${SAVED} src/b.ts`, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual(m.get("src/a.ts").spans, [[91, 100]]);
  assert.deepEqual(m.get("src/b.ts").spans, [[1, 10]]);
});

test("output redirected away takes no lines in a persisted layout", () => {
  const persisted = bash("echo x > out; cat src/b.ts > out; cat src/a.ts", { cwd: ROOT, result: persistedTo(SAVED) });
  const m = spansOf(jsonl(persisted, read(SAVED, { offset: 1, limit: 10 })), LOOP_LINES, { files: FILES });
  assert.deepEqual([...m].map(([rel, e]) => [rel, e.spans]), [["src/a.ts", [[1, 10]]]]);
});

test("echo lines in a here-document's body take no lines in a persisted layout", () => {
  const persisted = bash("cat > /tmp/x <<'EOF'\necho one\necho two\nEOF\ncat a.ts", { cwd: ROOT, result: persistedTo(SAVED) });
  const m = spansOf(jsonl(persisted, read(SAVED, { offset: 1, limit: 20 })), { "a.ts": 40 }, { files: ["a.ts"] });
  assert.deepEqual([...m].map(([rel, e]) => [rel, e.spans]), [["a.ts", [[1, 20]]]]);
});

test("a failed Bash read of a persisted output file credits nothing", () => {
  const cmd = `for f in src/a.ts src/b.ts; do echo "=== $f"; cat -n $f; done`;
  const failed = bash(`cat ${SAVED}`, { cwd: ROOT, isError: true, result: "cat: no such file" });
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), failed), LOOP_LINES, { files: FILES });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
  assert.equal(m.get("src/b.ts")?.spans?.length ?? 0, 0);
});

test("a failed Bash read of a repo file credits nothing and flags errored", () => {
  for (const result of ["cat: src/a.ts: No such file or directory", "cat: src/a.ts: Permission denied"]) {
    const events = [];
    const m = spansOf(jsonl(bash("cat src/a.ts", { cwd: ROOT, isError: true, result })), LOOP_LINES, { onEvent: (e) => events.push(e) });
    assert.deepEqual(m.get("src/a.ts"), { spans: [], okReads: 0, errored: true }, result);
    assert.deepEqual(events.map((e) => [e.outcome, e.files, e.fragments]), [["failed", [{ rel: "src/a.ts", kind: "read" }], []]], result);
  }
});

test("a failed Read of the persisted output file credits nothing", () => {
  const cmd = `for f in src/a.ts src/b.ts; do echo "=== $f"; cat -n $f; done`;
  const failed = call("Read", { file_path: SAVED }, { isError: true, result: "File does not exist" });
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), failed), LOOP_LINES, { files: FILES });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
  assert.equal(m.get("src/b.ts")?.spans?.length ?? 0, 0);
});

test("Bash: a for loop nested in a for loop credits nothing", () => {
  const cmd = "for f in src/a.ts; do for g in src/b.ts; do cat -n $g; done; done";
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
  assert.equal(m.get("src/b.ts")?.spans?.length ?? 0, 0);
});

test("Bash: a while loop in a for loop body credits nothing", () => {
  const cmd = "for f in src/a.ts; do while true; do cat -n $f; done; done";
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
});

test("a Read of some other tool-results file credits nothing", () => {
  const cmd = "cat -n src/a.ts";
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT, result: persistedTo(SAVED) }), read(SAVED.replace("bloop", "other"))), LOOP_LINES, { files: FILES });
  assert.equal(m.get("src/a.ts")?.spans?.length ?? 0, 0);
});

test("Bash: a script word full of glob and regex characters is not a glob and never throws", () => {
  // Minimal word that broke a real run: bash reads `[]…]` as a class whose first member is `]`; a naive JS translation is an empty class.
  const cmd = `node -e '[];lines.forEach((l,i)=>{if(/^\\s*(it|test)(\\.each\\([^)]*/.test(l))})' && cat -n src/a.ts`;
  const m = spansOf(jsonl(bash(cmd, { cwd: ROOT })), LOOP_LINES, { files: FILES });
  assert.deepEqual([...m.keys()], ["src/a.ts"]);
});

// --- globRegex rules (2026-12-17 audits: only `*` inside one directory was pinned) --------------------------------------------------------------------

const GLOB_FILES = ["src/ab.ts", "src/abc.ts", "src/a.ts", "src/b.ts", "src/c.ts", "src/.x.ts", "src/[id].tsx", "src/[xy.ts"];
const globbed = (cmd, files = GLOB_FILES) => [...spansOf(jsonl(bash(cmd, { cwd: ROOT })), {}, { files }).keys()].sort();

test("Bash glob: ? matches exactly one character", () => {
  assert.deepEqual(globbed("cat -n src/a?.ts"), ["src/ab.ts"]);
});

test("Bash glob: [ab] is a class and [!a] negates it", () => {
  assert.deepEqual(globbed("cat -n src/[ab].ts"), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(globbed("cat -n src/[!a].ts"), ["src/b.ts", "src/c.ts"]);
});

test("Bash glob: * and ? never match a leading dot", () => {
  assert.deepEqual(globbed("cat -n src/*.ts"), ["src/[xy.ts", "src/a.ts", "src/ab.ts", "src/abc.ts", "src/b.ts", "src/c.ts"]);
  assert.deepEqual(globbed("cat -n src/?x.ts"), []);
});

test("Bash glob: a class never matches a leading dot, nor a slash; without another match the word stays literal", () => {
  const files = [".gitignore", "agitignore", "src/.a.ts", "src/b.ts"];
  assert.deepEqual(globbed("cat -n [!z]gitignore; true", files), ["agitignore"]);
  assert.deepEqual(globbed("cat -n src/[!z]a.ts", files), ["src/[!z]a.ts"]);
  assert.deepEqual(globbed("cat -n [.]gitignore", files), ["[.]gitignore"]);
  assert.deepEqual(globbed("cat -n src[!z]b.ts", files), ["src[!z]b.ts"]);
});

test("Bash glob: a slash ends the segment before a class can close, so its [ is literal", () => {
  const files = ["src/a.ts", "src/b.ts", "src/s.ts"];
  for (const word of ["src/[^/]*.ts", "src/[!/]*.ts", "src/[a/b].ts"]) {
    assert.deepEqual(globbed(`for f in ${word}; do cat $f; done; echo`, files).filter((f) => files.includes(f)), [], word);
  }
});

test("Bash glob: a ] right after [! or [^ is a member of the class and does not close it", () => {
  const files = ["src/a.ts", "src/b.ts", "src/].ts", "src/xa].ts"];
  for (const word of ["src/[!].ts", "src/[^].ts", "src/[!]*.ts"]) {
    assert.deepEqual(globbed(`cat ${word}; echo`, files).filter((f) => files.includes(f)), [], word);
  }
  assert.deepEqual(globbed("cat src/[!]a].ts; true", files), ["src/b.ts"]);
  assert.deepEqual(globbed("cat src/[^]a].ts; true", files), ["src/b.ts"]);
  assert.deepEqual(globbed("cat src/[]a].ts; true", files), ["src/].ts", "src/a.ts"]);
});

test("Bash glob: a quoted or escaped glob character is itself, in a word and in a loop's variable", () => {
  const files = ["app/[id]/page.ts", "app/d/page.ts"];
  for (const word of ['"app/[id]/page.ts"', "'app/[id]/page.ts'", "app/\\[id\\]/page.ts", 'app/"[id]"/page.ts', `"${ROOT}/app/[id]/page.ts"`]) {
    assert.deepEqual(globbed(`cat ${word}`, files), ["app/[id]/page.ts"], word);
    assert.deepEqual(globbed(`for f in ${word}; do cat "$f"; done`, files), ["app/[id]/page.ts"], word);
    assert.deepEqual(globbed(`for f in ${word}; do cat "\${f}"; done`, files), ["app/[id]/page.ts"], word);
  }
  // Unquoted, the variable's value is a glob again.
  assert.deepEqual(globbed('for f in "app/[id]/page.ts"; do cat $f; done', files), ["app/d/page.ts"]);
  assert.deepEqual(globbed('cat "app/*/page.ts" 2>/dev/null; echo', files), []);
  assert.deepEqual(globbed('cat "app/[id]"/*.ts', files), ["app/[id]/page.ts"]);
  assert.deepEqual(globbed('cd "app/[id]" && cat page.ts', files), ["app/[id]/page.ts"]);
  // Nor does a quoted bracket close an open class.
  assert.deepEqual(globbed("cat src/[b\\[; true", ["src/b"]).filter((f) => f === "src/b"), []);
  assert.deepEqual(globbed("cat src/[!\\]x].ts; true", ["src/a.ts", "src/x.ts", "src/].ts"]), ["src/a.ts"]);
});

test("a quoted glob character reaches a search's operands as itself", () => {
  const events = [];
  spansOf(jsonl(bash('grep -n "x[0-9]*" "app/[id]/page.ts"', { cwd: ROOT })), {}, { files: ["app/[id]/page.ts"], onEvent: (e) => events.push(e) });
  assert.deepEqual(events[0].files, [{ rel: "app/[id]/page.ts", kind: "search" }]);
});

test("a pattern given by -e, -f, --regexp or --file is no file operand of a search, and leaves every other operand a file", () => {
  const searched = (command) => {
    const events = [];
    spansOf(jsonl(bash(command, { cwd: ROOT })), {}, { onEvent: (e) => events.push(e) });
    return events[0].files;
  };
  const files = [{ rel: "src/a.ts", kind: "search" }, { rel: "src/b.ts", kind: "search" }];
  for (const flag of ["-e", "-f", "--regexp", "--file"]) {
    assert.deepEqual(searched(`grep ${flag} one src/a.ts src/b.ts`), files, `one ${flag}`);
    assert.deepEqual(searched(`grep ${flag} one ${flag} two src/a.ts src/b.ts`), files, `two ${flag}`);
  }
});

test("Bash: head with a negative count prints all but the last lines", () => {
  const spans = (cmd) => spansOf(jsonl(bash(cmd, { cwd: ROOT })), { "src/a.ts": 30 }).get("src/a.ts")?.spans ?? [];
  for (const flag of ["-n -25", "-n-25", "--lines=-25", "--lines -25"]) assert.deepEqual(spans(`head ${flag} src/a.ts`), [[1, 5]], flag);
  assert.deepEqual(spans("head -n -30 src/a.ts"), []);
  assert.deepEqual(spans("head -n -0 src/a.ts"), [[1, 30]]);
  assert.deepEqual(spans("tail -n -5 src/a.ts"), [[26, 30]]);
});

test("Bash glob: [id].tsx with no i.tsx or d.tsx stays literal and reads the bracketed file; a match wins over the literal", () => {
  assert.deepEqual(globbed("cat -n src/[id].tsx"), ["src/[id].tsx"]);
  assert.deepEqual(globbed("cat -n src/[id].tsx", [...GLOB_FILES, "src/d.tsx"]), ["src/d.tsx"]);
});

test("Bash glob: an unclosed [ is a literal bracket", () => {
  assert.deepEqual(globbed("cat -n src/[x*.ts"), ["src/[xy.ts"]);
});

test("the event and issue hooks leave the returned Map exactly as it was", () => {
  const j = jsonl(
    read(`${ROOT}/src/a.ts`, { offset: 1, limit: 10 }), read(`${ROOT}/src/a.ts`, { offset: 5, limit: 10 }), bash(`cat ${ROOT}/src/b.ts | head -3`),
    bash(`for f in src/a.ts src/b.ts; do cat $f; done`, { cwd: ROOT }), call("Read", { file_path: `${ROOT}/src/a.ts` }, { isError: true }),
  ) + "{torn";
  const events = [];
  const issues = [];
  const plain = spansOf(j, {}, { files: ["src/a.ts", "src/b.ts"] });
  const hooked = spansOf(j, {}, { files: ["src/a.ts", "src/b.ts"], onEvent: (e) => events.push(e), onIssue: (i) => issues.push(i) });
  assert.deepEqual([...hooked], [...plain]);
  assert.equal(JSON.stringify([...hooked]), JSON.stringify([...plain]));
  assert.ok(events.length >= 4);
  assert.deepEqual(issues.map((i) => i.code), ["record_malformed"]);
});

test("onEvent hands over numbered gaps as separate fragments before the union merges them", () => {
  const events = [];
  const text = ["     1\ta", "     2\tb", "     9\tc"].join("\n");
  const e = spansOf(jsonl(call("Read", { file_path: `${ROOT}/src/a.ts` }, { result: text })), {}, { onEvent: (x) => events.push(x) });
  assert.deepEqual(e.get("src/a.ts").spans, [[1, 9]]);
  assert.deepEqual(events[0].fragments.map((f) => [f.rel, f.lo, f.hi, f.confidence]), [["src/a.ts", 1, 2, "observed"], ["src/a.ts", 9, 9, "observed"]]);
});

test("onEvent: a comment-led command names and credits its read; a redirected read, piped, unpaired or plain, names nothing", () => {
  const eventsOf = (j) => {
    const events = [];
    spansOf(j, { "src/a.ts": 100 }, { onEvent: (x) => events.push(x) });
    return events.map((e) => ({ files: e.files, fragments: e.fragments }));
  };
  assert.deepEqual(eventsOf(jsonl(bash("# what's in the parser\ncat src/a.ts", { cwd: ROOT }))), [
    { files: [{ rel: "src/a.ts", kind: "read" }], fragments: [{ rel: "src/a.ts", lo: 1, hi: 100, confidence: "inferred" }] },
  ]);
  const nothing = [{ files: [], fragments: [] }];
  assert.deepEqual(eventsOf(jsonl(bash("cat src/a.ts > /tmp/x", { cwd: ROOT }))), nothing);
  assert.deepEqual(eventsOf(jsonl(bash("cat src/a.ts | sort > /tmp/x", { cwd: ROOT }))), nothing);
  assert.deepEqual(eventsOf(bash("cat src/a.ts > /tmp/x", { cwd: ROOT })[0]), nothing);
  assert.deepEqual(eventsOf(jsonl(bash("cat src/a.ts 2>/dev/null | sort", { cwd: ROOT }))), [{ files: [{ rel: "src/a.ts", kind: "filtered" }], fragments: [] }]);
});

test("onEvent: a search in a here-document's body names no file", () => {
  const events = [];
  spansOf(jsonl(bash("cat > /tmp/x <<'EOF'\ngrep x a.ts\nEOF", { cwd: ROOT })), { "a.ts": 40 }, { onEvent: (x) => events.push(x) });
  assert.deepEqual(events.map((e) => ({ files: e.files, fragments: e.fragments })), [{ files: [], fragments: [] }]);
});

// --- what a Read's result shows is what it earns, for a repo file and for a saved output alike ----------------------------------------------------------

/** `{ credits: { rel: spans }, events, issues }` of the given calls; files without a span are left out. */
function ledger(lineMap, ...calls) {
  const events = [];
  const issues = [];
  const m = spansOf(jsonl(...calls), lineMap, { files: Object.keys(lineMap), onEvent: (e) => events.push(e), onIssue: (i) => issues.push(i) });
  return { credits: Object.fromEntries([...m].filter(([, e]) => e.spans.length).map(([rel, e]) => [rel, e.spans])), events, issues };
}
/** A Bash call whose output Claude Code saved to `SAVED`. */
const savedBash = (command) => bash(command, { cwd: ROOT, result: persistedTo(SAVED) });

test("a Read earns the same lines and outcome for a repo file as for a saved cat of that file", () => {
  const gap = ["     1\ta", "     2\tb", "     9\tc"].join("\n");
  const cases = [
    ["whole file shown", {}, { result: numbered(1, 1900) }, [[1, 1900]], "ok"],
    ["page cut short, no limit", {}, { result: numbered(1, 700) }, [[1, 700]], "truncated"],
    ["page cut short, with a limit", { limit: 1500 }, { result: numbered(1, 700) }, [[1, 700]], "truncated"],
    ["window", { offset: 100, limit: 50 }, { result: numbered(100, 149) }, [[100, 149]], "ok"],
    ["lines shown outside the request", { offset: 100, limit: 50 }, { result: numbered(90, 160) }, [[100, 149]], "ok"],
    ["no numbered line", {}, { result: "File content (27710 tokens) exceeds maximum allowed tokens (25000)." }, [], "unnumbered"],
    ["failed", {}, { result: numbered(1, 1900), isError: true }, [], "failed"],
    // Differs by design: the ledger keeps a repo file's gap whole (its event splits it), a saved output is credited run by run.
    ["a gap in the numbering", {}, { result: gap }, { repo: [[1, 9]], saved: [[1, 2], [9, 9]] }, "truncated"],
  ];
  for (const [name, input, opts, spans, outcome] of cases) {
    const lineMap = { "src/big.ts": 1900 };
    const repo = ledger(lineMap, call("Read", { file_path: BIG, ...input }, opts));
    const saved = ledger(lineMap, savedBash("cat src/big.ts"), call("Read", { file_path: SAVED, ...input }, opts));
    assert.deepEqual(repo.credits["src/big.ts"] ?? [], spans.repo ?? spans, `${name}, repo file`);
    assert.deepEqual(saved.credits["src/big.ts"] ?? [], spans.saved ?? spans, `${name}, saved output`);
    assert.deepEqual([repo.events.at(-1).toolKind, repo.events.at(-1).outcome], ["read", outcome], `${name}, repo file`);
    assert.deepEqual([saved.events.at(-1).toolKind, saved.events.at(-1).outcome], ["saved_read", outcome], `${name}, saved output`);
  }
});

test("a Read of a saved multi-file cat credits only the files on the page its result shows", () => {
  const lineMap = { "a.mjs": 400, "b.mjs": 300, "c.mjs": 600, "d.mjs": 600 };
  const firstPage = { "a.mjs": [[1, 400]], "b.mjs": [[1, 300]] };
  const cases = [
    [{}, numbered(1, 700), firstPage, "truncated"],
    [{ limit: 1500 }, numbered(1, 700), firstPage, "truncated"],
    [{}, numbered(1, 1900), { ...firstPage, "c.mjs": [[1, 600]], "d.mjs": [[1, 600]] }, "ok"],
    [{ offset: 701, limit: 600 }, numbered(701, 1300), { "c.mjs": [[1, 600]] }, "ok"],
    [{}, "no line numbers here", {}, "unnumbered"],
  ];
  for (const [input, result, credits, outcome] of cases) {
    const r = ledger(lineMap, savedBash("cat a.mjs b.mjs c.mjs d.mjs"), call("Read", { file_path: SAVED, ...input }, { result }));
    const label = `${JSON.stringify(input)} → ${outcome}`;
    assert.deepEqual(r.credits, credits, label);
    assert.equal(r.events[1].outcome, outcome, label);
    assert.deepEqual(r.issues, outcome === "unnumbered" ? [{ code: "read_unnumbered", rel: null }] : [], label);
  }
});

test("a Read of a saved output past the 2,000-line default credits every line its result shows", () => {
  const r = ledger({ "src/big.ts": 2549 }, savedBash("cat src/big.ts"), call("Read", { file_path: SAVED }, { result: numbered(1, 2549) }));
  assert.deepEqual(r.credits, { "src/big.ts": [[1, 2549]] });
  assert.equal(r.events[1].outcome, "ok");
});

test("a Read without a limit that shows 2,000 lines of a longer file is a full page: it credits those lines and is not cut short", () => {
  const credits = (...calls) => {
    const r = ledger({ "src/big.ts": 3000 }, ...calls);
    return [r.credits, r.events.at(-1).outcome];
  };
  for (const [shown, outcome] of [[2000, "ok"], [1999, "truncated"]]) {
    const want = [{ "src/big.ts": [[1, shown]] }, outcome];
    assert.deepEqual(credits(call("Read", { file_path: BIG }, { result: numbered(1, shown) })), want, `repo file, ${shown} lines`);
    assert.deepEqual(credits(savedBash("cat src/big.ts"), call("Read", { file_path: SAVED }, { result: numbered(1, shown) })), want, `saved, ${shown} lines`);
  }
});

test("a Read of a saved output of unknown length, or past the lines the layout knows, is no short page", () => {
  const inDoubt = ledger({ "a.mjs": 400 }, savedBash("cat a.mjs; sed -n '1,5p' nothere*.ts"), call("Read", { file_path: SAVED }, { result: numbered(1, 450) }));
  assert.deepEqual(inDoubt.credits, { "a.mjs": [[1, 400]] });
  assert.equal(inDoubt.events[1].outcome, "ok");
  // `ls` output is not counted in a layout, so the saved file can go on where the layout has ended.
  const past = ledger({ "a.mjs": 10 }, savedBash("cat a.mjs; ls -R"), call("Read", { file_path: SAVED, offset: 50 }, { result: numbered(50, 90) }));
  assert.deepEqual([past.credits, past.events[1].outcome, past.issues], [{}, "ok", []]);
});

test("a Bash read that runs in the background credits nothing: its result only says where the output goes", () => {
  const output = "/tmp/claude-1/tasks/b1.output";
  const started = `Command running in background with ID: b1. Output is being written to: ${output}`;
  const movedOn = `Command did not complete within its 120s timeout and was moved to the background (ID: b1). Output is being written to: ${output}`;
  const movedByHand = `Command was moved to the background (ID: b1) after running for 40s. Output is being written to: ${output}`;
  // The notice stands on its own line, behind whatever the command had printed by then, and more text can follow it.
  const behind = (notice) => `TAP version 13\nok 1 - x\n${notice} You will be notified when it completes.\nSession cwd remains /abs/repo`;
  const cases = [
    ["asked for", { command: "cat a.mjs", run_in_background: true }, started],
    ["asked for, other result text", { command: "cat a.mjs", run_in_background: true }, "ok"],
    ["asked for, not in the input", { command: "cat a.mjs" }, started],
    ["after the timeout", { command: "cat a.mjs" }, movedOn],
    ["after the timeout, as text blocks", { command: "cat a.mjs" }, [{ type: "text", text: movedOn }]],
    ["moved while running", { command: "cat a.mjs" }, movedByHand],
    ...[started, movedOn, movedByHand].map((notice) => [`behind partial output: ${notice}`, { command: "pnpm test; cat a.mjs" }, behind(notice)]),
  ];
  for (const [name, input, result] of cases) {
    // Reading the output file later earns nothing either: that is the safe side.
    const later = call("Read", { file_path: output }, { result: numbered(1, 400) });
    const r = ledger({ "a.mjs": 400 }, call("Bash", input, { cwd: ROOT, result }), later);
    assert.deepEqual(r.credits, {}, name);
    assert.equal(r.events[0].outcome, "saved", name);
    assert.deepEqual(r.events[0].files, [{ rel: "a.mjs", kind: "saved" }], name);
    assert.deepEqual(r.events[0].fragments, [], name);
  }
  // A file that talks about background commands is ordinary output: the notice quoted inside a line, or a line that only starts like it.
  const ordinary = [
    "text",
    `const s = "${started}";\n  ${movedOn}\n     3\t${movedByHand}`,
    "Command did not complete within the limit.\nCommand running in background with ID",
  ];
  for (const text of ordinary) {
    const result = `${text}\n${printed(400)}`;
    assert.deepEqual(ledger({ "a.mjs": 400 }, bash("cat a.mjs", { cwd: ROOT, result })).credits, { "a.mjs": [[1, 400]] }, text);
  }
  const failed = ledger({ "a.mjs": 400 }, call("Bash", { command: "cat a.mjs", run_in_background: true }, { cwd: ROOT, isError: true, result: "no" }));
  assert.deepEqual([failed.credits, failed.events[0].outcome], [{}, "failed"]);
});

// --- shell output shown in the result earns no more lines than it holds ---------------------------------------------------------------------------------

test("a Bash read earns its lines only when the output holds them: a new command shape is a row here", () => {
  const lineMap = { "a.mjs": 50, "b.mjs": 50, "two.mjs": 2 };
  const a = { "a.mjs": [[1, 50]] };
  const both = { ...a, "b.mjs": [[1, 50]] };
  const heredoc = "cat > /tmp/x <<'EOF'\ncat a.mjs\nEOF";
  // command, lines of output, what it credits. A shape the parser knows to print nothing earns nothing however long the output is.
  const cases = [
    ["cat a.mjs", 50, a],
    ["cat a.mjs", 47, a], // blank lines at the ends may be cut
    ["cat a.mjs", 46, {}],
    ["cat a.mjs", 0, {}],
    ["cat a.mjs b.mjs", 100, both],
    ["cat a.mjs b.mjs", 60, {}],
    ["cat a.mjs; ls", 80, a],
    ["cat a.mjs || cat b.mjs", 50, {}],
    ["for f in a.mjs b.mjs; do cat $f; done", 100, both],
    ["for f in a.mjs b.mjs; do cat $f; done", 50, {}],
    ["cat two.mjs a.mjs", 52, { "two.mjs": [[1, 2]], ...a }],
    ["cat two.mjs a.mjs", 2, {}],
    // The same lines printed twice are needed twice, though they count once.
    ["sed -n 1,30p a.mjs; sed -n 1,30p a.mjs", 60, { "a.mjs": [[1, 30]] }],
    ["sed -n 1,30p a.mjs; sed -n 1,30p a.mjs", 30, {}],
    // #233: a byte read.
    ["head -c 20 a.mjs", 1, {}],
    ["head -20 a.mjs", 20, { "a.mjs": [[1, 20]] }],
    ["head -20 a.mjs", 1, {}],
    // #300: a sed over several files, stdout sent away, a comment, several scripts.
    ["sed -n 1,30p a.mjs b.mjs", 30, { "a.mjs": [[1, 30]] }],
    ["sed -n 1,30p a.mjs b.mjs", 10, {}],
    ["sed -n 41,60p a.mjs b.mjs", 20, { "a.mjs": [[41, 50]], "b.mjs": [[1, 10]] }],
    ["sed -n 41,60p a.mjs b.mjs", 10, {}],
    ["cat a.mjs > x", 0, {}],
    ["cat a.mjs > x; cat b.mjs", 50, { "b.mjs": [[1, 50]] }],
    ["cat a.mjs > x; cat b.mjs", 10, {}],
    ["# what's in it\ncat a.mjs", 50, a],
    ["# what's in it\ncat a.mjs", 10, {}],
    ["sed -n -e 1,20p -e 31,50p a.mjs", 40, { "a.mjs": [[1, 20], [31, 50]] }],
    ["sed -n -e 1,20p -e 31,50p a.mjs", 20, {}],
    // #378: a here-document's body.
    [heredoc, 0, {}],
    [`${heredoc}\ncat b.mjs`, 50, { "b.mjs": [[1, 50]] }],
    [`${heredoc}\ncat b.mjs`, 10, {}],
  ];
  for (const [command, lines, expected] of cases) {
    const label = `${command} with ${lines} lines`;
    assert.deepEqual(ledger(lineMap, bash(command, { cwd: ROOT, result: printed(lines) })).credits, expected, label);
    // However the result is written: one string, one that ends in a newline, or text blocks.
    if (lines) assert.deepEqual(ledger(lineMap, bash(command, { cwd: ROOT, result: `${printed(lines)}\n` })).credits, expected, `${label}, a newline at the end`);
    const blocks = [{ type: "text", text: printed(lines) }];
    assert.deepEqual(ledger(lineMap, bash(command, { cwd: ROOT, result: blocks })).credits, expected, `${label}, as a text block`);
  }
});

test("a Bash read whose output is too short is one unsupported event and one issue, and leaves no trace in the Map", () => {
  const lineMap = { "a.mjs": 50, "b.mjs": 50 };
  const short = bash("cat a.mjs b.mjs", { cwd: ROOT, result: printed(60) });
  const { events, issues } = ledger(lineMap, short);
  assert.deepEqual(events.map((e) => [e.toolKind, e.outcome, e.files, e.fragments]), [
    ["shell", "unsupported", [{ rel: "a.mjs", kind: "read" }, { rel: "b.mjs", kind: "read" }], []],
  ]);
  assert.deepEqual(issues, [{ code: "shell_output_short", rel: null }]);
  assert.deepEqual(ledger(lineMap, short, short).issues.length, 1, "a replayed call is no second issue");

  const calls = jsonl(short, bash("sed -n 1,10p b.mjs", { cwd: ROOT, result: printed(10) }));
  const plain = spansOf(calls, lineMap);
  assert.equal(plain.get("a.mjs")?.okReads ?? 0, 0);
  assert.deepEqual([...plain].filter(([, e]) => e.okReads), [["b.mjs", { spans: [[1, 10]], okReads: 1, errored: false }]]);
  assert.deepEqual([...spansOf(calls, lineMap, { onEvent: () => {}, onIssue: () => {} })], [...plain]);
});

test("a shape the parser knows to print nothing raises no issue, whatever the output", () => {
  for (const command of ["head -c 20 a.mjs", "cat a.mjs > x", "cat > /tmp/x <<'EOF'\ncat a.mjs\nEOF"]) {
    const { credits, events, issues } = ledger({ "a.mjs": 50 }, bash(command, { cwd: ROOT, result: "" }));
    assert.deepEqual([credits, events[0].outcome, issues], [{}, "ok", []], command);
  }
});

test("a cat of an empty file has no lines to show and counts as a successful read", () => {
  const { events, issues } = ledger({ "empty.mjs": 0 }, bash("cat empty.mjs", { cwd: ROOT, result: "" }));
  assert.deepEqual([events[0].outcome, issues], ["ok", []]);
  const e = only(jsonl(bash("cat empty.mjs", { cwd: ROOT, result: "" })), "empty.mjs", 0);
  assert.equal(e.okReads, 1);
  assert.equal(coveredFraction(e, 0), 1);
});

test("a Bash read of a saved output earns the source lines behind it only when its own output holds them", () => {
  const lineMap = { "a.mjs": 50, "b.mjs": 50 };
  const cases = [
    // The saved output is `echo`'s line, a.mjs and b.mjs.
    [`sed -n 1,40p ${SAVED}`, 40, { "a.mjs": [[1, 39]] }],
    [`sed -n 1,40p ${SAVED}`, 10, {}],
    [`sed -n 42,61p ${SAVED}`, 20, { "a.mjs": [[41, 50]], "b.mjs": [[1, 10]] }],
    [`sed -n 42,61p ${SAVED}`, 10, {}],
    // Repo files and saved lines of one call are added up.
    [`sed -n 2,31p ${SAVED}; cat b.mjs`, 80, { "a.mjs": [[1, 30]], "b.mjs": [[1, 50]] }],
    [`sed -n 2,31p ${SAVED}; cat b.mjs`, 50, {}],
  ];
  for (const [command, lines, expected] of cases) {
    const { credits, events, issues } = ledger(lineMap, savedBash("echo x; cat a.mjs b.mjs"), bash(command, { cwd: ROOT, result: printed(lines) }));
    const label = `${command} with ${lines} lines`;
    const refused = !Object.keys(expected).length;
    assert.deepEqual(credits, expected, label);
    assert.deepEqual(issues, refused ? [{ code: "shell_output_short", rel: null }] : [], label);
    assert.equal(events[1].outcome, refused ? "unsupported" : "ok", label);
    assert.ok(events[1].files.some((f) => f.rel === "a.mjs" && f.kind === "read"), label);
  }
  // Of a saved output of unknown length only the lines a source file is known to stand behind are asked for.
  const inDoubt = ledger(lineMap, savedBash("cat a.mjs; sed -n '1,5p' nothere*.ts"), bash(`cat ${SAVED}`, { cwd: ROOT, result: printed(50) }));
  assert.deepEqual([inDoubt.credits, inDoubt.issues], [{ "a.mjs": [[1, 50]] }, []]);
});
