// Text guards on SKILL.md and its step files: the prose is the orchestrator's program, so a CLI it stops naming is a step the next run silently skips.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { runCensus } from "../census.mjs";
import { DIMENSIONS } from "../dimensions.mjs";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REFERENCES = path.join(SKILL_DIR, "references");
const doc = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
const stepFile = (name) => fs.readFileSync(path.join(REFERENCES, name), "utf8");
// dimensions.md is the auditors' contract, not a step of the orchestrator's program.
const STEP_FILES = fs.readdirSync(REFERENCES).filter((n) => n.endsWith(".md") && n !== "dimensions.md").sort();
/** The whole program: SKILL.md plus every step file. A check that some text is absent runs on this, or it guards only half the prose. */
const program = [doc, ...STEP_FILES.map(stepFile)].join("\n");

/** The step file that holds a section's text; SKILL.md keeps only a stub under the same heading. Every other section is in SKILL.md itself. */
const OWNER = { "4.": "merge.md", "5.": "merge.md", "6.": "report.md", "7.": "report.md" };

/** The body of `text`'s level-2 section whose heading starts with `## <prefix>`, up to the next level-2 heading. */
function sectionOf(text, prefix, name) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${prefix}`));
  assert.ok(start >= 0, `${name} has no "## ${prefix}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/** The section's text, from the file that owns it. */
function section(prefix) {
  const owner = OWNER[prefix.slice(0, 2)];
  return owner ? sectionOf(stepFile(owner), prefix, owner) : sectionOf(doc, prefix, "SKILL.md");
}

const squash = (text) => text.replace(/\s+/g, " ");

// ---- the split: SKILL.md survives a compaction, the step files hold the rest ----

test("SKILL.md fits what Claude Code re-attaches after a compaction", () => {
  const body = doc.replace(/^---\n[\s\S]*?\n---\n/, "");
  assert.ok(
    body.length <= 57_000,
    `SKILL.md is ${body.length} characters without its frontmatter; the limit is 57000. After a compaction Claude Code re-attaches only the first 60,000 ` +
      "characters of a skill, so the steps past the cut are lost. Move a block to references/; do not raise the limit and do not shorten a rule to fit.",
  );
});

test("SKILL.md points at every file in references/, and at no file that is not there", () => {
  const named = new Set([...doc.matchAll(/references\/([\w-]+\.md)/g)].map((m) => m[1]));
  assert.deepEqual([...named].sort(), fs.readdirSync(REFERENCES).filter((n) => n.endsWith(".md")).sort());
});

test("steps 4 to 7 are stubs in SKILL.md that point at their step file and carry none of its commands", () => {
  for (const [prefix, file] of Object.entries(OWNER)) {
    assert.ok(sectionOf(doc, prefix, "SKILL.md").includes(`$CLAUDE_SKILL_DIR/references/${file}`), `§${prefix} does not point at ${file}`);
  }
  for (const command of ['grade.mjs" --state', 'runjson.mjs" --state', 'render-report.mjs" <', 'report-path.mjs" <', 'census-findings.mjs" merge']) {
    assert.ok(!doc.includes(command), `SKILL.md still carries ${command}`);
  }
});

test("the Step files section says to read a step's file again after a compaction", () => {
  const s = squash(sectionOf(doc, "Step files", "SKILL.md"));
  assert.match(s, /after a compaction/i);
  assert.match(s, /read that file again/);
});

test("a step file's text was moved, not copied: no long line is in both SKILL.md and a step file", () => {
  const long = (text) => text.split("\n").filter((l) => l.length >= 80);
  const kept = new Set(long(doc));
  for (const name of STEP_FILES) assert.deepEqual(long(stepFile(name)).filter((l) => kept.has(l)), [], `${name} repeats a line of SKILL.md`);
});

test("SKILL.md names every script and $STATE file the incremental run depends on", () => {
  for (const name of [
    "scope.mjs", "record.mjs", "reconcile.mjs", "grade.mjs", "runjson.mjs", "render-report.mjs", "report-path.mjs", "merge-ledger.mjs", "reconcile-land.mjs", "seed-ledger.mjs",
    "register.mjs",
    "agents.json", "findings.json", "census-findings.mjs", "census-findings.json",
  ]) {
    assert.ok(program.includes(name), `the skill does not mention ${name}`);
  }
  assert.match(program, /checkpoint\.mjs[^\n]*--spans/, "checkpoint.mjs is never called with --spans");
});

