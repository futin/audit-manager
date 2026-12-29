// dependencies.mjs run as a child process against a fake pnpm: never the network, never a real pnpm. Every case has its own repo, state and record file, so
// they run at the same time.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliEnv, isolatedPathDir } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "dependencies.mjs");
const FAKE = path.join(HERE, "fixture-tools", "fake-pnpm.mjs");

const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0

  apps/web:
    devDependencies:
      vite:
        specifier: ^5.0.0
        version: 5.4.21
`;
const ADVISORY = {
  id: 1,
  module_name: "vite",
  severity: "critical",
  github_advisory_id: "GHSA-1",
  patched_versions: ">=6.4.6",
  findings: [{ version: "5.4.21", dev: true, optional: false, bundled: false, paths: ["apps__web>vite"] }],
};
const AUDIT = JSON.stringify({ advisories: { 1: ADVISORY }, metadata: {} }, null, 2);
const OUTDATED = JSON.stringify({ a: { current: "1.0.0", latest: "2.0.0", wanted: "1.0.0", isDeprecated: false } }, null, 2);
const OK = { version: [{ stdout: "9.9.9\n" }], audit: [{ stdout: AUDIT, exit: 1 }], outdated: [{ stdout: OUTDATED, exit: 1 }] };

/** A pnpm workspace in a fresh tmpdir, an empty state dir and a record file beside it. `lock` null leaves the lockfile out. */
function fixture({ lock = LOCK } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-deps-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "apps", "web"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), '{\n  "dependencies": {\n    "a": "^1.0.0"\n  }\n}\n');
  fs.writeFileSync(path.join(repo, "apps", "web", "package.json"), '{\n  "devDependencies": {\n    "vite": "^5.0.0"\n  }\n}\n');
  if (lock !== null) fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), lock);
  return { repo, state: path.join(root, "state"), record: path.join(root, "record.jsonl") };
}

const node = (args, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });

/** Runs the CLI over `fx` with pnpm behaving as `pnpm` (merged over the good one); the result carries dependencies.json and what the fake recorded. */
async function run(fx, { pnpm = {}, trusted = true, env = {}, cli = CLI } = {}) {
  const args = [cli, fx.repo, "--state", fx.state, ...(trusted ? ["--trusted"] : [])];
  const seams = {
    AUDIT_PNPM_BIN: FAKE,
    AUDIT_PNPM_RETRY_MS: "10",
    AUDIT_PNPM_TIMEOUT_MS: "30000",
    FAKE_PNPM: JSON.stringify({ ...OK, ...pnpm }),
    FAKE_PNPM_RECORD: fx.record,
    ...env,
  };
  const r = await node(args, cliEnv(seams));
  const file = path.join(fx.state, "dependencies.json");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const events = fs.existsSync(fx.record) ? fs.readFileSync(fx.record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const starts = events.filter((e) => e.event === "start");
  return { ...r, text, out: text && JSON.parse(text), events, starts, last: r.stdout.trimEnd().split("\n").at(-1) };
}
const commandsOf = (r) => r.starts.map((e) => e.command);
const notChecked = (r, reason) => {
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.out, { status: "not-checked", reason });
  assert.equal(r.last, `dependencies: not checked: ${reason}`);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** True once `pid` is gone, waiting up to 2 s: a killed process stays listed until the system has reaped it. */
async function ended(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return !alive(pid);
}

describe("dependencies.mjs", { concurrency: 6 }, () => {
  test("both commands succeed: exact arguments, run in the repo, nothing written there", async () => {
    const fx = fixture();
    const before = fs.readdirSync(fx.repo, { recursive: true }).sort();
    const r = await run(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.out.status, "ran");
    assert.equal(r.out.pnpm, "9.9.9");
    assert.equal(new Date(r.out.checkedAt).toISOString(), r.out.checkedAt);
    assert.deepEqual(
      r.out.findings.map((f) => [f.key, f.severity, f.file, f.line]),
      [
        ["deps:vite", "Important", "apps/web/package.json", 3],
        ["deps-behind", "Minor", "package.json", 1],
      ],
    );
    assert.deepEqual(r.out.notCovered, []);
    assert.deepEqual(Object.keys(r.out), ["status", "pnpm", "checkedAt", "findings", "notCovered"]);
    assert.equal(r.last, "dependencies: ran, 2 findings");
    assert.deepEqual(r.starts.map((e) => e.args.join(" ")).sort(), ["--version", "audit --json", "outdated -r --format json"]);
    assert.ok(r.starts.every((e) => e.cwd === fx.repo));
    assert.deepEqual(fs.readdirSync(fx.repo, { recursive: true }).sort(), before);
    assert.deepEqual(fs.readdirSync(fx.state), ["dependencies.json"]);
  });

  test("pnpm --version ends before the other two start, and those two overlap", async () => {
    const r = await run(fixture(), { pnpm: { audit: [{ stdout: AUDIT, sleep: 700 }], outdated: [{ stdout: OUTDATED, sleep: 700 }] } });
    const at = (event, command) => r.events.find((e) => e.event === event && e.command === command).at;
    assert.ok(at("end", "version") <= Math.min(at("start", "audit"), at("start", "outdated")));
    assert.ok(at("start", "audit") < at("end", "outdated") && at("start", "outdated") < at("end", "audit"));
  });

  test("pnpm gets one fetch retry, so it names an unreachable registry before the time limit does", async () => {
    const r = await run(fixture());
    assert.deepEqual(r.starts.map((e) => e.retries), Array(3).fill(["1", "1"]));
  });

  test("a command that fails twice gives its first error line", async () => {
    const outdated = [{ stderr: "\nError: ERR_PNPM_OUTDATED_REGISTRY_ERROR\n\n  × Failed to fetch\n", exit: 1 }];
    const r = await run(fixture(), { pnpm: { outdated } });
    notChecked(r, "pnpm outdated failed: Error: ERR_PNPM_OUTDATED_REGISTRY_ERROR");
    assert.equal(commandsOf(r).filter((c) => c === "outdated").length, 2);
  });

  test("an error on stdout, plain, after warnings or as pnpm 11's JSON, is still named", async () => {
    const [plain, warned, json] = await Promise.all(
      [
        "\nERR_PNPM_X  boom\n",
        "[WARN] GET http://r/x error. Will retry in 10 seconds.\n[ERR_PNPM_META_FETCH_FAIL] GET http://r/x: fetch failed\n",
        '{\n  "error": {\n    "code": "pnpm",\n    "message": "fetch failed"\n  }\n}\n',
      ].map((stdout) => run(fixture(), { pnpm: { audit: [{ stdout, exit: 1 }] } })),
    );
    notChecked(plain, "pnpm audit failed: ERR_PNPM_X  boom");
    notChecked(warned, "pnpm audit failed: [ERR_PNPM_META_FETCH_FAIL] GET http://r/x: fetch failed");
    notChecked(json, "pnpm audit failed: fetch failed");
  });

  test("a silent failure still has a reason", async () => {
    notChecked(await run(fixture(), { pnpm: { audit: [{ exit: 3 }] } }), "pnpm audit failed: exit 3");
  });

  test("pnpm --version failing twice starts neither other command", async () => {
    const r = await run(fixture(), { pnpm: { version: [{ stderr: "no such version\n", exit: 1 }] } });
    notChecked(r, "pnpm --version failed: no such version");
    assert.deepEqual(commandsOf(r), ["version", "version"]);
  });

  test("a failed first attempt and a good second one ran; the other command ran once", async () => {
    const r = await run(fixture(), { pnpm: { audit: [{ stderr: "ECONNRESET\n", exit: 1 }, { stdout: AUDIT, exit: 1 }] } });
    assert.equal(r.out.status, "ran");
    assert.deepEqual(commandsOf(r).sort(), ["audit", "audit", "outdated", "version"]);
  });

  test("a timeout, twice, names its command and ends the whole process group, and no other process", async () => {
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const env = { AUDIT_PNPM_TIMEOUT_MS: "2000" };
      const [version, audit, outdated] = await Promise.all([
        run(fixture(), { env, pnpm: { version: [{ hang: true }] } }),
        run(fixture(), { env, pnpm: { audit: [{ hang: true, grandchild: true }] } }),
        run(fixture(), { env, pnpm: { outdated: [{ hang: true }] } }),
      ]);
      notChecked(version, "pnpm --version timed out");
      assert.deepEqual(commandsOf(version), ["version", "version"]);
      notChecked(audit, "pnpm audit timed out");
      assert.equal(audit.events.filter((e) => e.event === "grandchild").length, 2);
      notChecked(outdated, "pnpm outdated timed out");
      for (const r of [version, audit, outdated]) for (const { pid } of r.events) assert.equal(await ended(pid), true, `${pid} outlived the run`);
      assert.equal(alive(bystander.pid), true);
    } finally {
      bystander.kill();
    }
  });

  test("once one command has failed for good, the other is ended and not started again", async () => {
    const r = await run(fixture(), { pnpm: { audit: [{ stderr: "boom\n", exit: 1 }], outdated: [{ hang: true }] } });
    notChecked(r, "pnpm audit failed: boom");
    const outdated = r.starts.filter((e) => e.command === "outdated");
    assert.equal(outdated.length, 1);
    assert.equal(await ended(outdated[0].pid), true);
  });

  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    test(`stopped from outside with ${signal}, it takes pnpm along, writes nothing and exits ${code}`, async () => {
      const fx = fixture();
      const env = cliEnv({ AUDIT_PNPM_BIN: FAKE, FAKE_PNPM: JSON.stringify({ ...OK, version: [{ hang: true }] }), FAKE_PNPM_RECORD: fx.record });
      const child = spawn(process.execPath, [CLI, fx.repo, "--state", fx.state, "--trusted"], { env, stdio: "ignore" });
      const closed = new Promise((resolve) => child.once("close", (...end) => resolve(end)));
      while (!fs.existsSync(fx.record) || !fs.readFileSync(fx.record, "utf8").endsWith("\n")) await new Promise((resolve) => setTimeout(resolve, 20));
      const { pid } = JSON.parse(fs.readFileSync(fx.record, "utf8"));
      child.kill(signal);
      assert.deepEqual(await closed, [code, null]);
      assert.equal(await ended(pid), true);
      assert.equal(fs.existsSync(fx.state), false);
    });
  }

  test("parsed output of another shape is unrecognised, and is not tried again", async () => {
    const r = await run(fixture(), { pnpm: { audit: [{ stdout: '{"foo":1}' }] } });
    notChecked(r, "unrecognised pnpm 9.9.9 output");
    assert.equal(commandsOf(r).filter((c) => c === "audit").length, 1);
  });

  test("warnings before the JSON do not hide it", async () => {
    const pnpm = { audit: [{ stdout: ` WARN  something\n[WARN] else\n${AUDIT}\n`, exit: 1 }], outdated: [{ stdout: `WARN x\n${OUTDATED}` }] };
    const r = await run(fixture(), { pnpm: { ...pnpm, version: [{ stdout: " WARN  something\n9.9.9\n" }] } });
    assert.equal(r.out.status, "ran");
    assert.equal(r.out.pnpm, "9.9.9");
    assert.equal(r.out.findings.length, 2);
  });

  test("an error line is cut at 300 characters", async () => {
    notChecked(await run(fixture(), { pnpm: { audit: [{ stderr: "x".repeat(400), exit: 1 }] } }), `pnpm audit failed: ${"x".repeat(300)}`);
  });

  test("registry credentials reach neither the file nor this script's own output", async () => {
    const line = "[ERR_PNPM_FETCH] GET https://u5er-x:s3cret-x@host/pkg: 401\n";
    const long = `${"y".repeat(270)} https://u5er-x:s3cret-x@host/pkg\n`; // the cut falls inside the credentials unless they are removed first
    const runs = await Promise.all(
      [{ stderr: line }, { stdout: line }, { stderr: long }].map((o) => run(fixture(), { pnpm: { audit: [{ ...o, exit: 1 }] } })),
    );
    for (const r of runs) {
      assert.equal(r.out.status, "not-checked");
      assert.doesNotMatch(r.text + r.stdout + r.stderr, /u5er|s3cr/);
    }
    assert.equal(runs[0].out.reason, "pnpm audit failed: [ERR_PNPM_FETCH] GET https://host/pkg: 401");
  });

  test("no shape of credential reaches the file or the output, and what is left still says what failed", async () => {
    const at = "ERR_PNPM_FETCH_401 GET https://reg.example.com/x";
    const cases = [
      [`${at}?token=S3CRETx: Unauthorized`, /reg\.example\.com\/x/],
      [`${at} //reg.example.com/:_authToken=S3CRETx`, /reg\.example\.com\/x/],
      [`${at} _auth="S3CRETx" _password = S3CRETx`, /reg\.example\.com\/x/],
      [`${at} Authorization: Bearer S3CRETx`, /reg\.example\.com\/x/],
      [`${at} authorization header was Basic S3CRETx`, /reg\.example\.com\/x/],
      ['{"headers":{"authorization":"Bearer S3CRETx"},"token":"S3CRETx"} refused', /refused/],
      ["GET https://user:S3/CRETx@host.example/pkg: 401", /https:\/\/host\.example\/pkg: 401/],
      ["GET https://user:12/S3CRETx@host.example/pkg: 401", /https:\/\/host\.example\/pkg: 401/],
      ["GET https://S3CRETx@host.example/pkg: 401", /https:\/\/host\.example\/pkg: 401/],
      [`bad token npm_S3CRETx${"a".repeat(30)} given`, /given/],
    ];
    const answers = cases.flatMap(([line, keeps]) => [
      [{ stderr: `${line}\n` }, keeps],
      [{ stdout: JSON.stringify({ error: { code: "X", message: line } }) }, keeps],
    ]);
    // A few at a time: each case is a node process that starts the fake pnpm four times.
    for (let i = 0; i < answers.length; i += 7) {
      await Promise.all(
        answers.slice(i, i + 7).map(async ([answer, keeps]) => {
          const r = await run(fixture(), { pnpm: { audit: [{ ...answer, exit: 1 }] } });
          assert.equal(r.out.status, "not-checked");
          assert.doesNotMatch(r.text + r.stdout + r.stderr, /S3|CRETx/, JSON.stringify(answer));
          assert.match(r.out.reason, keeps);
        }),
      );
    }
  });

  test("a URL without credentials keeps its port and its scoped package", async () => {
    const line = "GET http://localhost:4873/@scope/pkg: Not Found - 404";
    const r = await run(fixture(), { pnpm: { audit: [{ stderr: `${line}\n`, exit: 1 }] } });
    assert.equal(r.out.reason, `pnpm audit failed: ${line}`);
  });

  test("an unsupported or missing lockfile never starts pnpm", async () => {
    const old = await run(fixture({ lock: "lockfileVersion: '6.0'\n" }));
    notChecked(old, "unsupported pnpm-lock.yaml (6.0)");
    const missing = await run(fixture({ lock: null }));
    notChecked(missing, "unsupported pnpm-lock.yaml (ENOENT)");
    assert.deepEqual([...old.starts, ...missing.starts], []);
  });

  test("the causes are checked in order: trust, lockfile, binary", async () => {
    const fx = () => fixture({ lock: "lockfileVersion: '6.0'\n" });
    notChecked(await run(fx(), { trusted: false, env: { AUDIT_PNPM_BIN: "" } }), "untrusted checkout");
    notChecked(await run(fx(), { env: { AUDIT_PNPM_BIN: "" } }), "unsupported pnpm-lock.yaml (6.0)");
  });

  test("without --trusted no pnpm starts", async () => {
    const r = await run(fixture(), { trusted: false });
    notChecked(r, "untrusted checkout");
    assert.deepEqual(r.events, []);
  });

  test("no pnpm on PATH is not installed, whatever the repo's node_modules holds", async () => {
    notChecked(await run(fixture(), { env: { AUDIT_PNPM_BIN: "" } }), "pnpm not installed");
    const fx = fixture();
    fs.mkdirSync(path.join(fx.repo, "node_modules", ".bin"), { recursive: true });
    fs.symlinkSync(FAKE, path.join(fx.repo, "node_modules", ".bin", "pnpm"));
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "audit-path-"));
    const r = await run(fx, { env: { AUDIT_PNPM_BIN: undefined, PATH: empty } });
    notChecked(r, "pnpm not installed");
    assert.deepEqual(r.events, []);
  });

  test("a pnpm on a PATH entry inside the checkout is not run", async () => {
    const fx = fixture();
    const binDir = path.join(fx.repo, "node_modules", ".bin");
    const marker = path.join(path.dirname(fx.repo), "ran");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "pnpm"), `#!/bin/sh\necho planted >> '${marker}'\necho 9.9.9\n`, { mode: 0o755 });
    const PATH = [binDir, isolatedPathDir()].join(path.delimiter);
    notChecked(await run(fx, { env: { AUDIT_PNPM_BIN: undefined, PATH } }), "pnpm not installed");
    assert.equal(fs.existsSync(marker), false, "the checkout's pnpm ran");
  });

  test("a pnpm that cannot start is a failed command", async () => {
    const r = await run(fixture(), { env: { AUDIT_PNPM_BIN: "/no/such/pnpm" } });
    assert.match(r.out.reason, /^pnpm --version failed: .*ENOENT/);
  });

  test("a second run over a result keeps it and asks nothing", async () => {
    const fx = fixture();
    const first = await run(fx);
    const second = await run(fx);
    assert.equal(second.status, 0);
    assert.equal(second.text, first.text);
    assert.equal(second.last, "dependencies: ran, 2 findings");
    assert.equal(second.events.length, first.events.length);
    fs.writeFileSync(path.join(fx.state, "dependencies.json"), '{"status":"ra');
    assert.equal((await run(fx)).out.status, "ran", "a torn file is written again");
  });

  test("a second run over a not-checked result keeps it and asks nothing, even when pnpm would answer by now", async () => {
    const fx = fixture();
    const first = await run(fx, { pnpm: { audit: [{ stderr: "boom\n", exit: 1 }] } });
    notChecked(first, "pnpm audit failed: boom");
    const second = await run(fx);
    notChecked(second, "pnpm audit failed: boom");
    assert.equal(second.text, first.text);
    assert.equal(second.events.length, first.events.length);
  });

  test("a workspace outside the audited directory, or without a package.json, is cited at the root manifest", async () => {
    const outside = fixture({ lock: LOCK.replace("apps/web:", "../lib:") });
    const lib = path.join(outside.repo, "..", "lib");
    fs.mkdirSync(lib);
    fs.copyFileSync(path.join(outside.repo, "apps", "web", "package.json"), path.join(lib, "package.json"));
    const missing = fixture();
    fs.rmSync(path.join(missing.repo, "apps", "web", "package.json"));
    for (const [name, fx] of Object.entries({ outside, missing })) {
      const r = await run(fx);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      const vite = r.out.findings.find((f) => f.key === "deps:vite");
      assert.deepEqual([vite?.file, vite?.line], ["package.json", 1], name);
    }
  });

  test("a workspace whose folder name starts with two dots is inside, and is cited at its own manifest", async () => {
    const fx = fixture({ lock: LOCK.replace("apps/web:", "..web:") });
    fs.mkdirSync(path.join(fx.repo, "..web"));
    fs.copyFileSync(path.join(fx.repo, "apps", "web", "package.json"), path.join(fx.repo, "..web", "package.json"));
    const r = await run(fx);
    assert.equal(r.status, 0, r.stderr);
    const vite = r.out.findings.find((f) => f.key === "deps:vite");
    assert.deepEqual([vite?.file, vite?.line], ["..web/package.json", 3]);
  });

  test("bad usage exits 2 with the usage line", async () => {
    const fx = fixture();
    for (const args of [[], [fx.repo], ["--state", fx.state], [fx.repo, "--state", fx.state, "--nope"], [fx.repo, "extra", "--state", fx.state]]) {
      const r = await node([CLI, ...args], cliEnv({ AUDIT_PNPM_BIN: "" }));
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /^usage: dependencies\.mjs <repo> --state <dir> \[--trusted\]/);
    }
    assert.equal(fs.existsSync(fx.state), false);
  });

  test("called through a symlink it still runs", async () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-deps-link-")), "audit");
    fs.symlinkSync(path.join(HERE, ".."), link);
    assert.equal((await run(fixture(), { cli: path.join(link, "dependencies.mjs") })).out.status, "ran");
  });
});
