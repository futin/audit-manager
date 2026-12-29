#!/usr/bin/env node
// freshness.mjs — does the audited checkout hold every commit of the remote's default branch (the trunk)? An audit of an older commit reports defects that
// are already fixed there. Built-ins and sibling modules only.
//
// CLI: freshness.mjs check <repo> --state <dir> [--trusted]
//        before the census: prints one `freshness:` line and writes <dir>/freshness.json, which runjson.mjs turns into a *Not covered* bullet;
//        when that file cannot be written, a `freshness: not saved` line carries the bullet for the session to report itself
//      freshness.mjs moved <repo> --record <run.json> [--trusted]
//        before filing: prints JSON, the record's open findings whose cited files the trunk changed since the audited commit
//
// Every answer exits 0, `not-checked` included: this check never blocks an audit. Bad usage, an unreadable record included, exits 2; 130, 143 or 129 when
// SIGINT, SIGTERM or SIGHUP stopped it.
//
// It is the one audit script that makes git network commands. The repo's own config can name programs those run (git.mjs lists them), so without --trusted
// no remote is contacted. A cause is always one of the fixed texts below, never git's stderr: it ends up in a committed report and may hold a URL with a
// password. `check` writes nothing in the repo; `moved` may fetch, and adds only files under .git/objects.
import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { gitSafe, spawnGitSafe } from "./git.mjs";
import { endGroupsOnStop, processGroups } from "./process-group.mjs";
import { OPEN_STATUSES } from "./run-schema.mjs";
import { oneLine } from "./source-paths.mjs";

const USAGE = "usage: freshness.mjs check <repo> --state <dir> [--trusted]\n       freshness.mjs moved <repo> --record <run.json> [--trusted]\n";
/** How long the remote may take to name its default branch, and to send its commits. Only the tests change them, so the cause names the default. */
const REMOTE_TIMEOUT_MS = Number(process.env.AUDIT_FRESHNESS_TIMEOUT_MS ?? 10_000);
const FETCH_TIMEOUT_MS = Number(process.env.AUDIT_FRESHNESS_FETCH_TIMEOUT_MS ?? 60_000);
/** What git and its ssh or http program get to end themselves after a timeout. */
const KILL_GRACE_MS = 2000;
/** A missing credential fails instead of waiting for input. GIT_SSH_COMMAND stays alone: it would override the user's own core.sshCommand. */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" };
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * A branch ref from the remote. It goes into a fetch refspec, where a `:` or a `*` would write local refs, so nothing git forbids in a ref name passes.
 * Neither does a character a shell expands inside double quotes: the name ends up in a report and in commands a session types.
 */
