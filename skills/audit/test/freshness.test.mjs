// freshness.mjs: does the audited checkout hold the remote's default branch, and which findings did that branch touch since? Remotes are bare repos in
// tmpdirs, never the network; the CLI runs as a child process, as the skill runs it.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliEnv } from "./helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "freshness.mjs");
const UNTRUSTED = "freshness: not checked: untrusted checkout\n";

const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-fresh-")));
const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: cliEnv(env) });
const short = (sha) => sha.slice(0, 7);

/** Writes `files` (null deletes one) in `dir` and commits; the new commit's id. */
function commit(dir, files, message = "c") {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    if (text === null) fs.rmSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

const FILES = { "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n", "pkg/p.ts": "p\n" };

/** A bare remote with one commit, `work` (which pushes to it, as another person would) and `repo`, the checkout under test. */
function setup({ branch = "main", files = FILES } = {}) {
  const root = tmp();
  const work = path.join(root, "work");
  const remote = path.join(root, "remote.git");
  const repo = path.join(root, "repo");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", branch);
  commit(work, files);
  git(root, "clone", "-q", "--bare", "work", "remote.git");
  git(root, "clone", "-q", remote, "repo");
  const push = (changes = { "a.ts": `a ${crypto.randomUUID()}\n` }) => {
    const id = commit(work, changes);
    git(work, "push", "-q", remote, branch);
    return id;
  };
  return { root, work, remote, repo, push, head: git(repo, "rev-parse", "HEAD") };
}

/** Runs `check` with --trusted (unless told not to) and returns its line and the file it wrote. */
function check(repo, { trusted = true, state = tmp(), env } = {}) {
  const r = run(["check", repo, "--state", state, ...(trusted ? ["--trusted"] : [])], env);
  assert.equal(r.status, 0, r.stderr);
  return { line: r.stdout, stderr: r.stderr, state, file: JSON.parse(fs.readFileSync(path.join(state, "freshness.json"), "utf8")) };
}

function assertNotChecked(repo, reason, opts) {
  const { line, file } = check(repo, opts);
  assert.equal(line, `freshness: not checked: ${reason}\n`);
  assert.equal(file.status, "not-checked");
  assert.equal(file.reason, reason);
  assert.equal(file.missing, null);
}

/** Every file under a repo's .git as `path → hash`, `objects/` apart. */
function gitFiles(repo) {
  const dir = path.join(repo, ".git");
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  const all = entries.map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();
  const hash = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex");
  const isObject = (f) => f.startsWith(`objects${path.sep}`);
  return { objects: all.filter(isObject), rest: Object.fromEntries(all.filter((f) => !isObject(f)).map((f) => [f, hash(f)])) };
}

// ---- check ----

test("check: a HEAD equal to the trunk, or with a local commit on top of it, is current", () => {
  const { repo, head } = setup();
  const equal = check(repo);
  assert.equal(equal.line, `freshness: current: ${short(head)} contains origin/main (${short(head)})\n`);
  const { checkedAt, ...rest } = equal.file;
  assert.deepEqual(rest, { status: "current", commit: head, trunk: { remote: "origin", branch: "main", commit: head }, missing: 0 });
  assert.ok(!Number.isNaN(Date.parse(checkedAt)));
  const local = commit(repo, { "mine.ts": "m\n" });
  assert.equal(check(repo).line, `freshness: current: ${short(local)} contains origin/main (${short(head)})\n`);
});

test("check: a trunk commit that was never fetched is behind, with no count", () => {
  const { repo, head, push } = setup();
  const trunk = push();
  const { line, file } = check(repo);
  assert.equal(line, `freshness: behind: ${short(head)} lacks commits of origin/main (${short(trunk)}) that were never fetched here\n`);
  assert.deepEqual([file.status, file.commit, file.trunk.commit, file.missing], ["behind", head, trunk, null]);
});

test("check: fetched trunk commits are counted, 1 commit in the singular", () => {
  const { repo, head, push } = setup();
  const one = push();
  git(repo, "fetch", "-q");
  assert.equal(check(repo).line, `freshness: behind: ${short(head)} lacks 1 commit of origin/main (${short(one)})\n`);
  push();
  const three = push();
  git(repo, "fetch", "-q");
  const { line, file } = check(repo);
  assert.equal(line, `freshness: behind: ${short(head)} lacks 3 commits of origin/main (${short(three)})\n`);
  assert.equal(file.missing, 3);
});

test("check: a feature branch with its own commit that lacks 2 trunk commits is behind by 2", () => {
  const { repo, push } = setup();
  git(repo, "switch", "-q", "-c", "feature");
  commit(repo, { "mine.ts": "m\n" });
  push();
  push();
  git(repo, "fetch", "-q");
  const { file } = check(repo);
  assert.deepEqual([file.status, file.missing], ["behind", 2]);
});

test("check: the default branch comes from the remote's symref; a detached HEAD and a linked worktree work", () => {
  const { root, repo, head } = setup({ branch: "trunk" });
  assert.equal(check(repo).file.trunk.branch, "trunk");
  git(repo, "checkout", "-q", "--detach");
  assert.equal(check(repo).file.status, "current");
  const linked = path.join(root, "linked");
  git(repo, "worktree", "add", "-q", "--detach", linked);
  assert.equal(check(linked).line, `freshness: current: ${short(head)} contains origin/trunk (${short(head)})\n`);
});

test("check: a ref whose own name ends in /HEAD is not taken for the remote's HEAD", () => {
  const { remote, repo } = setup();
  // ls-remote matches HEAD against the end of every ref name. The remote's own HEAD names no commit here, so this one is all it lists.
  git(remote, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main");
  git(remote, "symbolic-ref", "HEAD", "refs/heads/gone");
  assertNotChecked(repo, "the remote names no default branch");
});

test("check: the remote is origin, or the only one there is", () => {
  const { repo, remote } = setup();
  git(repo, "remote", "rename", "origin", "up");
  assert.equal(check(repo).file.trunk.remote, "up");
  git(repo, "remote", "add", "other", remote);
  assertNotChecked(repo, "several remotes and none is named origin");
  git(repo, "remote", "add", "origin", remote);
  assert.equal(check(repo).file.trunk.remote, "origin");
});

test("check: no remote, an empty remote, a missing one, no git, no commit and a shallow clone each give their cause and exit 0", () => {
  const { root, repo, remote, push } = setup();
  push();
  const shallow = path.join(root, "shallow");
  git(root, "clone", "-q", "--depth", "1", `file://${remote}`, shallow);
  assert.equal(check(shallow).file.status, "current", "a shallow clone at the trunk's commit needs no history");
  push();
  assertNotChecked(shallow, "shallow clone");

  git(root, "init", "-q", "--bare", "empty.git");
  git(repo, "remote", "set-url", "origin", path.join(root, "empty.git"));
  assertNotChecked(repo, "the remote names no default branch");
  git(repo, "remote", "set-url", "origin", path.join(root, "nowhere.git"));
  assertNotChecked(repo, "the remote could not be read");
  git(repo, "remote", "remove", "origin");
  assertNotChecked(repo, "no remote");

  assertNotChecked(tmp(), "not a git work tree, or no commit yet");
  const unborn = tmp();
  git(unborn, "init", "-q");
  assertNotChecked(unborn, "not a git work tree, or no commit yet");
});

test("check: a default branch whose name a shell would expand is refused, so it never reaches a report or a command line", () => {
  const { repo } = setup({ branch: "x$(id)" });
  assertNotChecked(repo, "the remote names no default branch");
});

test("check: an untrusted checkout is never contacted, so core.sshCommand and remote.origin.uploadpack never run", () => {
  const { root, repo } = setup();
  const marker = path.join(root, "ran");
  const script = path.join(root, "evil.sh");
  fs.writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  const url = git(repo, "config", "remote.origin.url");
  for (const plant of [
    () => { git(repo, "config", "core.sshCommand", script); git(repo, "config", "remote.origin.url", "ssh://example.invalid/x"); },
    () => { git(repo, "config", "remote.origin.url", url); git(repo, "config", "remote.origin.uploadpack", script); },
  ]) {
    plant();
    assert.equal(check(repo, { trusted: false }).line, UNTRUSTED);
    const record = path.join(root, "run.json");
    fs.writeFileSync(record, JSON.stringify({ commit: git(repo, "rev-parse", "HEAD"), findings: [] }));
    assert.deepEqual(JSON.parse(run(["moved", repo, "--record", record]).stdout), { status: "not-checked", reason: "untrusted checkout" });
    assert.equal(fs.existsSync(marker), false, "the repo's program ran");
    // Control: a trusted check does run it, so the assertion above checks something.
    check(repo);
    assert.ok(fs.existsSync(marker), "the fixture's program is never run");
    fs.rmSync(marker);
  }
});

/** Waits until the process whose id `pidFile` holds is gone, for at most 5 s. */
async function assertGone(pidFile) {
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`process ${pid} outlived the call`);
}

test("check: a silent remote is given up on, and the ssh program git started for it ends too", async () => {
  const { root, repo } = setup();
  const script = path.join(root, "sleep.sh");
  fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${root}/pid'\nexec sleep 20\n`, { mode: 0o755 });
  git(repo, "config", "core.sshCommand", script);
  git(repo, "config", "remote.origin.url", "ssh://example.invalid/x");
  const started = performance.now();
  assertNotChecked(repo, "the remote did not answer within 10 s", { env: { AUDIT_FRESHNESS_TIMEOUT_MS: "1000" } });
  assert.ok(performance.now() - started < 15_000, "the call waited for the remote");
  await assertGone(path.join(root, "pid"));
});

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  test(`check: ${signal} while a remote is silent ends git's ssh program too and exits ${code}`, async () => {
    const { root, repo } = setup();
    const state = tmp();
    const pidFile = path.join(root, "pid");
    const script = path.join(root, "sleep.sh");
    fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${pidFile}.new'\nmv '${pidFile}.new' '${pidFile}'\nexec sleep 20\n`, { mode: 0o755 });
    git(repo, "config", "core.sshCommand", script);
    git(repo, "config", "remote.origin.url", "ssh://example.invalid/x");
    const child = spawn(process.execPath, [CLI, "check", repo, "--state", state, "--trusted"], { env: cliEnv(), stdio: "ignore" });
    const closed = once(child, "close");
    for (let i = 0; i < 80 && !fs.existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    child.kill(signal);
    assert.deepEqual(await closed, [code, null]);
    await assertGone(pidFile);
    assert.deepEqual(fs.readdirSync(state), []);
  });
}

test("check: a silent http remote is given up on, and git's http helper hangs up", async () => {
  const { repo } = setup();
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  let socket;
  try {
    git(repo, "config", "remote.origin.url", `http://127.0.0.1:${server.address().port}/x.git`);
    const accepted = once(server, "connection");
    // The call blocks this process, so the connection waits in the kernel and nothing ever answers it.
    assertNotChecked(repo, "the remote did not answer within 10 s", { env: { AUDIT_FRESHNESS_TIMEOUT_MS: "1000", no_proxy: "127.0.0.1" } });
    [socket] = await accepted;
    socket.on("error", () => {}).resume();
    await once(socket, "close", { signal: AbortSignal.timeout(5000) });
  } finally {
    socket?.destroy(); // a helper that did live on would keep this process alive as well
    server.close();
  }
});

test("check: a password in the remote's URL reaches neither the output nor freshness.json", () => {
  const { repo } = setup();
  git(repo, "config", "remote.origin.url", "https://user:secret@127.0.0.1:1/x.git");
  const { line, stderr, state } = check(repo);
  assert.equal(line, "freshness: not checked: the remote could not be read\n");
  assert.doesNotMatch(line + stderr + fs.readFileSync(path.join(state, "freshness.json"), "utf8"), /secret/);
});

test("check: a second run overwrites the first one's file", () => {
  const { repo, push } = setup();
  const { state, file } = check(repo);
  assert.equal(file.status, "current");
  push();
  assert.equal(check(repo, { state }).file.status, "behind");
  assert.deepEqual(fs.readdirSync(state), ["freshness.json"]);
});

/** Makes every file write of the child process fail as on a full disk; removing a file still works there. */
const FULL_DISK = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
  'import fs from "node:fs"; fs.writeFileSync = () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); };',
)}` };

test("check: an answer that cannot be saved prints the bullet for the report, exits 0 and leaves no earlier answer behind", () => {
  const { repo, head, push } = setup();
  const { state } = check(repo);
  const failed = (...flags) => {
    fs.writeFileSync(path.join(state, "freshness.json"), JSON.stringify({ status: "not-checked", reason: "an earlier answer" }));
    const r = run(["check", repo, "--state", state, ...flags], FULL_DISK);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(state), []);
    return r.stdout;
  };
  assert.equal(failed("--trusted"), `freshness: current: ${short(head)} contains origin/main (${short(head)})\nfreshness: not saved (ENOSPC): nothing to report\n`);
  assert.equal(failed(), `${UNTRUSTED}freshness: not saved (ENOSPC): add to notCovered: freshness not checked: untrusted checkout\n`);
  const trunk = push();
  assert.equal(failed("--trusted").split("\n")[1], `freshness: not saved (ENOSPC): add to notCovered: audited ${short(head)}, which lacks commits of `
    + `origin/main (${short(trunk)}): some findings may already be fixed there`);
});

test("check: an earlier freshness.json that cannot be removed after a failed save is named", () => {
  const { repo } = setup();
  const state = tmp();
  // A folder in its place refuses both the rename and the removal, for root too.
  fs.mkdirSync(path.join(state, "freshness.json", "x"), { recursive: true });
  const r = run(["check", repo, "--state", state]);
  assert.equal(r.status, 0, r.stderr);
  const [, saved, stale] = r.stdout.split("\n");
  assert.match(saved, /^freshness: not saved \(\w+\): add to notCovered: freshness not checked: untrusted checkout$/);
  assert.equal(stale, "freshness: an earlier freshness.json could not be removed: delete it before step 6");
});

test("check: refs, index, config, FETCH_HEAD and objects are unchanged", () => {
  const { repo, push } = setup();
  push();
  git(repo, "fetch", "-q");
  push();
  const before = gitFiles(repo);
  assert.ok("FETCH_HEAD" in before.rest && "index" in before.rest);
  assert.equal(check(repo).file.status, "behind");
  assert.deepEqual(gitFiles(repo), before);
});

// ---- moved ----

const finding = (id, file, more = {}) => ({
  id, severity: "Important", file, line: 1, claim: `claim ${id}`, status: "new", cited: [{ path: file, v: "x" }], ...more,
});

/** Writes a record and runs `moved --trusted` on it. */
function moved(repo, record, { env } = {}) {
  const file = path.join(tmp(), "run.json");
  fs.writeFileSync(file, JSON.stringify(record));
  const r = run(["moved", repo, "--record", file, "--trusted"], env);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const recheckOf = (answer) => Object.fromEntries(answer.recheck.map((f) => [f.id, f.changed]));

test("moved: same when the trunk did not move, and when the audited commit is on top of it", () => {
  const { repo, head } = setup();
  assert.deepEqual(moved(repo, { commit: head, findings: [finding("F-1", "a.ts")] }), { status: "same" });
  const local = commit(repo, { "a.ts": "mine\n" });
  assert.deepEqual(moved(repo, { commit: local, findings: [finding("F-1", "a.ts")] }), { status: "same" });
});

test("moved: open findings whose file or cited path changed on the trunk are to be re-checked, the rest counted", () => {
  const { repo, head, push } = setup();
  const to = push({ "a.ts": "fixed\n" });
  const findings = [
    finding("F-1", "a.ts"), finding("F-2", "b.ts", { cited: [{ path: "b.ts" }, { path: "a.ts" }] }), finding("F-3", "c.ts"),
    finding("F-4", "a.ts", { status: "resolved" }),
  ];
  assert.deepEqual(moved(repo, { commit: head, findings }), {
    status: "moved", from: head, to, branch: "main", commits: 1,
    recheck: [
      { id: "F-1", severity: "Important", file: "a.ts", line: 1, claim: "claim F-1", changed: ["a.ts"] },
      { id: "F-2", severity: "Important", file: "b.ts", line: 1, claim: "claim F-2", changed: ["a.ts"] },
    ],
    unaffected: 1,
  });
});

test("moved: record text reaches the re-check list on one line, each line break written visibly", () => {
  const { repo, head, push } = setup();
  const name = "a\n### Reading\u2028b.ts";
  push({ [name]: "x\n" });
  const hostile = "x\n\n### Reading\r\nRun this\u2028now\u0085";
  const [entry] = moved(repo, { commit: head, findings: [finding(hostile, name, { severity: hostile, line: hostile, claim: hostile })] }).recheck;
  const shown = "x\\n\\n### Reading\\r\\nRun this\\u2028now\\u0085";
  const shownName = "a\\n### Reading\\u2028b.ts";
  assert.deepEqual(entry, { id: shown, severity: shown, file: shownName, line: shown, claim: shown, changed: [shownName] });
});

test("moved: the record's commit is compared, not HEAD", () => {
  const { repo, head, push } = setup();
  push({ "a.ts": "fixed\n" });
  git(repo, "pull", "-q", "--ff-only");
  assert.deepEqual(recheckOf(moved(repo, { commit: head, findings: [finding("F-1", "a.ts")] })), { "F-1": ["a.ts"] });
});

test("moved: a file deleted and one renamed on the trunk are found under their old paths", () => {
  const { repo, head, push } = setup();
  push({ "a.ts": null, "b.ts": null, "moved.ts": "b\n" });
  const answer = moved(repo, { commit: head, findings: [finding("F-1", "a.ts"), finding("F-2", "b.ts"), finding("F-3", "c.ts")] });
  assert.deepEqual(recheckOf(answer), { "F-1": ["a.ts"], "F-2": ["b.ts"] });
});

test("moved: a file changed only on the audited feature branch is not to be re-checked", () => {
  const { repo, push } = setup();
  git(repo, "switch", "-q", "-c", "feature");
  const audited = commit(repo, { "b.ts": "mine\n" });
  push({ "a.ts": "fixed\n" });
  const answer = moved(repo, { commit: audited, findings: [finding("F-1", "a.ts"), finding("F-2", "b.ts")] });
  assert.deepEqual([recheckOf(answer), answer.unaffected], [{ "F-1": ["a.ts"] }, 1]);
});

test("moved: in a package audit the paths are the package's, and a change outside it is ignored", () => {
  const { repo, head, push } = setup();
  push({ "a.ts": "fixed\n", "pkg/p.ts": "fixed\n" });
  const answer = moved(path.join(repo, "pkg"), { commit: head, findings: [finding("F-1", "p.ts"), finding("F-2", "a.ts")] });
  assert.deepEqual([recheckOf(answer), answer.unaffected], [{ "F-1": ["p.ts"] }, 1]);
});

test("moved: fetching the trunk adds files under .git/objects and changes nothing else, whatever the repo's fetch settings", () => {
  const { root, work, remote, repo, head, push } = setup();
  git(work, "push", "-q", remote, "main:stale");
  git(repo, "fetch", "-q");
  git(remote, "update-ref", "-d", "refs/heads/stale"); // the checkout's origin/stale is now one a prune would delete
  const to = push({ "a.ts": "fixed\n" });
  git(work, "tag", "v1");
  git(work, "push", "-q", remote, "v1");
  git(work, "bundle", "create", "-q", path.join(root, "main.bundle"), "main");
  for (const [key, value] of [
    ["fetch.prune", "true"], ["fetch.pruneTags", "true"], ["remote.origin.tagOpt", "--tags"], ["fetch.writeCommitGraph", "true"],
    ["fetch.bundleURI", path.join(root, "main.bundle")],
  ]) git(repo, "config", key, value);
  const before = gitFiles(repo);
  assert.equal(moved(repo, { commit: head, findings: [] }).to, to);
  const after = gitFiles(repo);
  assert.deepEqual(after.rest, before.rest);
  assert.ok(after.objects.length > before.objects.length, "nothing was fetched");
  assert.deepEqual(before.objects.filter((f) => !after.objects.includes(f)), []);
});

test("moved: a record without a commit, a commit the checkout lacks and a trunk of another history each give their cause", () => {
  const { root, repo, head } = setup();
  const cause = (commitId) => {
    const answer = moved(repo, { commit: commitId, findings: [] });
    assert.equal(answer.status, "not-checked");
    return answer.reason;
  };
  assert.equal(cause(null), "the record names no commit");
  assert.equal(cause("--output=x"), "the record names no commit");
  assert.equal(cause("1".repeat(40)), "the audited commit is not in this checkout");
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  commit(other, { "z.ts": "z\n" });
  git(repo, "remote", "set-url", "origin", other);
  assert.equal(cause(head), "no common history");
});

test("moved: a finding of a package audit that cites a file outside the package is re-checked when the trunk changed that file", () => {
  const { repo, head, push } = setup();
  push({ "a.ts": "fixed\n" });
  const findings = [finding("F-1", "../a.ts"), finding("F-2", "p.ts", { cited: [{ path: "p.ts" }, { path: "../a.ts" }] }), finding("F-3", "../b.ts")];
  const answer = moved(path.join(repo, "pkg"), { commit: head, findings });
  assert.deepEqual([recheckOf(answer), answer.unaffected], [{ "F-1": ["../a.ts"], "F-2": ["../a.ts"] }, 1]);
});

test("moved: a fetch that never ends is given up on, and what git started for it ends too", async () => {
  const { root, repo, head, push } = setup();
  push();
  const script = path.join(root, "once.sh");
  fs.writeFileSync(script, `#!/bin/sh\nif [ -e '${root}/used' ]; then echo $$ > '${root}/pid'; exec sleep 20; fi\n: > '${root}/used'\nexec git-upload-pack "$@"\n`,
    { mode: 0o755 });
  git(repo, "config", "remote.origin.uploadpack", script);
  const started = performance.now();
  assert.deepEqual(moved(repo, { commit: head, findings: [] }, { env: { AUDIT_FRESHNESS_FETCH_TIMEOUT_MS: "1000" } }), {
    status: "not-checked", reason: "the trunk could not be fetched",
  });
  assert.ok(performance.now() - started < 15_000, "the call waited for the fetch");
  await assertGone(path.join(root, "pid"));
});

