// git.mjs — the one git runner for skills/audit/*.mjs. Built-ins only.
//
// An audited checkout is untrusted input, and git runs code its own config and .git directory name. gitSafe closes every such path the commands
// below reach, on the command line (command scope beats the repo's local scope) and in the environment, so the census, scope and ledger never
// execute the checkout's code:
//   - `core.fsmonitor`, run on every index refresh (status, diff, ls-files, add): `-c core.fsmonitor=false`.
//   - hooks: status, diff and add write the index after a stat refresh and then run `post-index-change`, from .git/hooks or any directory
//     `core.hooksPath` names: `-c core.hooksPath=/dev/null`, which no hook resolves under, so every hook is off.
//   - a `filter.<d>.clean`/`process` driver on any file an attribute routes through it (status, diff, hash-object, add): see below.
//   - `gpg.program` (and `gpg.<format>.program`) under `log.showSignature` for any commit carrying a `gpgsig` header, which a checkout can forge:
//     `-c log.showSignature=false`.
//   - lazy fetch: in a partial clone, reading a missing object (show, cat-file, rev-parse <c>:<path>, diff -M) fetches it from the promisor remote,
//     which runs `core.sshCommand`, a remote helper or an `ext::` command the repo's config names: `GIT_NO_LAZY_FETCH=1` (git 2.44+). The read
//     then fails instead, which every caller already treats as "unknown".
// A sweep (fix loop 2 of backlog #54) set every config key `git help --config` lists as naming a program, every hook name, local trace2 targets and
// a promisor remote, and ran each argv this skill uses: nothing else fired. The keys that stayed silent (core.pager, pager.*, diff.<d>.textconv and
// .command, diff.external, merge.<d>.driver, core.editor, core.askPass, credential.helper, core.alternateRefsCommand, …) are only read by output
// to a terminal, patch output, merges, editors or network commands, none of which these calls make.
// A new git call, or new flags on an old one, must be checked against every key and hook named above before it ships: the tests catch a direct spawn,
// not a new argv.
//
// Filter drivers are neutralised only when the repo's own config (scope `local` or `worktree`, an include.path pulled in from local config included)
// defines them: system and global drivers are the user's own — git-lfs usually lives there — and stay on. They are overridden with `--config-env`,
// not `-c`: `-c` splits its argument at the first `=`, so a driver named `a=b` could not be addressed, while `--config-env` splits at the last.
//
// The overrides are only as good as the listing they come from, and the checkout controls what that listing prints and reads. So a listing that fails
// for any reason but "no filter keys" (too long, too slow, a config git cannot parse, a git too old for `--show-scope`) stops the call: gitSafe throws
// that error and the command never starts without its overrides. A repo with so many drivers that the overrides do not fit on a command line makes the
// command itself throw `E2BIG`, which refuses the repo as well. Still open: a driver whose name is not valid UTF-8 is listed, but its name does not
// survive the decoding, so the override addresses another name and the checkout's command runs.
//
// Time: every gitSafe call ends. A config can name a file that never answers (`include.path` on a FIFO), so the caller's `timeout`, or TOTAL_TIMEOUT_MS
// without one, covers the listing and the command together, and both are ended with SIGKILL. A process stuck in the kernel, as on a dead network mount,
// cannot be killed by any timeout.
//
// Submodules: a command that checks a submodule's work tree (status, diff, `add` of a gitlink path) runs a child git inside it. That child inherits
// these overrides, so the fixed ones hold there too, but it also reads the submodule's own config (.git/modules/<name>/config), and a driver named
// only there gets no override. So no caller may let git look inside a submodule's work tree: scope-plan.mjs passes `--ignore-submodules=dirty` to its
// status and diff, and merge-ledger.mjs only ever `add`s a path it has just written a regular file to. ls-files, log, show, hash-object, rev-parse
// and cat-file never recurse.
import { execFileSync } from "node:child_process";
import path from "node:path";