const BRANCH_REF = /^refs\/heads\/(?!.*(?:\.\.|@\{))([^\x00-\x20\x7f~^:?*[\\"$`]+)$/;

/** An answer that is a cause instead of a comparison. */
class NotChecked extends Error {}

const short = (id) => id.slice(0, 7);
const trunkName = (trunk) => `${trunk.remote}/${trunk.branch} (${short(trunk.commit)})`;
/** `3 commits of origin/main (def5678)`, without the number when it is unknown. */
const missingCommits = (missing, trunk) => `${missing === null ? "commits" : missing === 1 ? "1 commit" : `${missing} commits`} of ${trunkName(trunk)}`;

const git = (repo, args, opts) => gitSafe(repo, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024, ...opts });

/** `git <args>`'s output, trimmed; null when it fails. */
function gitOrNull(repo, args) {
  try {
    return git(repo, args).trim();
  } catch {
    return null;
  }
}

/** For a git command that answers with its exit code: true on 0, false on 1. Any other failure is no answer. */
function gitSays(repo, args) {
  try {
    git(repo, args);
    return true;
  } catch (err) {
    if (err.status === 1) return false;
    throw new NotChecked("git could not compare the commits");
  }
}

const hasObject = (repo, id) => gitSays(repo, ["cat-file", "-e", id]);
const contains = (repo, commit, ancestor) => gitSays(repo, ["merge-base", "--is-ancestor", ancestor, commit]);

function countCommits(repo, from, to) {
  const n = gitOrNull(repo, ["rev-list", "--count", `${from}..${to}`]);
  if (n === null) throw new NotChecked("git could not compare the commits");
  return Number(n);
}

function headOf(repo) {
  const head = gitOrNull(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head) throw new NotChecked("not a git work tree, or no commit yet");
  return head;
}

/** The git commands contacting a remote now, each leading its own process group: git does not end the ssh or http program it started when it is ended. */
const groups = processGroups();

/**
 * A git command that contacts the remote, to its end: its stdout, or a rejection with `timedOut`. A timeout sends the whole group SIGTERM, so that git can
 * remove its temporary pack, and then kills what is left.
 */
function remoteGit(repo, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawnGitSafe(repo, args, { env: { ...process.env, ...NO_PROMPT }, stdio: ["ignore", "pipe", "ignore"], detached: true });
    groups.track(child.pid);
    let out = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      groups.terminate(child.pid, KILL_GRACE_MS);
    }, timeout);
    const done = (status) => {
      clearTimeout(timer);
      groups.release(child.pid);
      if (status === 0 && !timedOut) resolve(out);
      else reject(Object.assign(new Error("git failed"), { timedOut }));
    };
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.once("error", () => done(null));
    child.once("close", done);
  });
}

/** The default branch of the remote named `origin`, or of the only remote, and its commit there now: `{ remote, branch, commit }`. */
async function findTrunk(repo, trusted) {
  const remotes = (gitOrNull(repo, ["remote"]) ?? "").split("\n").filter(Boolean);
  if (remotes.length === 0) throw new NotChecked("no remote");
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (remote !== "origin" && remotes.length > 1) throw new NotChecked("several remotes and none is named origin");
  if (!trusted) throw new NotChecked("untrusted checkout");
  let out;
  try {
    out = await remoteGit(repo, ["ls-remote", "--symref", "--", remote, "HEAD"], REMOTE_TIMEOUT_MS);
  } catch (err) {
    throw new NotChecked(err.timedOut ? "the remote did not answer within 10 s" : "the remote could not be read");
  }
  // `HEAD` also matches the end of any other ref's name, so only a line for exactly that name counts.
  const values = out.split("\n").map((l) => l.split("\t")).filter(([, name]) => name === "HEAD").map(([value]) => value);
  const branch = values.find((v) => v.startsWith("ref: "))?.slice("ref: ".length).match(BRANCH_REF)?.[1];
  const commit = values.find((v) => COMMIT_ID.test(v));
  if (!branch || !commit) throw new NotChecked("the remote names no default branch");
  return { remote, branch, commit };
}

/** Throws in a shallow clone: its history is cut off, so git would call a commit missing that is only not there to see. */
function assertFullHistory(repo) {
  if (gitOrNull(repo, ["rev-parse", "--is-shallow-repository"]) !== "false") throw new NotChecked("shallow clone");
}

/** freshness.json without `checkedAt`: whether HEAD contains the trunk's commit. It never fetches. */
export async function checkFreshness(repo, { trusted = false } = {}) {
  let commit = null;
  let trunk = null;
  const answer = (status, missing) => ({ status, commit, trunk, missing });
  try {
    commit = headOf(repo);
    trunk = await findTrunk(repo, trusted);
    if (commit === trunk.commit) return answer("current", 0);
    assertFullHistory(repo);
    if (!hasObject(repo, trunk.commit)) return answer("behind", null); // a full clone that lacks the object cannot contain it
    if (contains(repo, commit, trunk.commit)) return answer("current", 0);
    return answer("behind", countCommits(repo, commit, trunk.commit));
  } catch (err) {
    if (!(err instanceof NotChecked)) throw err;
    return { ...answer("not-checked", null), reason: err.message };
  }
}

