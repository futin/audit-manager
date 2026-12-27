// Every git call whose output names paths asks for them with `-z`. Without it git ends a name with a newline and C-quotes one that holds a non-ASCII byte, a
// quote, a backslash or a control character (`"docs/caf\303\251.md"`), so the name matches no file. `core.quotePath=false` is no substitute: it spares the
// non-ASCII names alone. The call sites have their own runners, so there is no shared function to hold the rule. This scan holds it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FLAGS = new Set(["--name-only", "--name-status", "ls-files", "ls-tree"]);
/** The calls that list no path, each by its file and a string only that call holds beside the flag. */
const EXCEPTIONS = [{ file: "skills/audit/git.mjs", holds: "config", why: "`git config --name-only` lists config keys" }];
/** The tree held 37 path-listing calls when the scan was written. Fewer than this means it no longer finds them, or some were removed: then lower it. */
const EXPECTED_CALLS = 35;

const TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|[\w$]+|[\s\S]/y;
const REGEX = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const TEMPLATE_TEXT = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*/y;
/** What a `/` opens a regex after, rather than divides: nothing, an operator, an opening bracket or a keyword. */
const BEFORE_REGEX = /^(?:|[(,=:[!&|?{};+\-*%<>~^]|return|typeof|case|yield|await|throw|void|delete|in|of)$/;
const CLOSES = { ")": "(", "]": "[", "}": "{" };

/**
 * The path-listing calls in JavaScript or TypeScript `source`: `{ line, strings, ok }` per argument list (the innermost bracket) that holds one of FLAGS as a
 * whole string, in either quote style or as a plain template. `ok` is whether the same list, not one nested in it or around it, also holds "-z". A flag that
 * stands in no `(…)` or `[…]` is never ok: nothing there shows which call it belongs to. Throws when the brackets do not pair up, because the scan has then
 * lost its place and its answer means nothing.
 */
function listingCalls(source) {
  const calls = [];
  const stack = [{ open: "", strings: [], flagAt: -1 }];
  let at = 0;
  let before = "";
  const take = (re) => {
    re.lastIndex = at;
    const text = re.exec(source)?.[0] ?? "";
    at += text.length;
    return text;
  };
  const string = (value, start) => {
    const top = stack.at(-1);
    top.strings.push(value);
    if (FLAGS.has(value) && top.flagAt < 0) top.flagAt = start;
    before = "string";
  };
  const open = (bracket) => stack.push({ open: bracket, strings: [], flagAt: -1 });
  const close = (bracket) => {
    const top = stack.pop();
    if (top.open !== bracket) throw new Error(`the scan lost its place at line ${lineOf(at)}`);
    if (top.flagAt >= 0) calls.push({ line: lineOf(top.flagAt), strings: top.strings, ok: /[([]/.test(top.open) && top.strings.includes("-z") });
  };
  const lineOf = (offset) => source.slice(0, offset).split("\n").length;
  // The text of a template up to its end or its next `${`; `whole` is the start of one that has had no `${` yet, which is a plain string.
  const template = (whole) => {
    const text = take(TEMPLATE_TEXT);
    if (source[at] === "`") {
      at += 1;
      if (whole === undefined) before = "string";
      else string(text, whole);
    } else {
      at += 2;
      open("${");
      before = "";
    }
  };
  while (at < source.length) {
    const start = at;
    if (source[at] === "/" && !/[/*]/.test(source[at + 1]) && BEFORE_REGEX.test(before) && take(REGEX)) {
      before = "regex";
      continue;
    }
    const token = take(TOKEN);
    if (/^(?:\s|\/\/|\/\*)/.test(token)) continue;
    if (token.length > 1 && /["']/.test(token[0])) string(token.slice(1, -1), start);
    else if (token === "`") template(start);
    else if (token === "}" && stack.at(-1).open === "${") {
      close("${");
      template();
    } else {
      if (/[([{]/.test(token)) open(token);
      else if (Object.hasOwn(CLOSES, token)) close(CLOSES[token]);
      before = token;
    }
  }
  close("");
  return calls;
}

const files = ["skills", "bin", "server/src"].flatMap((dir) =>
  fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((f) => `${dir}/${f.split(path.sep).join("/")}`)
    .filter((f) => /\.[cm]?[jt]s$/.test(f) && !/\.test\.\w+$/.test(f) && !f.split("/").some((part) => part === "test" || part === "node_modules")));
const found = files.flatMap((file) => {
  try {
    return listingCalls(fs.readFileSync(path.join(ROOT, file), "utf8")).map((call) => ({ file, ...call }));
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
});
const excepted = (call) => EXCEPTIONS.some((e) => e.file === call.file && call.strings.includes(e.holds));

test("the scan sees the scripts of all three folders and the calls in them", () => {
  for (const [dir, least] of [["skills/", 60], ["bin/", 3], ["server/src/", 30]]) {
    const seen = files.filter((f) => f.startsWith(dir)).length;
    assert.ok(seen >= least, `scanned only ${seen} files under ${dir}`);
  }
  assert.ok(found.length >= EXPECTED_CALLS, `found only ${found.length} calls that list paths`);
});

test("every git call that lists paths asks for them with -z", () => {
  const missing = found.filter((call) => !call.ok && !excepted(call)).map((call) => `${call.file}:${call.line}`);
  assert.deepEqual(missing, [], `add "-z" and split the output on "\\0": ${missing.join(", ")}`);
});

test("every exception still matches a call", () => {
  for (const { file, holds, why } of EXCEPTIONS) {
    assert.ok(found.some((c) => c.file === file && c.strings.includes(holds) && !c.ok), `${file} no longer needs its exception (${why})`);
  }
});

const oks = (source) => listingCalls(source).map((call) => call.ok);

test("the matcher reports a call without -z and accepts it with -z anywhere in its list", () => {
  const cases = [
    ['["diff", "--name-only", base]', ['["-z", "diff", "--name-only", base]', '["diff", "--name-only", "-z", base]', '["diff", "--name-only", base, "-z"]']],
    [
      'git(wt, "ls-tree", "--name-only", tip, "audits/")',
      ['git(wt, "ls-tree", "-z", "--name-only", tip, "audits/")', 'git(wt, "ls-tree", "--name-only", tip, "audits/", "-z")'],
    ],
    ["['log', '--name-only', '-n', String(N)]", ["['log', '-z', '--name-only', '-n', String(N)]", "['log', '--name-only', '-n', String(N), '-z']"]],
    ["run(root, [\n  'ls-files',\n  '--others',\n])", ["run(root, [\n  'ls-files',\n  '--others',\n  '-z',\n])"]],
    ["run(root, [`diff`, `--name-status`])", ["run(root, [`diff`, `--name-status`, `-z`])"]],
  ];
  for (const [bare, fixed] of cases) {
    assert.deepEqual(oks(bare), [false], bare);
    for (const source of fixed) assert.deepEqual(oks(source), [true], source);
  }
});

test("the matcher counts only a -z of the same list", () => {
  assert.deepEqual(oks('run(["diff", "--name-only", base]);\nrun(["status", "-z"]);'), [false], "another call on the next line");
  assert.deepEqual(oks('git(wt, "diff", "--name-only", pick("-z"))'), [false], "a nested call");
  assert.deepEqual(oks('git("-z", ["diff", "--name-only"])'), [false], "the list around it");
  assert.deepEqual(oks('["diff", "--name-only", /* "-z" */ base] // "-z"'), [false], "a comment");
  assert.deepEqual(oks('const flag = "--name-only"; const z = "-z";'), [false], "no list at all");
});

test("the matcher keeps its place past comments, templates and regex literals, and says so when it cannot", () => {
  const flagged = 'run(["ls-files"]);';
  const noises = ["// don't (", "/* it's [ */", "const re = /[\"'`(]\\/{3}/g;", "const t = `a ${b ? `(${c}` : \"}\"} (`;", "const q = (a + b) / 2; // ["];
  for (const noise of noises) {
    const calls = listingCalls(`${noise}\n${flagged}`);
    assert.deepEqual(calls.map((c) => [c.line, c.ok]), [[2, false]], noise);
  }
  assert.deepEqual(oks('// git(wt, "ls-files")\nconst s = "git ls-files --name-only";'), [], "a comment and a longer string are no call");
  assert.throws(() => listingCalls("run([1)"), /lost its place at line 1/);
  assert.throws(() => listingCalls("run(["), /lost its place/);
});