const EMPTY_VAR = "AUDIT_GIT_EMPTY";
const FALSE_VAR = "AUDIT_GIT_FALSE";
const FIXED = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
/** What a gitSafe call may take in all when its caller sets no `timeout`. */
const TOTAL_TIMEOUT_MS = 120_000;
/** The most the driver listing may take of that, or of the caller's `timeout`. */
const LISTING_TIMEOUT_MS = 10_000;
const LISTING_MAX_BUFFER = 256 * 1024 * 1024;
const driverCache = new Map();

/**
 * The filter driver names the repo at `repoRoot` defines in its own config, from one `git config --show-scope --get-regexp` (which reads no index and
 * runs nothing), memoised per resolved root. [] when it finds none; throws execFileSync's own error when the listing fails, and then remembers nothing,
 * so a long-lived caller can ask again.
 * @param {string} repoRoot
 * @param {{ timeout?: number }} [opts] `timeout` in ms, capped at LISTING_TIMEOUT_MS, which is also the default
 * @returns {string[]}
 */
export function localFilterDrivers(repoRoot, { timeout } = {}) {
  const key = path.resolve(repoRoot);
  if (driverCache.has(key)) return driverCache.get(key);
  let out = "";
  try {
    out = execFileSync("git", ["-C", key, "config", "--show-scope", "--name-only", "--get-regexp", "^filter\\."], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: LISTING_MAX_BUFFER,
      timeout: Math.min(timeout || LISTING_TIMEOUT_MS, LISTING_TIMEOUT_MS),
      killSignal: "SIGKILL",
    });
  } catch (err) {
    if (err.status !== 1) throw err; // exit 1 = no filter keys at all
  }
  const drivers = new Set();
  for (const line of out.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const scope = line.slice(0, tab);
    const name = line.slice(tab + 1);
    if (scope !== "local" && scope !== "worktree") continue;
    const last = name.lastIndexOf(".");
    // `filter.clean` names no driver; `filter..clean` names the driver "", which git runs like any other.
    if (!name.startsWith("filter.") || last < "filter.".length) continue;
    drivers.add(name.slice("filter.".length, last));
  }
  const list = [...drivers].sort();
  driverCache.set(key, list);
  return list;
}

/**
 * The global options gitSafe puts before the subcommand for `repoRoot`.
 * @param {string} repoRoot
 * @param {{ timeout?: number }} [opts] localFilterDrivers' own
 * @returns {string[]}
 */
export function hardening(repoRoot, opts) {
  const args = [...FIXED];
  for (const driver of localFilterDrivers(repoRoot, opts)) {
    for (const [field, envVar] of [["clean", EMPTY_VAR], ["process", EMPTY_VAR], ["smudge", EMPTY_VAR], ["required", FALSE_VAR]]) {
      args.push(`--config-env=filter.${driver}.${field}=${envVar}`);
    }
  }
  return args;
}

/**
 * Runs `git -C <repoRoot> <hardening> <args>` through execFileSync and returns what it returns; throws exactly as it does, whether the driver listing or
 * the command failed. `opts` are execFileSync's (`encoding`, `maxBuffer`, `stdio`, `timeout`, `killSignal`, `input`, `env`); `cwd` is meaningless here,
 * since `-C` replaces it. `timeout` bounds the listing and the command together, and none, or 0, means TOTAL_TIMEOUT_MS.
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptions} [opts]
 */
export function gitSafe(repoRoot, args, opts = {}) {
  const env = { ...(opts.env ?? process.env), [EMPTY_VAR]: "", [FALSE_VAR]: "false", GIT_NO_LAZY_FETCH: "1" };
  const total = opts.timeout || TOTAL_TIMEOUT_MS;
  const started = performance.now();
  const globals = hardening(repoRoot, { timeout: total });
  // At least 1: 0 means "no limit" to Node.
  const timeout = Math.max(1, Math.floor(total - (performance.now() - started)));
  return execFileSync("git", ["-C", repoRoot, ...globals, ...args], { killSignal: "SIGKILL", ...opts, env, timeout });
}
