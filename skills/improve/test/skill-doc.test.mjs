// Text guards on improve-round's SKILL.md and the specialists reference: the prose is the headless round session's program, so a script, field or rule
// it stops naming is a step the next round silently skips.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const IMPROVE = path.join(import.meta.dirname, "..");
const round = fs.readFileSync(path.join(IMPROVE, "..", "improve-round", "SKILL.md"), "utf8");
const specialists = fs.readFileSync(path.join(IMPROVE, "references", "specialists.md"), "utf8");

/** Whitespace runs collapsed to one space, since the prose wraps at 160 columns. */
const flat = (text) => text.replace(/\s+/g, " ");

/** The body of the level-2 section whose heading starts with `## <prefix>`, up to the next level-2 heading. */
function section(doc, prefix) {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${prefix}`));
  assert.ok(start >= 0, `no "## ${prefix}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

test("the frontmatter says the driver dispatches it, not a person", () => {
  const front = round.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(front, "SKILL.md has no frontmatter");
  assert.match(front[1], /^name: improve-round$/m);
  assert.match(flat(front[1]), /dispatched by `?\/improve`?'s driver/i);
  assert.match(flat(front[1]), /not typed/i);
});

test("it names decide.mjs, round.json and every round.json field", () => {
  for (const name of ["decide.mjs", "round.json", "round-<n>.json", "--reusable", "--prev", "--final"]) assert.ok(round.includes(name), `no ${name}`);
  for (const field of ["schema", "round", "run", "reused", "stop", "findings", "id", "severity", "outcome", "note", "choices", "checks", "command",
    "result", "tail", "prs", "audit", "fix", "title", "body"]) {
    assert.ok(round.includes(`\`${field}\``), `round.json field \`${field}\` is not named`);
  }
});

test("it names the four stop values the session writes, and step 2 says what to do for each that decide.mjs returns", () => {
  const field = section(round, "5.").split("\n").find((l) => l.startsWith("| `stop` |"));
  assert.ok(field, "round.json's field table has no `stop` row");
  for (const stop of ["reached", "provisional", "stalled", "needs-human"]) assert.ok(field.includes(`"${stop}"`), `the \`stop\` row does not name ${stop}`);
  // The row, not just the word: the value alone also stands in the field table.
  for (const stop of ["reached", "provisional", "stalled"]) {
    const row = section(round, "2.").split("\n").find((l) => l.startsWith(`| \`"${stop}"\` |`));
    assert.ok(row, `step 2's stop table has no "${stop}" row`);
    assert.ok(row.includes(`\`stop\` \`"${stop}"\``), `the "${stop}" row does not say to write it`);
  }
});

test("step 1 audits with --trusted; the session never pushes, opens a PR or merges", () => {
  const s = flat(round);
  assert.ok(s.includes("/audit deep <dim>"), "no /audit deep <dim>");
  assert.ok(s.includes("--trusted"), "no --trusted");
  assert.match(s, /never push/i);
  assert.match(s, /never [^.]*open a PR/i);
  assert.match(s, /never [^.]*merge/i);
});

test("step 1 answers every question /audit can raise in a deep run: no backlog filing, monorepo `all`, no seed, no fresh run", () => {
  const answers = section(round, "1. Audit").split("\n");
  /** The row's answer cell alone: the question beside it often holds the word an assertion looks for. */
  const answer = (start) => {
    const line = answers.find((l) => l.startsWith(`| ${start}`));
    assert.ok(line, `step 1's answer table has no row for ${start}`);
    return line.split("|")[2].trim();
  };
  assert.match(answer("Promote these to the backlog?"), /file nothing/i);
  assert.match(answer("Behind the remote"), /^Audit this commit anyway/);
  assert.match(answer("Monorepo"), /`all`/);
  assert.match(answer("Trust"), /--trusted/);
  assert.match(answer("Seed the coverage ledger"), /^No\b/);
  assert.match(answer("Resume"), /^Resume\b.*never ask for a fresh run/);
  assert.match(flat(section(round, "1. Audit")), /any other question[^.]*nothing outside `audits\/`/i);
});

test("specialists' docs section answers docs-sync's questions: merge style is squash, no bootstrap", () => {
  const docs = flat(section(specialists, "docs"));
  assert.match(docs, /merge style[^.]*squash/i);
  // The rule itself, not just the word: the section names "bootstrap" in several sentences.
  assert.match(docs, /Never bootstrap: a repo without a plan is a skip/);
});

test("the fix rules: a Critical is skipped: needs a person, references/dimensions.md is skipped: needs a spec, audits/ is never touched", () => {
  const s = flat(round);
  assert.ok(s.includes("skipped: needs a person"));
  const spec = s.indexOf("`references/dimensions.md`");
  assert.ok(spec >= 0, "no `references/dimensions.md`");
  const rule = s.slice(spec, s.indexOf(". ", s.indexOf("skipped: needs a spec", spec)));
  assert.ok(rule.length < 300 && rule.includes("skipped: needs a spec"), "references/dimensions.md and skipped: needs a spec are not one rule");
  assert.match(s, /never (edit|touch)[^.]*`audits\/`/i);
});

test("decide's failed stop: round.json with stop null, no findings, and the reason as the one choices entry", () => {
  const passage = round.split("\n").find((l) => l.startsWith('| `"failed"` |'));
  assert.ok(passage, 'step 2\'s stop table has no `"failed"` row');
  assert.ok(passage.includes('"stop": null') || passage.includes("`stop: null`"), "failed handling does not write stop null");
  assert.ok(passage.includes("reason"), "failed handling does not carry decide's reason");
  assert.ok(passage.includes("choices"), "failed handling does not put the reason in choices");
});

test("a ci-fix section names ci-fix-r<n>.json and the log", () => {
  const s = flat(section(round, "CI-fix"));
  assert.ok(s.includes("ci-fix-r<n>.json"));
  assert.ok(s.includes("log <logFile>"));
  assert.match(s, /audits\//);
});

test("a resolve section documents the invocation and resolve-r<n>.json, and never edits audits/ or re-fixes findings", () => {
  const s = flat(section(round, "Resolve"));
  assert.ok(s.includes("/improve-round <dim> resolve round <n> loop <loopDir>"));
  assert.ok(s.includes("resolve-r<n>.json"));
  assert.match(s, /never edits? `audits\/`/i);
  assert.match(s, /never re-fix(es)? (the )?findings/i);
  assert.ok(flat(round).includes("/improve-round <dim> resolve round <n> loop <loopDir>"), "the invocation block lists it");
});

test("specialists.md has a ## docs section with exactly the four headings", () => {
  const docs = section(specialists, "docs");
  const headings = docs.split("\n").filter((l) => /^#{3,} /.test(l)).map((l) => l.replace(/^#+ /, "").trim());
  assert.deepEqual(headings, ["Skill", "Fix step", "Guardrails", "Done check"]);
  assert.match(flat(docs), /docs-sync/);
});

test("specialists.md has a ## tests section with exactly the four headings", () => {
  const tests = section(specialists, "tests");
  const headings = tests.split("\n").filter((l) => /^#{3,} /.test(l)).map((l) => l.replace(/^#+ /, "").trim());
  assert.deepEqual(headings, ["Skill", "Fix step", "Guardrails", "Done check"]);
  assert.match(flat(tests), /tests-sync/);
});

test("the tests section pins its constants and notes", () => {
  const tests = flat(section(specialists, "tests"));
  for (const needle of ["--limit 3", "50 minutes", "session-r<n>.start", "guard --round", "needs-human", ".tests-sync/plan.json", "combined diff",
    "suite red at base: <names>", "batch limit", "time budget", "raised lines <a>→<b>%, branches <c>→<d>%; still below", "needs a person: outside test files",
    "needs a person: plan exclude", "reverted: suite <name> red",
    "product bug, see choices"]) {
    assert.ok(tests.includes(needle), `missing: ${needle}`);
  }
  assert.match(tests, /never[^.]*\.tests-sync\/snapshot\.json/i);
});

test("the tests section's red-base rule skips every finding and writes nothing; still-below is skipped, not addressed", () => {
  const tests = flat(section(specialists, "tests"));
  assert.match(tests, /red at base[^]*nothing is written[^]*every `tests` finding[^]*`skipped`[^]*`choices`[^]*needs-human/i);
  assert.doesNotMatch(tests, /other findings still go to the generic fixer/);
  assert.match(tests, /`skipped`, note `raised lines <a>→<b>%, branches <c>→<d>%; still below`/);
  assert.doesNotMatch(tests, /`addressed`, note `raised lines/);
  assert.match(tests, /raised files but closed none[^.]*needs-human/i);
});

// The improve skill: what a person types, and what the skill does with the driver's exit codes.
const improve = fs.readFileSync(path.join(IMPROVE, "SKILL.md"), "utf8");

test("improve's frontmatter triggers on /improve and the sentence forms", () => {
  const front = improve.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(front, "SKILL.md has no frontmatter");
  assert.match(front[1], /^name: improve$/m);
  assert.match(flat(front[1]), /improve the tests grade/);
  assert.match(flat(front[1]), /get docs to A/);
});

test("improve documents §4's invocation table verbatim", () => {
  const s = flat(improve);
  for (const cell of ["`/improve tests`", "`/improve docs to B` · `/improve docs to 85`", "`/improve security max 2`", "target 100, at most 3 fix rounds",
    "At most 2 fix rounds (allowed 1–5)", "`F` is 0, always reached, so rejected"]) assert.ok(s.includes(cell), `invocation table lacks ${cell}`);
});

test("improve starts with loop.mjs start, reports status, never waits, and asks about a dead loop", () => {
  const s = flat(improve);
  assert.ok(s.includes("loop.mjs start --repo"));
  assert.ok(s.includes("loop.mjs status --repo"));
  assert.ok(s.includes("loop.mjs resume --loop") && s.includes("loop.mjs abandon --loop"));
  assert.match(s, /never wait/i);
  assert.match(s, /never push, open a PR, merge/i);
  assert.match(s, /AskUserQuestion/);
  assert.match(s, /resume of a dead loop is asked interactively/i);
  assert.match(s, /\| 3 \|/);
});

test("improve's Measure steps: the three subcommands in order, --trace <launchId>, the monorepo pre-answer, the PR title; improve-round passes --no-trace", () => {
  const s = flat(section(improve, "Measure"));
  const at = ["loop.mjs measure-preflight", "loop.mjs measure-id", "/audit <the Measure words> --trusted --trace <launchId>", "measure.json", "loop.mjs measure --repo"].map((w) => {
    const i = s.indexOf(w);
    assert.ok(i >= 0, `no ${w}`);
    return i;
  });
  assert.deepEqual([...at].sort((a, b) => a - b), at, "the Measure steps are out of order");
  assert.match(s, /monorepo workspace question[^.]*`all`/);
  assert.ok(s.includes("docs: add the <day> audit report"));
  assert.ok(s.includes(".github/pull_request_template.md"));
  assert.match(s, /Desktop only[^.]*waits for the owner's go before step 2/);
  assert.match(flat(round), /\/audit deep <dim> --no-trace/);
});

test("improve documents parallel loops and the hand-merge reconcile command for an opened Measure", () => {
  const s = flat(improve);
  assert.ok(s.includes('node "$CLAUDE_SKILL_DIR/../audit/reconcile-land.mjs" --repo . --record'));
  assert.match(s, /disjoint dimensions/);
});

test("step 0 writes the session clock", () => {
  const s = section(round, "0. Start");
  assert.ok(s.includes("session-r<n>.start"), "no session-r<n>.start");
  assert.ok(s.includes("date -u +%s"), "no date -u +%s");
});

test("step 1 measures fresh for tests with a plan", () => {
  const s = flat(section(round, "1. Audit"));
  for (const word of [".tests-sync/plan.json", "coverage-r<n>.json", "measure --json", "--tests-coverage", "timeout", "600000", "took over 10 min"]) {
    assert.ok(s.includes(word), `step 1 does not name ${word}`);
  }
  assert.match(s, /`--reusable` check (below )?is skipped/);
});

test("a resumed round measures at the base in step 3", () => {
  const paras = section(round, "3. Fix").split(/\n\n/).map(flat);
  assert.ok(paras.some((p) => p.includes("resume-audit") && p.includes("coverage-r<n>.json")), "no step 3 paragraph names both");
});

test("the round never stamps tests", () => {
  const piece = flat(round).split(". ").find((p) => /never/i.test(p) && p.includes(".tests-sync/snapshot.json"));
  assert.ok(piece, "no sentence says the round never writes .tests-sync/snapshot.json");
});

test("a repo without a plan keeps today's round", () => {
  assert.match(flat(section(round, "1. Audit")), /Without `\.tests-sync\/plan\.json`[^.]*unchanged/);
});

test("PR 3 has landed", () => {
  const tools = path.join(IMPROVE, "..", "tests-sync");
  assert.ok(fs.existsSync(path.join(tools, "tools", "worklist.mjs")), "no worklist.mjs");
  assert.ok(fs.existsSync(path.join(tools, "tools", "fix.mjs")), "no fix.mjs");
  assert.match(fs.readFileSync(path.join(tools, "SKILL.md"), "utf8"), /^#+ .*Unattended/m);
});

test("measure measures tests fresh", () => {
  const s = flat(section(improve, "Measure"));
  for (const word of ["coverage.json", "measure --json", "--tests-coverage", "600000", "graded from the stamp", ".tests-sync/plan.json"]) {
    assert.ok(s.includes(word), `the Measure section does not name ${word}`);
  }
  assert.match(s, /no dimension[^.]*(counts?|as) (as )?including `?tests`?/i);
});

test("the tests fix step never gates the round on an addressed finding, only the loop", () => {
  const tests = flat(section(specialists, "tests"));
  assert.doesNotMatch(tests, /only when at least one finding is `addressed`/i);
  assert.match(tests, /the round always goes on to the judgment findings[^.]*step 4/i);
  assert.match(tests, /the loop goes on only when one finding is `addressed`/i);
  assert.match(tests, /no `tests-sync:` keys[^.]*judgment findings/i);
  assert.match(tests, /Each ends `addressed`, or `skipped` with the reason/);
});

test("the tests-with-a-plan audit goes on to the same post-audit Then steps", () => {
  const block = flat(round.slice(round.indexOf("**Tests with a plan.**"), round.indexOf("Otherwise first ask")));
  assert.match(block, /go on to the \*Then\* steps below[^.]*only `audits\/` changed[^.]*`switch -C[^.]*-audit`[^.]*commit/i);
});

test("improve's SKILL.md names the prune and what keeps a worktree", () => {
  const improve = flat(fs.readFileSync(path.join(IMPROVE, "SKILL.md"), "utf8"));
  assert.match(improve, /loop\.mjs prune/);
  assert.match(improve, /worktree stays until/);
});

test("specialists.md has a ## dependencies section with exactly the four headings", () => {
  const deps = section(specialists, "dependencies");
  const headings = deps.split("\n").filter((l) => /^#{3,} /.test(l)).map((l) => l.replace(/^#+ /, "").trim());
  assert.deepEqual(headings, ["Skill", "Fix step", "Guardrails", "Done check"]);
});

test("the dependencies section pins its fix order, the majors rule, the ignore rule and the done check", () => {
  const deps = flat(section(specialists, "dependencies"));
  const order = ["inside the declared range", "lowest version that is patched and not deprecated", "override in `pnpm-workspace.yaml`", "no such version"];
  const at = order.map((needle) => deps.toLowerCase().indexOf(needle.toLowerCase()));
  assert.ok(at.every((i) => i >= 0), `missing: ${order.filter((_, i) => at[i] < 0).join(", ")}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(deps, /`deps-behind`[^]*minor and patch[^]*major[^]*person/i);
  assert.match(deps, /`addressed` when[^.]*at least one[^.]*`skipped`/i);
  assert.match(deps, /Never[^.]*`ignoreGhsas`/);
  assert.match(deps, /Critical[^.]*person/i);
  assert.ok(deps.includes("pnpm install --frozen-lockfile"));
  assert.match(deps, /dependencies\.mjs[^]*new state directory/i);
  assert.match(deps, /could not check[^]*without `?round\.json/i);
  assert.match(deps.slice(deps.indexOf("Done check")), /`timeout` of 300000/);
});

test("step 1 trusts both scripts, and a dependency check that could not run ends the round without round.json, naming the cause", () => {
  const audit = section(round, "1. Audit");
  const trust = audit.split("\n").find((l) => l.startsWith("| Trust"));
  assert.ok(trust.includes("census.mjs") && trust.includes("dependencies.mjs"), "the trust row does not name both scripts");
  assert.match(flat(audit), /`not checked: <cause>`[^.]*end without round\.json[^.]*cause/i);
});

test("specialists' tests section keeps tests-stamp out of the worklist and skips it, not as a judgment finding", () => {
  const tests = flat(section(specialists, "tests"));
  assert.match(tests, /`tests-stamp`[^.]*not passed to `worklist --findings`/);
  assert.ok(tests.includes("a stamp, not a file: the next fresh measure settles it"));
  assert.match(tests, /no `tests-sync:` key and is not `tests-stamp`/);
});
