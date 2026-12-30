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
// to a terminal, patch output, merges, editors or network commands, none of which these calls make, with two exceptions.
// One is patch output, which settle.mjs's `deletion` and origin.mjs's comparison make: both pass `--no-textconv` and `--no-ext-diff`, so neither
// diff.<d>.textconv nor an external diff program runs, and any new call that prints a patch must pass both too.
// The other is freshness.mjs, whose `ls-remote` and `fetch` (through spawnGitSafe) contact the remote. Nothing here closes what those read:
// `core.sshCommand`, `remote.<name>.uploadpack` and an `ext::` URL once `protocol.ext.allow` is set all had git run a program the repo's config names. They
// cannot be overridden either, because the user's own remote may need them. So that script is safe only on a trusted checkout, and contacts no remote
// without `--trusted`.
// A new git call, or new flags on an old one, must be checked against every key and hook named above before it ships: the tests catch a direct spawn,
// not a new argv.
//
// Filter drivers are neutralised only when the repo's own config (scope `local` or `worktree`, an include.path pulled in from local config included)
// defines them: system and global drivers are the user's own — git-lfs usually lives there — and stay on. They are overridden with `--config-env`,
// not `-c`: `-c` splits its argument at the first `=`, so a driver named `a=b` could not be addressed, while `--config-env` splits at the last.
//
// The overrides are only as good as the listing they come from, and the checkout controls what that listing prints and reads. So a listing that fails
// for any reason but "no matching keys" (too long, too slow, a config git cannot parse, a git too old for `--show-scope`) stops the call: gitSafe throws
// that error and the command never starts without its overrides. So does a repo driver whose name is not valid UTF-8 (code `EILSEQ`): Node passes
// arguments as UTF-8, so no override could address it. A repo with so many drivers that the overrides do not fit on a command line makes the
// command itself throw `E2BIG`, which refuses the repo as well.
//
// The listing must also read the same config as the command it speaks for. Which files git reads depends on the directory, the environment and the
// global options, so the two processes share all three: `-C` with the same absolute path (`opts.cwd` is dropped), one environment (`opts.env` or the
// process's own), and the caller's own `-c` options, the only global ones it may pass. One difference is git's own: `git config` obeys `GIT_CONFIG`,
// which names the only file it then reads, and every other command ignores it, so it is taken out of that environment. A sweep (fix loop 2 of backlog
// #370) set every `GIT_*` name in the git 2.53 binary, and tried each `include`/`includeIf` form, worktree config, linked worktrees and
// unusual repo formats, against hash-object, add, status and diff: nothing else had git run a driver the listing had missed.
//
// The answer is remembered per directory, environment and `-c` options, so a config edited during the process's life is not seen again. git lists
// without failing when it skips the repo's config, as it does for a repo another user owns with no `safe.directory` entry. The command then skips it
// too (hash-object) or refuses the repo, so the empty answer is right for that call, but the user may add the entry later in a long-lived process. The
// listing therefore asks for `core.repositoryformatversion` as well, which `git init` writes to every repo's config, and an answer without a single key
// of the repo's own is not remembered: git skipped that config, or read it and found neither key.
//
// Time: every gitSafe call ends. A config can name a file that never answers (`include.path` on a FIFO), so the caller's `timeout`, or TOTAL_TIMEOUT_MS
// without one, covers the listing and the command together, and both are ended with SIGKILL. A process stuck in the kernel, as on a dead network mount,
// cannot be killed by any timeout.
//
// Submodules: a command that checks a submodule's work tree (status, diff, `add` of a gitlink path) runs a child git inside it. That child inherits
// these overrides, so the fixed ones hold there too, but it also reads the submodule's own config (.git/modules/<name>/config), and a driver named
// only there gets no override. So no caller may let git look inside a submodule's work tree: scope-plan.mjs passes `--ignore-submodules=dirty` to its status
// and diff, origin.mjs to its diff, and merge-ledger.mjs only ever `add`s a path it has just written a regular file to. ls-files, log, show, hash-object,
// rev-parse and cat-file never recurse.
//
// Revisions: a value read from the checkout (a record, a ledger) is never passed to git as a revision unless `isCommitId` accepts it, because gitSafe
// checks only the options before the subcommand, and git reads some text after it as an option.
import { isUtf8 } from "node:buffer";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

const EMPTY_VAR = "AUDIT_GIT_EMPTY";
const FALSE_VAR = "AUDIT_GIT_FALSE";
const FIXED = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
/** What a gitSafe call may take in all when its caller sets no `timeout`. */
const TOTAL_TIMEOUT_MS = 120_000;
/** The most the driver listing may take of that, or of the caller's `timeout`. */
const LISTING_TIMEOUT_MS = 10_000;
const LISTING_MAX_BUFFER = 256 * 1024 * 1024;
const LISTED_KEYS = "^(filter\\.|core\\.repositoryformatversion$)";
const driverCache = new Map();

/** Whether `value` is a commit id, full or abbreviated: a string of 7 to 64 lowercase hex digits and nothing else. */
export function isCommitId(value) {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/.test(value);
}

