#!/usr/bin/env node
// scenario.mjs — the frozen pre-feature audit scenario (audit-observability plan, Task 1; reused by Checkpoint A).
//
// One small deep audit run through the skill's own CLIs — census, scope, reconcile, dispatch, checkpoint, grade, record — in a temp checkout with a
// fixed clock, a deterministic Git history, known auditor transcripts and the census tool seams switched off. Its outputs are the three things the
// observability feature must never change: the coverage ledger, the scores (grades.json) and every dispatch file's bytes. Only temporary path
// prefixes are normalized.
//
// baseline.json beside this file holds those outputs as the skill at BASELINE_REVISION produced them. It is written once, by `--freeze`, from a
// `git archive` of that revision — never from the working tree, so expected outputs are never regenerated with the feature under test. `--freeze`
// refuses to overwrite an existing baseline and runs the scenario twice, writing only when both runs agree byte for byte.
//
// CLI: node scenario.mjs --freeze    (one-time; needs BASELINE_REVISION in the local Git objects)
// Library: import { runFrozenScenario, readBaseline, extractSkill, BASELINE_REVISION } from "./scenario.mjs"
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, parseCli } from "../../cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
export const BASELINE_FILE = path.join(__dirname, "baseline.json");

/** This branch's base: `skills/` carries no change of the feature at this commit. */
export const BASELINE_REVISION = "d587ac29a04f6700250f79b3f510159c1678d2bd";
/** The scenario's clock: every CLI runs with Date frozen here, and every fixture file and commit carries it. */
export const FIXED_NOW = "2026-12-01T09:30:00.000Z";
export const TIER = "deep";
export const DIMS = ["architecture", "bugs", "security"];