test("SKILL.md runs each script of the incremental run as a command, in the step that owns it", () => {
  // Prose names most of these scripts too, so only the command itself proves the step is still there.
  for (const [step, command] of [
    ["2.", 'scope.mjs" <manifest repo> --state "$STATE" --tier '],
    ["3.", 'census-findings.mjs" file --state "$STATE"'],
    ["3.", 'prior-report.mjs" --repo <repo-path> '],
    ["3.", 'reconcile.mjs" --state "$STATE" --prior '],
    ["4.", 'census-findings.mjs" merge --state "$STATE" --prior '],
    ["5.", 'grade.mjs" --state "$STATE"'],
    ["6.", 'report-path.mjs" <repo>'],
    ["6.", 'record.mjs" <repo> --state "$STATE" --dry-run'],
    ["6.", 'runjson.mjs" --state "$STATE" --out '],
    ["6.", 'render-report.mjs" <the .json path> --out '],
  ]) {
    assert.ok(section(step).includes(`node "$CLAUDE_SKILL_DIR/${command}`), `§${step} does not run ${command}`);
  }
});

test("Invocation parses a bare `full` token", () => {
  assert.match(section("Invocation"), /`full`/);
});

test("§6 lists a ## Coverage section and §7 checks it", () => {
  assert.match(section("6."), /## Coverage/);
  assert.match(section("7."), /Coverage/);
});

test("§5 states the score formula, the six bands, the overall cap and never grading by hand; the skill has no E or bump", () => {
  const s = flat("5.");
  assert.ok(s.includes("1000 / (10 + penalty)"), "§5 lost the score formula");
  assert.match(s, /10·Critical \+ 3·Important \+ Minors per 10 KLOC/);
  for (const band of ["90–100", "75–89", "60–74", "45–59", "30–44", "0–29"]) assert.ok(s.includes(band), `§5 lost the band ${band}`);
  assert.match(s, /min\( round\(mean of the scores of the dimensions that ran\), lowest of those scores \+ 15 \)/);
  assert.match(s, /[Nn]ever grade by hand/);
  assert.ok(s.includes("grade.mjs"));
  assert.ok(!program.includes("there is no E"));
  assert.doesNotMatch(program, /bump/i);
  assert.doesNotMatch(program, /DENSITY_THRESHOLDS|severity ladder|1·Minor/);
});

test("the report strings the renderer emits are documented", () => {
  assert.ok(program.includes("not re-checked — file unchanged"));
  assert.ok(program.includes("changed, not read"));
  for (const text of ["Minor (census-verified)", "not re-checked — docs-sync unavailable", "left docs scope (docs-sync plan)", "docs-sync plan removed",
    "no planned docs in", "not re-checked — tests-sync unavailable", "tests-sync plan removed", "tests-sync: verified covered",
    "tests-sync: no longer in scope", "--tests-coverage",
    "tests-stamp", "standsFor", "tests-sync: every source file measured", "tests-sync: remaining files have their own findings",
    "not re-checked — coverage is not current"]) {
    assert.ok(program.includes(text), `the skill does not mention ${text}`);
  }
});

test("step 3b routes keyed priors to the census script and out-of-plan docs priors to left-scope", () => {
  const start = doc.indexOf("### 3b. Prior report");
  assert.ok(start >= 0, "SKILL.md has no ### 3b. Prior report heading");
  const end = doc.indexOf("\n### ", start + 1);
  const step = doc.slice(start, end < 0 ? undefined : end);
  assert.ok(step.includes("| `census` |"), "step 3b has no census route row");
  assert.ok(step.includes("| `left-scope` |"), "step 3b has no left-scope route row");
});

test("references/dimensions.md matches its pinned hash — it changes only with a spec", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"))).digest("hex");
  assert.equal(sha, "1ffb2cb1f8b2fa8bd948253f9128c8def3f3a9487f5284471396e37659744b23");
});