/** The line `check` prints for a checkFreshness answer. */
function freshnessLine({ status, commit, trunk, missing, reason }) {
  if (status === "not-checked") return `freshness: not checked: ${reason}`;
  if (status === "current") return `freshness: current: ${short(commit)} contains ${trunkName(trunk)}`;
  return `freshness: behind: ${short(commit)} lacks ${missingCommits(missing, trunk)}${missing === null ? " that were never fetched here" : ""}`;
}

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isCommitId = (value) => typeof value === "string" && COMMIT_ID.test(value);

/**
 * The *Not covered* bullet for `<state>/freshness.json`; null for a current checkout and for anything that is no answer of `check`. One that says `behind`
 * or `not-checked` always gets a bullet: what it lacks is left out of the text, never the fact itself. `audited` is the commit the record audits: HEAD can
 * move after the check, and then `behind` and `current` say nothing about that commit. The cause of a `not-checked` holds for either.
 */
export function freshnessBullet(freshness, audited) {
  if (freshness?.status === "not-checked") return `freshness not checked: ${isText(freshness.reason) ? freshness.reason : "no cause recorded"}`;
  if (freshness?.status !== "behind" && freshness?.status !== "current") return null;
  const { status, commit, trunk, missing } = freshness;
  if (isCommitId(commit) && isCommitId(audited) && commit !== audited) {
    return `freshness not checked: HEAD moved from ${short(commit)} to ${short(audited)} after the check`;
  }
  if (status === "current") return null;
  const named = isCommitId(commit) && isText(trunk?.remote) && isText(trunk.branch) && isCommitId(trunk.commit);
  const lacks = named
    ? `audited ${short(commit)}, which lacks ${missingCommits(Number.isInteger(missing) && missing > 0 ? missing : null, trunk)}`
    : "the audited commit lacks commits of the remote's default branch";
  return `${lacks}: some findings may already be fixed there`;
}

/**
 * Writes `<state>/freshness.json`. A failure returns the lines that tell the session what to put in the report instead, and removes an earlier check's file,
 * which runjson.mjs would take for this answer.
 */
function saveAnswer(state, answer) {
  const file = path.join(state, "freshness.json");
  try {
    writeAtomic(file, `${JSON.stringify({ ...answer, checkedAt: new Date().toISOString() }, null, 2)}\n`);
    return "";
  } catch (err) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // named below when it is still there
    }
    const bullet = freshnessBullet(answer);
    const left = fs.existsSync(file) ? "freshness: an earlier freshness.json could not be removed: delete it before step 6\n" : "";
    return `freshness: not saved (${err.code ?? "write failed"}): ${bullet ? `add to notCovered: ${bullet}` : "nothing to report"}\n${left}`;
  }
}

/**
 * Gets the trunk's commits when the checkout lacks them. No branch, tag, remote-tracking ref, FETCH_HEAD, index or work-tree file is written: every setting
 * and flag here turns off one that would be (an empty fetch.bundleURI, the refs/bundles/ a configured bundle leaves).
 */
async function fetchTrunk(repo, { remote, branch, commit }) {
  const args = [
    "-c", "fetch.writeCommitGraph=false", "-c", "fetch.bundleURI=",
    "fetch", "--quiet", "--no-tags", "--no-prune", "--no-prune-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules", "--refmap=",
    "--", remote, `refs/heads/${branch}`,
  ];
  try {
    await remoteGit(repo, args, FETCH_TIMEOUT_MS);
  } catch {
    throw new NotChecked("the trunk could not be fetched");
  }
  // The trunk can move between ls-remote and the fetch; a rewritten one no longer holds the first id.
  if (!hasObject(repo, commit)) throw new NotChecked("the trunk could not be fetched");
}