/** The audited checkout: small, but with grep hits for security, a test file and a doc, so each dimension gets a different scope. */
const FILES = {
  "package.json": `${JSON.stringify({ name: "observability-fixture", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "README.md": "# observability fixture\n\nA tiny service. Run `node src/server.js`.\n",
  "src/server.js": [
    'import { exec } from "node:child_process";',
    'import { parse } from "./parse.js";',
    'import { total } from "./util.js";',
    "",
    "export function handle(request) {",
    "  const items = parse(request.body);",
    "  exec(`echo ${request.query}`);",
    "  return { total: total(items) };",
    "}",
    "",
  ].join("\n"),
  "src/parse.js": [
    "export function parse(body) {",
    "  if (!body) return [];",
    '  return body.split(",").map((part) => Number(part.trim()));',
    "}",
    "",
  ].join("\n"),
  "src/util.js": [
    "export function total(items) {",
    "  let sum = 0;",
    "  for (let i = 0; i <= items.length; i++) sum += items[i];",
    "  return sum;",
    "}",
    "",
    "export function mean(items) {",
    "  return total(items) / items.length;",
    "}",
    "",
  ].join("\n"),
  "test/util.test.js": [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'import { total } from "../src/util.js";',
    "",
    'test("total", () => assert.equal(total([1, 2]), 3));',
    "",
  ].join("\n"),
};

const CONVENTIONS = "- The fixture keeps every module in `src/` as plain ESM.\n";

/**
 * The known auditors, one per dispatch file (each dimension is one shard at this size). Each reads files with the Read tool; `[rel, offset, limit]`,
 * with no offset/limit meaning the whole file. A partial read below half a file earns `listed`, a full one `read`.
 */
const AUDITORS = [
  {
    agentId: "a1000000000000001",
    dim: "architecture",
    reads: [["src/server.js"], ["src/parse.js"], ["src/util.js", 1, 2]],
    reply: "No findings.",
  },
  {
    agentId: "a1000000000000002",
    dim: "bugs",
    reads: [["src/util.js"], ["src/parse.js"], ["src/server.js", 5, 2]],
    reply: "Minor | bugs | src/util.js:3 | total reads one past the end of items | `i <= items.length` adds undefined, so the sum is NaN",
  },
  {
    agentId: "a1000000000000003",
    dim: "security",
    reads: [["src/server.js"]],
    reply: "Important | security | src/server.js:7 | request.query reaches a shell | `exec(`echo ${request.query}`)` runs whatever the caller sends",
  },
];

/** Step 4's output for those replies (settle.mjs writes it from the replies and the verdicts; fixed here): the two findings, verified and ranked. */
const FINDINGS = [
  {
    dimensions: ["security"], severity: "Important", file: "src/server.js", line: 7, claim: "request.query reaches a shell",
    evidence: "`exec(`echo ${request.query}`)` runs whatever the caller sends", failureScenario: "A query of `;rm -rf ~` runs rm on the host.",
    verification: "UPHELD: the template string is passed to exec unescaped", cited: [{ path: "src/server.js" }], status: "new",
  },
  {
    dimensions: ["bugs"], severity: "Minor", file: "src/util.js", line: 3, claim: "total reads one past the end of items",
    evidence: "`i <= items.length` adds undefined, so the sum is NaN", failureScenario: "", verification: "unverified",
    cited: [{ path: "src/util.js" }], status: "new",
  },
];

// Freezes Date for one CLI process: `new Date()` and `Date.now()` return FIXED_NOW, every other form behaves as usual.
const FROZEN_CLOCK = `data:text/javascript,${encodeURIComponent(`
const T = Date.parse(process.env.AUDIT_SCENARIO_NOW);
const Real = Date;
class Frozen extends Real { constructor(...a) { super(...(a.length ? a : [T])); } static now() { return T; } }
globalThis.Date = Frozen;
`)}`;

const GIT_IDENTITY = { name: "Fixture Author", email: "fixture@example.invalid" };

/** A child env with no inherited Git config, no tool on the census seams and HOME (the transcript root) in the temp tree. */
function scenarioEnv(home) {
  const env = {};
  for (const name of ["PATH", "TMPDIR", "LANG", "SYSTEMROOT"]) if (process.env[name] !== undefined) env[name] = process.env[name];
  return {
    ...env,
    HOME: home,
    AM_HOME: path.join(home, ".audit-manager"),
    AUDIT_KNIP_BIN: "",
    AUDIT_JSCPD_BIN: "",
    AUDIT_SCENARIO_NOW: FIXED_NOW,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig-none"),
    GIT_AUTHOR_NAME: GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: GIT_IDENTITY.email,
    GIT_AUTHOR_DATE: FIXED_NOW,
    GIT_COMMITTER_NAME: GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: GIT_IDENTITY.email,
    GIT_COMMITTER_DATE: FIXED_NOW,
    TZ: "UTC",
  };
}

function buildCheckout(repo, env) {
  const fixed = new Date(FIXED_NOW);
  for (const [rel, text] of Object.entries(FILES)) {
    const file = path.join(repo, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  // The census ages the root manifest from its mtime against the (frozen) clock.
  for (const rel of Object.keys(FILES)) fs.utimesSync(path.join(repo, ...rel.split("/")), fixed, fixed);
}

/** `N\ttext` lines first..last of `text`, the way the Read tool prints a result. */
function numbered(text, first, last) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const out = [];
  for (let n = first; n <= Math.min(last, lines.length); n++) out.push(`${String(n).padStart(6)}\t${lines[n - 1]}`);
  return out.join("\n");
}

function writeTranscript(home, repo, { agentId, reads, reply }) {
  const dir = path.join(home, ".claude", "projects", "-fixture", "session-1", "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const records = [JSON.stringify({ type: "user", message: { role: "user", content: "Read the dispatch file in full and follow it." } })];
  reads.forEach(([rel, offset, limit], i) => {
    const id = `toolu_${agentId}_${i + 1}`;
    const input = { file_path: path.join(repo, ...rel.split("/")), ...(offset ? { offset, limit } : {}) };
    const first = offset ?? 1;
    const result = numbered(FILES[rel], first, limit ? first + limit - 1 : 2000);
    records.push(JSON.stringify({ type: "assistant", message: { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Read", input }] } }));
    records.push(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] } }));
  });
  const handback = { type: "tool_use", id: `toolu_${agentId}_reply`, name: "SubagentHandback", input: { message: reply } };
  records.push(JSON.stringify({ type: "assistant", message: { id: `msg_${agentId}_reply`, role: "assistant", content: [handback] } }));
  fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), `${records.join("\n")}\n`);
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Runs the scenario once with the audit skill at `skillDir` and returns its normalized outputs. Everything lives under one fresh temp directory,
 * removed afterwards unless `keep`.
 * @param {{ skillDir: string, keep?: boolean }} opts
 * @returns {{ ledger: string, grades: string, dispatch: Record<string, string> }}
 */
export function runFrozenScenario({ skillDir, keep = false }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-observability-scenario-")));
  try {
    const home = path.join(root, "home");
    const repo = path.join(root, "repo");
    const state = path.join(root, "state");
    for (const dir of [home, repo, state]) fs.mkdirSync(dir, { recursive: true });
    const env = scenarioEnv(home);
    const node = (script, args, opts = {}) =>
      execFileSync(process.execPath, ["--import", FROZEN_CLOCK, path.join(skillDir, script), ...args], {
        cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts,
      });

    buildCheckout(repo, env);
    writeJson(path.join(state, "manifest.json"), { repo, tier: TIER, dimensions: DIMS });
    fs.writeFileSync(path.join(state, "census.json"), node("census.mjs", [repo]));
    node("scope.mjs", [repo, "--state", state, "--tier", TIER, "--dims", DIMS.join(",")]);
    node("reconcile.mjs", ["--state", state]);
    fs.writeFileSync(path.join(state, "conventions.md"), CONVENTIONS);
    node("dispatch.mjs", ["--state", state]);
    const raw = path.join(state, "findings-raw.md");
    for (const auditor of AUDITORS) {
      writeTranscript(home, repo, auditor);
      node("checkpoint.mjs", [auditor.agentId, raw, "--header", auditor.dim, "--spans", path.join(state, "spans"), "--dim", auditor.dim, "--repo", repo]);
    }
    writeJson(path.join(state, "findings.json"), FINDINGS);
    node("grade.mjs", ["--state", state]);
    node("record.mjs", [repo, "--state", state, "--dry-run"]);
    node("record.mjs", [repo, "--state", state]);

    const prefixes = [root, fs.realpathSync(os.tmpdir()), os.tmpdir()];
    const dispatch = {};
    for (const name of fs.readdirSync(state).filter((n) => /^dispatch-.*\.md$/.test(n)).sort()) {
      dispatch[name] = normalize(fs.readFileSync(path.join(state, name), "utf8"), prefixes);
    }
    return {
      ledger: normalize(fs.readFileSync(path.join(repo, "audits", "coverage.json"), "utf8"), prefixes),
      grades: normalize(fs.readFileSync(path.join(state, "grades.json"), "utf8"), prefixes),
      dispatch,
    };
  } finally {
    if (!keep) fs.rmSync(root, { recursive: true, force: true });
  }
}

// ---- the full new path (Checkpoint A) -------------------------------------------------------------------------------------------------------------------

/** The audit skill in this working tree: the feature under test. */
export const CURRENT_SKILL = path.resolve(__dirname, "..", "..");

/** The fixture's process table: host session 100 (`claude`) with a shell below it, so the in-process claims resolve an owner as /audit's own would. */
const T0 = "Tue Dec  1 09:00:00 2026";
const PROCS = { 100: { ppid: 1, lstart: T0, comm: "claude" }, 101: { ppid: 100, lstart: T0, comm: "/bin/zsh" } };
const readProc = (pid) => PROCS[pid] ?? null;
const STARTED = Date.parse("Tue Dec  1 09:30:00 2026");

/**
 * The same scenario through every step /audit deep takes since the observability feature (SKILL.md steps 0–6): the state claim and its evidence UUID,
 * `census --inventory-out`, scope, reconcile, dispatch, `checkpoint --state` (which saves each auditor's attempt), grade, the destination claim and the
 * report slot, `record --dry-run`, run.json carrying the evidence id, the rendered report, then `record` — which writes the ledger and publishes the run's
 * package and preview snapshot under `<amHome>/coverage/`. The model's part (auditor transcripts, findings) is the frozen scenario's, unchanged.
 *
 * `missing` names a dimension whose auditor never reported: it hit a limit, so it gets an unaccepted attempt and no checkpoint, and its finding is gone.
 * `interruptAt` names a finalization hook of evidence.mjs (`afterJournal`, `beforeLedger`, `afterLedger`, `beforeStage`, `afterStage`): the first
 * `record` runs in this process and crashes there, then the CLI resumes it, as a re-run of step 6.5 would.
 *
 * @param {{ skillDir?: string, root: string, amHome: string, missing?: string | null, interruptAt?: string | null }} opts `root` an empty directory for the
 *   checkout, the transcripts and the state; `amHome` the AM_HOME publication goes to (may lie inside `root`)
 * @returns {Promise<{ outputs: { ledger: string, grades: string, dispatch: Record<string, string> }, runId: string, evidenceId: string, repo: string,
 *   state: string, env: Record<string, string>, recordOut: string, node: (script: string, args: string[], opts?: object) => string }>}
 */
export async function runObservedScenario({ skillDir = CURRENT_SKILL, root, amHome, missing = null, interruptAt = null }) {
  const { claimState, claimDestination, releaseRun } = await import(path.join(skillDir, "state-owner.mjs"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const state = path.join(amHome, "audit-state", "observability-scenario");
  for (const dir of [home, repo]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const env = { ...scenarioEnv(home), AM_HOME: amHome };
  const node = (script, args, opts = {}) =>
    execFileSync(process.execPath, ["--import", FROZEN_CLOCK, path.join(skillDir, script), ...args], {
      cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts,
    });

  buildCheckout(repo, env);
  const claim = claimState({ home: amHome, state, invokedAt: repo, ppid: 101, readProc, startedAt: STARTED });
  if (!claim.ok) throw new Error(`scenario: state claim refused (${claim.reason})`);
  const token = claim.token;
  writeJson(path.join(state, "manifest.json"), { repo, tier: TIER, dimensions: DIMS });
  fs.writeFileSync(path.join(state, "census.json"), node("census.mjs", [repo, "--inventory-out", path.join(state, "inventory.json")]));
  node("scope.mjs", [repo, "--state", state, "--tier", TIER, "--dims", DIMS.join(",")]);
  node("reconcile.mjs", ["--state", state]);
  fs.writeFileSync(path.join(state, "conventions.md"), CONVENTIONS);
  node("dispatch.mjs", ["--state", state]);
  const raw = path.join(state, "findings-raw.md");
  for (const auditor of AUDITORS) {
    writeTranscript(home, repo, auditor);
    if (auditor.dim === missing) {
      node("attempt.mjs", ["--state", state, "--agent", auditor.agentId, "--role", "auditor", "--attempt", "1", "--dim", auditor.dim, "--repo", repo]);
      continue;
    }
    node("checkpoint.mjs", [
      auditor.agentId, raw, "--header", auditor.dim, "--spans", path.join(state, "spans"), "--dim", auditor.dim, "--repo", repo, "--state", state,
    ]);
  }
  writeJson(path.join(state, "findings.json"), FINDINGS.filter((f) => !f.dimensions.includes(missing)));
  node("grade.mjs", ["--state", state]);

  const dest = claimDestination({ home: amHome, state, token, destination: repo, readProc });
  if (!dest.ok) throw new Error(`scenario: destination claim refused (${dest.reason})`);
  const md = node("report-path.mjs", [repo]).trim();
  fs.writeFileSync(path.join(state, "report-path.txt"), `${md}\n`);
  const slot = claimDestination({ home: amHome, state, token, destination: repo, slot: md, readProc });
  if (!slot.ok) throw new Error(`scenario: report slot refused (${slot.reason})`);
  const json = md.replace(/\.md$/, ".json");
  writeJson(path.join(state, "report-extras.json"), {
    reportPath: md, priorReport: null, notCovered: [], unparsed: [], skippedDims: {}, cardNotes: {},
  });
  node("record.mjs", [repo, "--state", state, "--dry-run"]);
  node("runjson.mjs", ["--state", state, "--out", json]);
  node("render-report.mjs", [json, "--out", md]);
  if (interruptAt) {
    const { main: recordMain } = await import(path.join(skillDir, "record.mjs"));
    const crash = () => {
      throw Object.assign(new Error(`scenario: crash at ${interruptAt}`), { hook: true, scenarioCrash: true }); // `hook` marks a crash evidence.mjs must let propagate
    };
    try {
      recordMain([repo, "--state", state], { home: amHome, hooks: { [interruptAt]: crash }, out: () => {}, err: () => {}, now: () => new Date(FIXED_NOW) });
      throw new Error(`scenario: hook ${interruptAt} never ran`);
    } catch (e) {
      if (!e.scenarioCrash) throw e;
    }
  }
  const recordOut = node("record.mjs", [repo, "--state", state]);
  releaseRun({ home: amHome, state, token, destination: repo });

  const prefixes = [root, fs.realpathSync(os.tmpdir()), os.tmpdir()];
  const dispatch = {};
  for (const name of fs.readdirSync(state).filter((n) => /^dispatch-.*\.md$/.test(n)).sort()) {
    dispatch[name] = normalize(fs.readFileSync(path.join(state, name), "utf8"), prefixes);
  }
  const runJson = JSON.parse(fs.readFileSync(json, "utf8"));
  return {
    outputs: {
      ledger: normalize(fs.readFileSync(path.join(repo, "audits", "coverage.json"), "utf8"), prefixes),
      grades: normalize(fs.readFileSync(path.join(state, "grades.json"), "utf8"), prefixes),
      dispatch,
    },
    runId: runJson.runId,
    evidenceId: fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim(),
    repo, state, env, recordOut, node,
  };
}

/**
 * The missing-shard run (Checkpoint A; reused by Checkpoint B's API tests): the frozen scenario through the full new path with the security auditor lost
 * to a limit, so its shard has no accepted transcript and the run's evidence is incomplete. Stages one `run-<evidenceId>` package under
 * `<home>/coverage/pending/`, ready for the server's ingester. The checkout, transcripts and state live under `<home>/fixture-missing-shard/` and
 * `<home>/audit-state/`, so removing `home` removes everything.
 * @param {string} home the AM_HOME to publish into (a test's temporary one, never the real `~/.audit-manager`)
 * @returns {Promise<{ runId: string, evidenceId: string }>}
 */
export async function buildMissingShardScenario(home) {
  const root = path.join(home, "fixture-missing-shard");
  fs.mkdirSync(root, { recursive: true });
  const r = await runObservedScenario({ root: fs.realpathSync(root), amHome: fs.realpathSync(home), missing: "security" });
  return { runId: r.runId, evidenceId: r.evidenceId };
}

/** The names of `outputs`' parts that differ from `expected`'s (`ledger`, `grades`, `dispatch/<file>`), sorted; empty when they are byte for byte equal. */
export function differingOutputs(expected, actual) {
  const out = [];
  for (const part of ["ledger", "grades"]) if (expected[part] !== actual[part]) out.push(part);
  const names = [...new Set([...Object.keys(expected.dispatch ?? {}), ...Object.keys(actual.dispatch ?? {})])].sort();
  for (const name of names) if (expected.dispatch?.[name] !== actual.dispatch?.[name]) out.push(`dispatch/${name}`);
  return out;
}

/**
 * A copy of `outputs` without what security's section of dimensions.md decides: its dispatch file, and the rubric hash of its ledger entries, which becomes
 * `<security-tpl>`. baseline.json was frozen under an older section, so only these two may differ from it; every other byte is kept and still compared.
 */
export function withoutSecurityContract(outputs) {
  const { "dispatch-security.md": _security, ...dispatch } = outputs.dispatch;
  return { ...outputs, dispatch, ledger: outputs.ledger.replace(/("security":\{[^{}]*?"tpl":")[^"]*(")/g, "$1<security-tpl>$2") };
}

/** `text` with each temporary prefix (longest first) replaced by `<tmp>`; nothing else changes. */
export function normalize(text, prefixes) {
  let out = text;
  for (const prefix of [...new Set(prefixes)].filter(Boolean).sort((a, b) => b.length - a.length)) out = out.split(prefix).join("<tmp>");
  return out;
}

/** Extracts `skills/` at `revision` (the audit skill imports docs-sync's tools) from this repo's Git objects into `dest`; returns the audit skill directory. */
export function extractSkill(revision, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = execFileSync("git", ["-C", REPO_ROOT, "archive", "--format=tar", revision, "skills"], { maxBuffer: 256 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", dest], { input: tar });
  return path.join(dest, "skills", "audit");
}

/** The stored baseline: `{ revision, now, tier, dims, outputs: { ledger, grades, dispatch } }`. */
export function readBaseline() {
  return JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8"));
}

function freeze() {
  if (fs.existsSync(BASELINE_FILE)) {
    process.stderr.write(`scenario: ${BASELINE_FILE} exists; the baseline is saved once and never regenerated\n`);
    return 1;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit-observability-skill-"));
  try {
    const skillDir = extractSkill(BASELINE_REVISION, tmp);
    const first = runFrozenScenario({ skillDir });
    const second = runFrozenScenario({ skillDir });
    if (JSON.stringify(first) !== JSON.stringify(second)) {
      process.stderr.write("scenario: two runs at the baseline revision differ; nothing written\n");
      return 1;
    }
    writeJson(BASELINE_FILE, { revision: BASELINE_REVISION, now: FIXED_NOW, tier: TIER, dims: DIMS, outputs: first });
    process.stdout.write(`${BASELINE_FILE}\n`);
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const args = parseCli(process.argv.slice(2), { freeze: { type: "boolean" } });
  if (!args || args.positionals.length || !args.values.freeze) {
    process.stderr.write("usage: scenario.mjs --freeze\n");
    process.exitCode = 2;
  } else {
    process.exitCode = freeze();
  }
}