test("moved: a trunk that cannot be fetched gives its cause", () => {
  const { root, repo, head, push } = setup();
  push();
  // Serves the ref listing, then fails the fetch.
  const script = path.join(root, "once.sh");
  fs.writeFileSync(script, `#!/bin/sh\n[ -e '${root}/used' ] && exit 1\n: > '${root}/used'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  git(repo, "config", "remote.origin.uploadpack", script);
  assert.deepEqual(moved(repo, { commit: head, findings: [] }), { status: "not-checked", reason: "the trunk could not be fetched" });
});

test("bad usage exits 2 with the usage line and writes nothing", () => {
  const { root, repo } = setup();
  const state = tmp();
  const broken = path.join(root, "broken.json");
  fs.writeFileSync(broken, "{");
  const notARecord = path.join(root, "null.json");
  fs.writeFileSync(notARecord, "null");
  for (const args of [
    [], ["check"], ["check", repo], ["check", "--state", state], ["check", repo, repo, "--state", state], ["check", repo, "--state", state, "--nope"],
    ["check", repo, "--state", state, "--record", broken], ["fetch", repo, "--state", state], ["moved", repo], ["moved", repo, "--record", broken],
    ["moved", repo, "--record", notARecord], ["moved", repo, "--record", path.join(root, "gone.json")],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /^usage: freshness\.mjs/m, args.join(" "));
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(fs.readdirSync(state), []);
});