test("dimensions.md's tests section names the coverage fields only with a tests-sync plan", () => {
  const dims = fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"), "utf8");
  const start = dims.indexOf("\n## tests\n");
  assert.ok(start >= 0, "dimensions.md has no ## tests section");
  const end = dims.indexOf("\n## ", start + 1);
  const tests = dims.slice(start, end < 0 ? undefined : end);
  assert.ok(tests.includes("`tests.plan`"), "the tests section does not name tests.plan");
  assert.ok(tests.includes("`tests.coverage`"), "the tests section does not name tests.coverage");
  assert.ok(tests.includes("**covered but unchecked**"), "the tests section has no covered-but-unchecked item");
});

// How a line is taken apart at its pipes is settle.mjs's, tested in settle.test.mjs ("parsing: …").
test("§3b's splice escapes the claim's pipes", () => {
  assert.ok(flat("3.").includes("write each `|` in the stored claim as `\\|`"), "§3b's splice does not escape the claim's pipes");
});

test("§2 skips an unnamed deep dimension whose census scope is empty, so nothing grades it from zero findings", () => {
  const recon = section("2.");
  assert.match(recon, /no files in census scope/);
  assert.match(recon, /`architecture`, `bugs` and `security` included/);
});

test("every security keyword the census greps is named in the auditors' contract and in §1's census table", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-skill-doc-"));
  fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\n");
  const keys = Object.keys(runCensus(dir).security.grepHits);
  assert.ok(keys.length >= 12, `the census greps ${keys.length} keywords`);
  const contract = sectionOf(stepFile("dimensions.md"), "security", "dimensions.md");
  const table = section("1.");
  for (const key of keys) {
    assert.ok(contract.includes(`\`${key}\``), `dimensions.md's security section does not name ${key}`);
    assert.ok(table.includes(`\`${key}\``), `SKILL.md §1 does not name ${key}`);
  }
});

test("§3 and the auditor's rules call no dimension but db a grep dimension", () => {
  const auditor = fs.readFileSync(path.join(SKILL_DIR, "..", "..", "agents", "auditor.md"), "utf8");
  for (const [name, text] of [["SKILL.md §3", section("3.")], ["agents/auditor.md", auditor]]) {
    const sentences = squash(text).split(/(?<=\.\**) /).filter((s) => /grep dimension/i.test(s));
    assert.ok(sentences.length > 0, `${name} no longer states the grep rule`);
    for (const s of sentences) assert.doesNotMatch(s, /runtime|security/, name);
  }
});

test("§2 leaves runtime of a frontend-only repo to a deep run, with a reason that keeps its last measured score", () => {
  assert.ok(section("2.").includes("`not checked: runtime in a frontend-only repo needs a deep run`"));
});

/** `section(prefix)` with whitespace runs collapsed to one space, since the prose wraps at 160 columns. */
const flat = (prefix) => squash(section(prefix));

test("§6 registers the repo after the ledger", () => {
  const s = flat("6. Write the report");
  const register = 'node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>';
  // Up to the closing backtick: step 2's `--dry-run` form of the command writes no ledger.
  const ledger = s.lastIndexOf('record.mjs" <repo> --state "$STATE"`');
  assert.ok(ledger >= 0, "§6 lost the ledger command");
  assert.ok(s.includes(register), "§6 does not run register.mjs");
  assert.ok(s.indexOf(register) > ledger, "register.mjs is not after the ledger command");
});

test("§0's finished-run resume runs ledger and registration, and its ordinals name those commands in §6's list", () => {
  const resume = squash(stepFile("resume.md"));
  for (const text of ["run the ledger and registration commands (step 6's fifth and sixth;", "close the trace (its seventh)",
    "step 6's fifth command). Re-run only that command, `node \"$CLAUDE_SKILL_DIR/record.mjs\" <repo> --state \"$STATE\"`"]) {
    assert.ok(resume.includes(text), text);
  }
  const steps = section("6. Write the report").split(/^(?=\d+\. )/m).slice(1);
  assert.deepEqual(steps.map((s) => parseInt(s, 10)), steps.map((_, i) => i + 1), "§6's commands are not numbered 1, 2, 3, …");
  const [fifth, sixth, seventh] = steps.slice(4, 7);
  assert.match(fifth, /^5\. \*\*The ledger:\*\* `node "\$CLAUDE_SKILL_DIR\/record\.mjs" <repo> --state "\$STATE"`/);
  assert.match(sixth, /^6\. \*\*Register the repo with the board:\*\* `node "\$CLAUDE_SKILL_DIR\/register\.mjs" /);
  assert.match(seventh, /^7\. \*\*Close the trace\*\*[\s\S]*`node "\$CLAUDE_SKILL_DIR\/trace\.mjs" end /);
});

