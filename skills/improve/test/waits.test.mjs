// The driver's waits have one home, loop-context.mjs: it alone decides how long to wait, how a remote call is repeated and what counts as waited time. A limit
// measured with the wall clock also counts the hours a machine was suspended (#379), and a single long sleep oversleeps by them. This fails when such a wait
// comes back anywhere else, naming the file and the line.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOME = "skills/improve/loop-context.mjs";
const LOOP_ROUND = "skills/improve/loop-round.mjs";
const CLOCK = String.raw`(?:[\w$]+\.)*\bnow\(\)`;

/** `allowed`: per file, the code an exception is for and why it may stay. A line that breaks the rule is let through only when it holds that code. */
const RULES = [
  {
    what: "a time added to or compared with the wall clock",
    roots: ["skills/", "server/src/", "bin/"],
    pattern: new RegExp(String.raw`${CLOCK}\s*(?:[-+]|[<>]=?)|(?:[-+]|(?<!=)[<>]=?)\s*${CLOCK}`),
    use: "ctx.awake() for a limit, ctx.sleepUntil() for a time to wait for",
    allowed: {
      [LOOP_ROUND]: { "ended.resetsAt - now() > t.limitWaitMs": "a reset is a wall-clock time" },
      "skills/improve/loop-state.mjs": { "now() - Date.parse(loop.beat": "a heartbeat's age, corrected by the next beat" },
      "skills/audit/file-lock.mjs": {
        "Date.now() - fs.statSync(file).mtimeMs": "a lock file's age is meant to be wall time",
        "deadline = Date.now() + waitMs": "a 2 s lock wait: it tries once more after a wake, then reports busy",
        "Date.now() >= deadline": "the same 2 s wait",
      },
      "skills/audit/census.mjs": {
        "docsGitDeadline = Date.now()": "a git budget: past it, that run falls back to file times",
        "docsGitDeadline - Date.now()": "the same budget",
        "Date.now() - changedMs": "a file's age in days",
        "Date.now() - started": "a duration to print",
      },
      "skills/audit/git.mjs": { "performance.now() - started": "one git call's own time limit, within a budget of seconds" },
      "skills/audit/state-owner.mjs": { "Date.now() - process.uptime()": "this process's start time" },
      "server/src/coverage/gate.ts": {
        "end = now() + this.limits.deadlineMs": "a read past it answers busy, and the client asks again",
        "now() > end": "the same deadline",
      },
    },
  },
  {
    what: "a sleep of anything but one poll",
    roots: ["skills/", "server/src/", "bin/"],
    pattern: /\bsleep\((?!t\.pollMs\))/,
    use: "ctx.sleepUntil() for a time to wait for, sleep(t.pollMs) in a loop",
    allowed: {
      "skills/improve/process.mjs": { "sleep(REAP_POLL_MS)": "50 ms between looks at a dying session, counted by its own steps" },
      "skills/improve/loop-cli.mjs": { "sleep(step)": "the abandon wait, counted by its own steps" },
      "server/src/coverage/ingest.ts": { "sleep(delay)": "a test's pause between two inserts" },
    },
  },
  {
    what: "a remote call that nothing repeats",
    roots: ["skills/improve/"],
    pattern: /\b(?:runner|probe)\((?:"gh"|.*"(?:fetch|push|ls-remote)")/,
    use: "ctx.gh() or ctx.git(), which wait out an outage",
    allowed: {
      "skills/improve/loop-steps.mjs": { 'probe(repo, "fetch", "origin")': "pullDefault is best effort: the user's checkout only stays where it was" },
      "skills/improve/loop-cli.mjs": {
        'runner("gh", ["repo", "view"': "a loop being started: it refuses with a reason and loses no work",
        '"fetch", "origin", def]': "the same start",
      },
      "skills/improve/preflight.mjs": {
        'runner("gh", ["api", `repos/${slug}`]': "a check before the start, which refuses with a reason",
        'runner("gh", ["auth", "status"]': "the same checks",
      },
      "skills/improve/github.mjs": { 'runner("gh", ["api", p]': "the same checks" },
    },
  },
];

const SOURCE = /\.(?:mjs|js|ts)$/;
const files = ["skills", "server/src", "bin"].flatMap((root) =>
  fs.readdirSync(path.join(REPO, root), { recursive: true }).map((f) => `${root}/${f.split(path.sep).join("/")}`),
).filter((f) => SOURCE.test(f) && !/\.test\.\w+$/.test(f) && !f.split("/").some((part) => part === "test" || part === "node_modules"));

/** The code lines of `file` that `pattern` matches, as `{ line, code }`; a comment is prose. */
const hits = (file, pattern) =>
  fs.readFileSync(path.join(REPO, file), "utf8").split("\n")
    .map((code, i) => ({ line: i + 1, code: code.trim() }))
    .filter(({ code }) => !/^(?:\/\/|\/?\*)/.test(code) && pattern.test(code));

test("the scan sees the scripts of all three folders", () => {
  assert.ok(files.length > 100, `scanned only ${files.length} files`);
  for (const f of [HOME, "server/src/coverage/gate.ts", "bin/tailnet.js"]) assert.ok(files.includes(f), `${f} is not scanned`);
});

for (const { what, roots, pattern, use, allowed } of RULES) {
  test(`${what} is written only in ${HOME}`, () => {
    assert.ok(hits(HOME, pattern).length, `${HOME} no longer matches the pattern: the scan would pass by looking at nothing`);
    const found = files
      .filter((f) => f !== HOME && roots.some((root) => f.startsWith(root)))
      .flatMap((f) => hits(f, pattern).map((hit) => ({ ...hit, f, excuse: Object.keys(allowed[f] ?? {}).find((code) => hit.code.includes(code)) })));
    for (const [f, excuses] of Object.entries(allowed)) {
      for (const code of Object.keys(excuses)) {
        assert.ok(found.some((hit) => hit.f === f && hit.code.includes(code)), `${f} no longer needs its exception for \`${code}\``);
      }
    }
    const bad = found.filter((hit) => !hit.excuse).map((hit) => `${hit.f}:${hit.line}: ${hit.code}`);
    assert.deepEqual(bad, [], `${what}: use ${use}`);
  });
}