/** The one environment both the listing and the command get: `env`, or the process's own, with gitSafe's variables and without `GIT_CONFIG`. */
function gitEnv(env) {
  const { GIT_CONFIG: _, ...rest } = env ?? process.env;
  return { ...rest, [EMPTY_VAR]: "", [FALSE_VAR]: "false", GIT_NO_LAZY_FETCH: "1" };
}

/** The `-c <key>=<value>` options `args` starts with. Throws on any other global option, such as `--git-dir`: it could point the command at another config. */
function leadingConfig(args) {
  let end = 0;
  while (args[end] === "-c") end += 2;
  if (args[end]?.startsWith("-")) throw new TypeError(`gitSafe: only -c may come before the subcommand, not ${args[end]}`);
  return args.slice(0, end);
}

/**
 * The filter driver names the repo at `repoRoot` defines in its own config, from one `git config --show-scope --get-regexp` (which reads no index and
 * runs nothing), memoised per resolved root, environment and `config` once git has shown it read that config. [] when it finds none; throws
 * execFileSync's own error when the listing fails, or an `EILSEQ` one for a name that is not valid UTF-8, and then remembers nothing, so a long-lived
 * caller can ask again.
 * @param {string} repoRoot
 * @param {{ timeout?: number, env?: NodeJS.ProcessEnv, config?: string[] }} [opts] `timeout` in ms, capped at LISTING_TIMEOUT_MS, which is also the
 *   default; `env` as in gitSafe; `config` the `-c` options the command will get from its caller
 * @returns {string[]}
 */
export function localFilterDrivers(repoRoot, { timeout, env: callerEnv, config = [] } = {}) {
  const root = path.resolve(repoRoot);
  const env = gitEnv(callerEnv);
  const key = JSON.stringify([root, config, env]);
  if (driverCache.has(key)) return driverCache.get(key);
  let out = Buffer.alloc(0);
  try {
    out = execFileSync("git", ["-C", root, ...config, "config", "--show-scope", "--name-only", "--get-regexp", LISTED_KEYS], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: LISTING_MAX_BUFFER,
      timeout: Math.min(timeout || LISTING_TIMEOUT_MS, LISTING_TIMEOUT_MS),
      killSignal: "SIGKILL",
    });
  } catch (err) {
    if (err.status !== 1) throw err; // exit 1 = no matching key at all
  }
  const drivers = new Set();
  let readRepoConfig = false;
  // latin1 keeps every byte, so a name can be checked before it is decoded.
  for (const line of out.toString("latin1").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const scope = line.slice(0, tab);
    if (scope !== "local" && scope !== "worktree") continue;
    readRepoConfig = true;
    const bytes = Buffer.from(line.slice(tab + 1), "latin1");
    if (!isUtf8(bytes)) {
      throw Object.assign(new Error(`${root}: its git config names a filter driver that is not valid UTF-8, so it cannot be turned off`), { code: "EILSEQ" });
    }
    const name = bytes.toString("utf8");
    const last = name.lastIndexOf(".");
    // `filter.clean` names no driver; `filter..clean` names the driver "", which git runs like any other.
    if (!name.startsWith("filter.") || last < "filter.".length) continue;
    drivers.add(name.slice("filter.".length, last));
  }
  const list = [...drivers].sort();
  if (readRepoConfig) driverCache.set(key, list);
  return list;
}

/**
 * The global options gitSafe puts before the subcommand for `repoRoot`.
 * @param {string} repoRoot
 * @param {{ timeout?: number, env?: NodeJS.ProcessEnv, config?: string[] }} [opts] localFilterDrivers' own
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
 * the command failed. `opts` are execFileSync's (`encoding`, `maxBuffer`, `stdio`, `timeout`, `killSignal`, `input`, `env`); `cwd` is ignored: git
 * runs in `repoRoot`, resolved against the process's own directory. `args` may start with `-c <key>=<value>` options, and with no other global one.
 * `timeout` bounds the listing and the command together, and none, or 0, means TOTAL_TIMEOUT_MS.
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptions} [opts]
 */
export function gitSafe(repoRoot, args, opts = {}) {
  const config = leadingConfig(args);
  const root = path.resolve(repoRoot);
  const env = gitEnv(opts.env);
  const total = opts.timeout || TOTAL_TIMEOUT_MS;
  const started = performance.now();
  const globals = hardening(root, { timeout: total, env, config });
  // At least 1: 0 means "no limit" to Node.
  const timeout = Math.max(1, Math.floor(total - (performance.now() - started)));
  return execFileSync("git", ["-C", root, ...globals, ...args], { killSignal: "SIGKILL", ...opts, cwd: undefined, env, timeout });
}

/**
 * gitSafe's asynchronous sibling, for a git command the caller must be able to end together with what git started: starts the same hardened command and
 * returns its ChildProcess. `opts` are spawn's; `cwd` is ignored and `args` follows the same rule as in gitSafe. Throws when the driver listing fails. The
 * caller owns the time limit.
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {import("node:child_process").SpawnOptions} [opts]
 */
export function spawnGitSafe(repoRoot, args, opts = {}) {
  const config = leadingConfig(args);
  const root = path.resolve(repoRoot);
  const env = gitEnv(opts.env);
  return spawn("git", ["-C", root, ...hardening(root, { env, config }), ...args], { ...opts, cwd: undefined, env });
}