test("§6 names the registry as the one write outside the repo", () => {
  assert.ok(flat("6. Write the report").includes("plus the board's registry entry in `~/.audit-manager/`"));
});

test("skills/docs-sync ships and names no path under ~/.claude/skills", () => {
  const docsSync = path.join(SKILL_DIR, "..", "docs-sync");
  assert.ok(fs.existsSync(path.join(docsSync, "SKILL.md")), "skills/docs-sync/SKILL.md is missing");
  assert.ok(fs.existsSync(path.join(docsSync, "tools", "provenance.mjs")), "skills/docs-sync/tools/provenance.mjs is missing");
  const stale = fs
    .readdirSync(docsSync, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => fs.readFileSync(f, "utf8").includes(".claude/skills/docs-sync"));
  assert.deepEqual(stale, [], "a shipped file still names the skill by its old user-level path");
});

test("step 3 invokes dispatch.mjs with prior and census filing options and §0 resumes from saved inputs", () => {
  const step = section("3.");
  assert.ok(step.includes('node "$CLAUDE_SKILL_DIR/dispatch.mjs" --state "$STATE" [--prior <same path as reconcile.mjs>] [--census-filed tests]'));
  assert.ok(step.includes("EXCERPT_FIELDS"));
  assert.doesNotMatch(program, /with a short script|Dimension \| Census excerpt =/);
  const resume = stepFile("resume.md");
  for (const input of ["conventions.md", "lists/", "dispatch.mjs"]) assert.ok(resume.includes(input), input);
  assert.doesNotMatch(program, /delete them and re-plan/);
});

