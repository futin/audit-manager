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
const driverCache = new Map();

/**
 * The filter driver names the repo at `repoRoot` defines in its own config, from one `git config --show-scope --get-regexp` (which reads no index and
 * runs nothing), memoised per resolved root. [] when that call fails or finds none.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function localFilterDrivers(repoRoot) {
  const key = path.resolve(repoRoot);
  if (driverCache.has(key)) return driverCache.get(key);
  let out = "";
  try {
    out = execFileSync("git", ["-C", key, "config", "--show-scope", "--name-only", "--get-regexp", "^filter\\."], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // exit 1 = no filter keys at all; any other failure leaves the fixed overrides only.
  }
  const drivers = new Set();
  for (const line of out.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const scope = line.slice(0, tab);
    const name = line.slice(tab + 1);
    if (scope !== "local" && scope !== "worktree") continue;
    const last = name.lastIndexOf(".");
    if (!name.startsWith("filter.") || last <= "filter.".length) continue;
    drivers.add(name.slice("filter.".length, last));
  }
  const list = [...drivers].sort();
  driverCache.set(key, list);
  return list;
}

/**
 * The global options gitSafe puts before the subcommand for `repoRoot`.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function hardening(repoRoot) {
  const args = [...FIXED];
  for (const driver of localFilterDrivers(repoRoot)) {
    for (const [field, envVar] of [["clean", EMPTY_VAR], ["process", EMPTY_VAR], ["smudge", EMPTY_VAR], ["required", FALSE_VAR]]) {
      args.push(`--config-env=filter.${driver}.${field}=${envVar}`);
    }
  }
  return args;
}

/**
 * Runs `git -C <repoRoot> <hardening> <args>` through execFileSync and returns what it returns; throws exactly as it does. `opts` are execFileSync's
 * (`encoding`, `maxBuffer`, `stdio`, `timeout`, `input`, `env`); `cwd` is meaningless here, since `-C` replaces it.
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptions} [opts]
 */
export function gitSafe(repoRoot, args, opts = {}) {
  const env = { ...(opts.env ?? process.env), [EMPTY_VAR]: "", [FALSE_VAR]: "false", GIT_NO_LAZY_FETCH: "1" };
  return execFileSync("git", ["-C", repoRoot, ...hardening(repoRoot), ...args], { ...opts, env });
}