/** The record's commit as a full id in this checkout. */
function auditedCommit(repo, commit) {
  if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/.test(commit)) throw new NotChecked("the record names no commit");
  const full = gitOrNull(repo, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
  if (!full) throw new NotChecked("the audited commit is not in this checkout");
  return full;
}

/** Which of the record's open findings cite a file the trunk changed since the audited commit; `{ status: "same" }` when that commit contains the trunk. */
export async function movedSince(repo, record, { trusted = false } = {}) {
  try {
    headOf(repo);
    const from = auditedCommit(repo, record.commit);
    const trunk = await findTrunk(repo, trusted);
    const to = trunk.commit;
    if (from === to) return { status: "same" };
    assertFullHistory(repo);
    if (!hasObject(repo, to)) await fetchTrunk(repo, trunk);
    if (contains(repo, from, to)) return { status: "same" };
    if (!gitSays(repo, ["merge-base", from, to])) throw new NotChecked("no common history");
    // Since the merge base: a file only the audited branch changed got no fix on the trunk, so its findings are filed as they are.
    // Paths from the repo's root, and the record's resolved to match: a package audit can cite a file outside its package, as `../server/x.ts`.
    const prefix = gitOrNull(repo, ["rev-parse", "--show-prefix"]);
    const diff = gitOrNull(repo, ["diff", "--name-only", "--no-renames", "--no-relative", "-z", `${from}...${to}`]);
    if (prefix === null || diff === null) throw new NotChecked("git could not compare the commits");
    const changedOnTrunk = new Set(diff.split("\0"));
    const movedOnTrunk = (cited) => typeof cited === "string" && changedOnTrunk.has(path.posix.join(prefix, cited));
    // These go into a re-check agent's prompt, and the record is the checkout's own, so no string of it may start a line there.
    const shown = (value) => (typeof value === "string" ? oneLine(value) : value);
    const recheck = [];
    let unaffected = 0;
    for (const { id, severity, file, line, claim, status, cited } of Array.isArray(record.findings) ? record.findings : []) {
      if (!OPEN_STATUSES.has(status)) continue;
      const changed = [...new Set([file, ...(cited ?? []).map((c) => c.path)])].filter(movedOnTrunk);
      if (changed.length) {
        recheck.push({ id: shown(id), severity: shown(severity), file: shown(file), line: shown(line), claim: shown(claim), changed: changed.map(shown) });
      }
      else unaffected++;
    }
    return { status: "moved", from, to, branch: trunk.branch, commits: countCommits(repo, from, to), recheck, unaffected };
  } catch (err) {
    if (!(err instanceof NotChecked)) throw err;
    return { status: "not-checked", reason: err.message };
  }
}

/** The run record at `file`; null when it cannot be read, or holds no JSON object. */
function readRecord(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    return record !== null && typeof record === "object" && !Array.isArray(record) ? record : null;
  } catch {
    return null;
  }
}

async function main(argv) {
  const args = parseCli(argv, { state: { type: "string" }, record: { type: "string" }, trusted: { type: "boolean" } });
  const [command, repo, ...extra] = args?.positionals ?? [];
  const { state, record: recordFile, trusted } = args?.values ?? {};
  if (repo && extra.length === 0 && command === "check" && state && recordFile === undefined) {
    endGroupsOnStop(groups);
    const answer = await checkFreshness(repo, { trusted });
    process.stdout.write(`${freshnessLine(answer)}\n`);
    process.stdout.write(saveAnswer(state, answer));
    return 0;
  }
  if (repo && extra.length === 0 && command === "moved" && recordFile && state === undefined) {
    const record = readRecord(recordFile);
    if (record) {
      endGroupsOnStop(groups);
      process.stdout.write(`${JSON.stringify(await movedSince(repo, record, { trusted }), null, 2)}\n`);
      return 0;
    }
    process.stderr.write(`freshness: ${recordFile} is not a readable run record\n`);
  }
  process.stderr.write(USAGE);
  return 2;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