test("the docs auditor's never-report-sync-state rule applies only with a docs-sync plan", () => {
  const dims = fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"), "utf8").split("\n");
  const bullet = dims.find((l) => /never report a doc's sync state/i.test(l));
  assert.ok(bullet, "dimensions.md lost the never-report-sync-state bullet");
  assert.ok(bullet.startsWith("- With a docs-sync plan"), "the bullet is not scoped to repos with a docs-sync plan");
});

test("the typed-audit trace: both internal words and the start, beat and end calls are documented", () => {
  assert.ok(section("Invocation").includes("`--no-trace`") && section("Invocation").includes("`--trace <launchId>`"));
  const step0 = section("0.");
  assert.match(step0, /trace\.mjs" start --repo/);
  assert.match(step0, /trace\.mjs" beat --launch/);
  assert.match(step0, /trace\.mjs end --launch "\$TRACE" --outcome failed/);
  assert.match(section("6."), /trace\.mjs" end --launch "\$TRACE" --outcome done --scored/);
  assert.match(section("3."), /beat the trace/);
});

// #170: the run state lives under the audit-manager home, never the shared /tmp, where another local user could create the directory first and plant
// symlinks or dispatch files. These run step 0's own block, so the doc cannot drift from what is tested.
function stateBlock() {
  const lines = section("0. Run state").split("\n");
  const start = lines.findIndex((l) => l.startsWith("    STATE="));
  assert.ok(start >= 0, "§0 has no indented STATE= block");
  const block = [];
  for (let i = start; i < lines.length && lines[i].startsWith("    "); i++) block.push(lines[i].slice(4));
  return block.join("\n").replaceAll("<abs-path-the-user-named>", "/home/a/proj");
}

function runStateBlock(env) {
  const base = { PATH: process.env.PATH };
  return spawnSync("bash", ["-c", `${stateBlock()}\nrc=$?\nprintf '%s' "$STATE"\nexit $rc`], { env: { ...base, ...env }, encoding: "utf8" });
}

test("§0's block creates the state dir under ~/.audit-manager with mode 0700 when AM_HOME is unset", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-home-"));
  const r = runStateBlock({ HOME: home });
  assert.equal(r.status, 0, r.stderr);
  const dir = path.join(home, ".audit-manager", "audit-state", "home-a-proj");
  assert.equal(r.stdout, dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("§0's block honours an AM_HOME with a space in it and creates nothing under HOME", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-home-"));
  const amHome = fs.mkdtempSync(path.join(os.tmpdir(), "am home "));
  const r = runStateBlock({ HOME: home, AM_HOME: amHome });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(path.join(amHome, "audit-state", "home-a-proj")).isDirectory());
  assert.deepEqual(fs.readdirSync(home), []);
});

test("§0's block run twice keeps the state, so a resume finds its manifest", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-home-"));
  const first = runStateBlock({ HOME: home });
  assert.equal(first.status, 0, first.stderr);
  const manifest = path.join(first.stdout, "manifest.json");
  fs.writeFileSync(manifest, '{"tier":"quick"}');
  const second = runStateBlock({ HOME: home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(manifest, "utf8"), '{"tier":"quick"}');
});

test("§0's block fails when AM_HOME names a regular file", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-home-"));
  const file = path.join(home, "not-a-dir");
  fs.writeFileSync(file, "");
  assert.notEqual(runStateBlock({ HOME: home, AM_HOME: file }).status, 0);
});

test("SKILL.md keeps no run state under /tmp/audit-state, and §7's rm -rf guard names audit-state/", () => {
  assert.ok(!program.includes("/tmp/audit-state"));
  const guard = section("7.").split("\n").find((l) => l.includes('rm -rf "$STATE"'));
  assert.ok(guard, "§7 lost its rm -rf of the run state");
  assert.match(guard, /audit-state\//);
});

test("§3's agent-type paragraph prefers audit-manager:auditor, then Explore, then general-purpose", () => {
  const para = section("3.").split("\n\n").find((p) => p.startsWith("**Agent type:"));
  assert.ok(para, "§3 lost its Agent type paragraph");
  const at = ["audit-manager:auditor", "Explore", "general-purpose"].map((s) => para.indexOf(s));
  assert.ok(at.every((i) => i >= 0), "a type is missing");
  assert.ok(at[0] < at[1] && at[1] < at[2]);
});

test("§3 tells a deep shard to stop at its reading budget; §4 and §1 keep Explore", () => {
  assert.ok(section("3.").includes("When your reading budget runs out first, stop there: files you did not reach are picked up by a later run."));
  assert.ok(section("4.").includes("`Explore` again"));
  assert.ok(stepFile("census-fallback.md").includes("**one** `Explore` agent"));
});

test("dispatch tags backfill and carries deferred priors with the budget explanation", () => {
  for (const text of ["[backfill]", "carried-deferred", "not re-checked — over this run's read budget", "<D> more files"]) {
    assert.ok(program.includes(text), text);
  }
});

test("versionless markdown priors respect deferral and deferred paths survive state cleanup", () => {
  assert.doesNotMatch(program, /every one of its findings goes to its auditor/);
  assert.match(program, /runjson\.mjs` appends deferred paths/);
});

test("§3c, §4 and the usage-limit stop record every attempt with attempt.mjs, and checkpoint.mjs is given --state", () => {
  assert.match(program, /checkpoint\.mjs[^\n]*--state "\$STATE"/);
  const calls = program.split("\n").filter((l) => l.includes("attempt.mjs"));
  assert.ok(calls.length >= 3, "attempt.mjs is named for a skeptic, a limit-stopped attempt and a manual reply");
  assert.ok(program.includes("--role skeptic") && program.includes("--role auditor"));
  // Every fenced Bash block that uses "$TOKEN" starts with the claim line, as its first command.
  assert.match(program, /every Bash call that uses `"\$TOKEN"`[\s\S]*?starts with that same claim line/);
  assert.match(program, /TOKEN=\$\(node "\$CLAUDE_SKILL_DIR\/state-owner\.mjs" claim --state "\$STATE" --invoked-at/);
});

test("every attempt.mjs call in the skill names the manifest repo, so a package audit files its reads under the right root", () => {
  const calls = program.split("\n").filter((l) => l.includes("attempt.mjs\" --state"));
  assert.equal(calls.length, 4);
  for (const l of calls) assert.ok(l.includes("--repo <manifest repo>"), l);
});

test("step 0's differing-scope row gives cleanup's unpublished refusal a branch: finish the old run, never a fresh one or rm -rf", () => {
  const row = doc.split("\n").find((l) => l.startsWith("| any of the four differs"));
  assert.ok(row);
  assert.match(row, /refuses with `unpublished`/);
  assert.match(row, /record\.mjs/);
  assert.match(row, /evidence\.mjs" abandon --state "\$STATE" --token "\$TOKEN"/);
  assert.match(row, /never `rm -rf`/);
});

test("step 6's early end-the-run exits release the destination", () => {
  assert.match(program, /end the run there, after `state-owner\.mjs release --state "\$STATE" --token "\$TOKEN" --destination <package>`/);
  assert.ok(program.includes("run step 8's release, and end the run there"));
  assert.match(program, /the run there \(after step 8's release\)/);
});

// ---- the script-only dependencies dimension ----

/** Every run of backticked words that starts the fixed order, `architecture` first: the lists of dimension names a run copies from. */
const nameLists = () =>
  [...squash(program).matchAll(/`architecture`(?:,(?: and)? `[a-z-]+`)+/g)]
    .map((m) => [...m[0].matchAll(/`([a-z-]+)`/g)].map((n) => n[1]))
    .filter((names) => names.includes("docs"));

test("every full list of dimension names in the skill is DIMENSIONS, in its order", () => {
  const lists = nameLists();
  assert.equal(lists.length, 3, "Invocation, §0's manifest order and §4's rank order");
  for (const names of lists) assert.deepEqual(names, DIMENSIONS);
  assert.ok(flat("Invocation").includes("The nine names are"));
});

test("§2 runs dependencies.mjs only when the dimension was picked, after the manifest and before scope.mjs, under the census's trust rule", () => {
  const recon = flat("2. Recon");
  const command = 'node "$CLAUDE_SKILL_DIR/dependencies.mjs" <manifest repo> --state "$STATE" [--trusted]';
  const at = recon.indexOf(command);
  assert.ok(at >= 0, "§2 does not run dependencies.mjs");
  assert.ok(at < recon.indexOf('node "$CLAUDE_SKILL_DIR/scope.mjs"'), "dependencies.mjs is not before scope.mjs");
  assert.match(recon, /[Oo]nly when `dependencies` was picked/);
  assert.match(recon.slice(at), /`timeout` of 300000/);
  assert.match(flat("1. Census"), /`dependencies\.mjs`[^.]*same rule/);
  assert.match(recon, /\| `dependencies` \| `scope\.dependencies\.files` non-empty \|[^|]*`no pnpm project at the audited root`[^|]*\|/);
});

test("§2 says what a dependency check that could not run leaves behind, and stops when nothing is left to audit", () => {
  const recon = flat("2. Recon");
  assert.ok(recon.includes("`not checked: <cause>`"), "the skippedDims reason");
  assert.ok(recon.includes("`dependencies not checked: <cause>`"), "the Not covered bullet");
  assert.ok(recon.includes("Nothing to audit: dependencies not checked: <cause>. No report written."));
  assert.ok(recon.includes("Nothing to audit: dependencies: no pnpm project at the audited root. No report written."));
  const stop = recon.slice(recon.indexOf("**Nothing left to audit.**"));
  assert.match(stop, /trace\.mjs" end --launch "\$TRACE" --outcome failed --reason "<that message>"/);
  assert.match(stop, /state-owner\.mjs" cleanup --state "\$STATE" --token "\$TOKEN"/);
  assert.match(stop, /an empty `--dims` means every dimension/i);
  assert.match(recon, /`dependencies was not measured`[^.]*(never|not) /);
});

test("a script-filed dimension has no auditor, no findings block to wait for, and its findings file and merge like the other keyed sources", () => {
  const state = flat("0. Run state");
  assert.ok(state.includes("`dependencies.json`"));
  assert.match(state, /script-filed[^.]*owns no `### <dim>` block/);
  assert.match(squash(stepFile("resume.md")), /`dependencies\.json` present →[^.]*(never|not) ask/);
  const fan = flat("3. Fan-out");
  assert.match(fan, /When `docs`, `tests` \*\*or\*\* `dependencies` is among the dimensions that run/);
  assert.match(fan, /`skip <dim> script-filed`/);
  for (const text of ["`deps:<package>`", "`deps-behind`"]) assert.ok(fan.includes(text), text);
  const merge = flat("4.");
  for (const text of ["deps: no longer vulnerable or deprecated", "deps: no direct dependency behind", "deps: duplicate of <id>", "not re-checked — deps unavailable"]) {
    assert.ok(merge.includes(text), `§4 does not mention ${text}`);
  }
});

// ---- paired auditors ----

test("Invocation parses a bare `paired` token, and the manifest records it outside the resume identity", () => {
  const invocation = squash(section("Invocation"));
  assert.match(section("Invocation"), /^\| `\/audit deep paired`/m);
  assert.match(invocation, /bare token `paired`/);
  const state = squash(section("0."));
  assert.ok(state.includes('"serial":true|false,"paired":true|false'), "the manifest line has no paired field");
  assert.match(state, /`serial` and `paired` are not part of the identity/);
});

test("step 3 points at references/pairs.md, to be read only when paired is on, and leaves the hand-written block to exit 1", () => {
  const s = squash(section("3."));
  assert.match(s, /`paired`[^.]*read `\$CLAUDE_SKILL_DIR\/references\/pairs\.md`/);
  assert.match(s, /exits 1/);
  assert.ok(!s.includes("Only when it exits non-zero"), "any non-zero exit still means a hand-written block");
});

test("references/pairs.md holds the pair's whole path: send, checkpoint, exit 3, usage limit, resume", () => {
  const s = squash(stepFile("pairs.md"));
  for (const text of [
    "`pair none`", "`pair <keyA>+<keyB> <path> <bytes>`", "--dim <keyA>+<keyB>", '--spans "$STATE/spans"', '--state "$STATE"', "agents.json", "send alone:",
    'attempt.mjs" --state "$STATE"', "--attempt <n>", "`serial`", "exit 1", "exit 3",
  ]) assert.ok(s.includes(text), `pairs.md does not mention ${text}`);
  const command = s.match(/checkpoint\.mjs"[^`]*/)[0];
  assert.ok(!command.includes("--header"), "a pair key refuses --header");
});

// ---- step 4 from a script ----

test("§4 runs settle.mjs plan, answer and write in that order, before the census merge, and never asks for a script of the session's own", () => {
  const s = section("4.");
  const at = [
    'settle.mjs" plan --state "$STATE" --prior <prior>', 'settle.mjs" answer --state "$STATE" \'<question id>=same\'', 'collect.mjs" --state "$STATE"',
    'settle.mjs" write --state "$STATE" --prior <prior> --scenarios "$STATE/scenarios.json"', 'census-findings.mjs" merge --state "$STATE"',
  ].map((command) => s.indexOf(`    node "$CLAUDE_SKILL_DIR/${command}`));
  assert.ok(at.every((i) => i >= 0), `a command is missing: ${at}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.ok(squash(s).includes("Two different bugs in neighbouring lines are not one finding"));
  assert.match(squash(s), /`no answer <block>`:[^]*?This comes first, before any answer or skeptic/);
});

test("§0 lists what settle.mjs leaves in $STATE, and a resume at step 4 starts with its plan", () => {
  for (const name of ["`settle.json`", "`settle-answers.json`", "`skeptics/`", "`scenarios.json`"]) assert.ok(section("0.").includes(name), name);
  assert.match(squash(stepFile("resume.md")), /step 4 starts with `settle\.mjs plan`/);
  assert.match(squash(stepFile("report.md")), /`unparsed` list of `\$STATE\/settle\.json`/);
});

test("§6 repairs a refused run.json with step 4's commands, never by editing findings.json", () => {
  const s = squash(stepFile("report.md"));
  assert.match(s, /`settle\.mjs write` and then `census-findings\.mjs merge` again/);
  assert.ok(!s.includes("fix `findings.json`"));
});

// ---- one command for a wave's replies ----

test("§3c, merge.md's Verify and pairs.md run collect.mjs as a command, with the state, the manifest repo and the trace", () => {
  const command = 'node "$CLAUDE_SKILL_DIR/collect.mjs" --state "$STATE" --repo <manifest repo> --trace "$TRACE" ';
  const c = doc.slice(doc.indexOf("### 3c."), doc.indexOf("## 4."));
  const verify = stepFile("merge.md").slice(stepFile("merge.md").indexOf("### Verify"), stepFile("merge.md").indexOf("### Rank"));
  assert.ok(c.includes(`    ${command}auditor <agentId>`), "§3c");
  assert.ok(verify.includes(`    ${command}skeptic <agentId>=<file>:<line> <agentId>=<prior id>`), "merge.md");
  assert.ok(stepFile("pairs.md").includes(`    ${command}auditor `), "pairs.md");
  assert.ok(!program.includes("node -e"), "the agents.json one-liner is gone");
});

// ---- an outdated checkout ----

test("§1 checks the checkout's freshness before the census, and only `behind` opens freshness.md", () => {
  const s = section("1. Census");
  const at = s.indexOf('    node "$CLAUDE_SKILL_DIR/freshness.mjs" check <repo-path> --state "$STATE" [--trusted]');
  assert.ok(at >= 0, "§1 does not run freshness.mjs check");
  assert.ok(at < s.indexOf('node "$CLAUDE_SKILL_DIR/census.mjs"'), "the check is not before the census");
  assert.match(squash(s), /On `freshness: behind`, read `\$CLAUDE_SKILL_DIR\/references\/freshness\.md`/);
  assert.ok(section("0.").includes("`freshness.json`"));
  assert.match(squash(stepFile("resume.md")), /`census\.json` present and parses → skip[^.]*freshness check/);
});

test("freshness.md: one question, a stop that ends the trace and drops the state, no stop when nobody can answer", () => {
  const before = sectionOf(stepFile("freshness.md"), "Before the census", "freshness.md");
  const trace = before.indexOf('trace.mjs" end --launch "$TRACE" --outcome failed --reason "stopped: the checkout is behind <remote>/<branch>"');
  const cleanup = before.indexOf('state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"');
  assert.ok(trace >= 0 && cleanup > trace, "the stop path lost its trace end or its cleanup");
  assert.match(squash(before), /\*\*Nobody can answer\*\*[^:]*: audit this commit anyway/);
  assert.match(squash(before), /Never pull, merge, rebase or switch for the user/);
});

test("freshness.md: going on after the question runs the check again, because the checkout may have been updated meanwhile", () => {
  const before = squash(sectionOf(stepFile("freshness.md"), "Before the census", "freshness.md"));
  assert.match(before, /\*\*Audit this commit anyway\.\*\* Run step 1's `freshness\.mjs check` once more, then go on with the census/);
  assert.match(before, /Never ask a second time/);
});

test("an answer check could not save reaches the report through report-extras.json", () => {
  assert.match(squash(section("1. Census")), /on `freshness: not saved`, follow its \*Not saved\*/);
  const s = squash(sectionOf(stepFile("freshness.md"), "Not saved", "freshness.md"));
  assert.match(s, /`notCovered` of `\$STATE\/report-extras\.json`/);
  assert.match(s, /rm -f "\$STATE\/freshness\.json"/);
  assert.match(squash(stepFile("report.md")), /Do not repeat it there, unless step 1 printed `freshness: not saved`/);
});

test("§7 re-checks what the trunk changed before the first backlog-capture, on the written record and without $STATE", () => {
  const s = section("7.");
  const at = s.indexOf("references/freshness.md");
  assert.ok(at >= 0 && at < s.indexOf("`backlog-capture`"), "§7 does not name freshness.md before backlog-capture");
  const filing = sectionOf(stepFile("freshness.md"), "Before filing", "freshness.md");
  assert.ok(filing.includes('node "$CLAUDE_SKILL_DIR/freshness.mjs" moved <repo> --record <run.json> [--trusted]'));
  assert.ok(!filing.split("\n").some((l) => l.startsWith("    ") && l.includes("$STATE")), "a command reads the deleted run state");
  assert.match(squash(filing), /Never edit the report or the record/);
});
