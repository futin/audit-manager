// identity.mjs — the identity of an audited path: its realpath, except that a path inside a linked git worktree maps to the same path inside the
// worktree's main checkout (spec §8). run.json's `repo` and the registry's entries use it, so every worktree of a repo lands on one board row.
// Built-ins only; every git call goes through gitSafe.
import fs from "node:fs";
import path from "node:path";

import { gitSafe } from "./git.mjs";

const real = (p) => fs.realpathSync(p);

/**
 * The realpath of `p`, or for a path inside a linked worktree the main checkout's top level joined with `p`'s path relative to the worktree's top
 * level. A plain checkout, a submodule, a worktree of a bare repo, a non-git directory and any git failure leave the realpath unchanged; a path
 * that does not exist gives `path.resolve(p)`. Never throws.
 * @param {string} p
 * @returns {string}
 */
export function identityOf(p) {
  const abs = path.resolve(p);
  let resolved;
  try {
    resolved = real(abs);
  } catch {
    return abs;
  }
  try {
    const dir = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    // Both made absolute: without that a sub-directory of a plain checkout prints one absolute and one relative path and would look linked.
    const [gitDir, commonDir, topLevel] = gitSafe(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\n");
    if (!gitDir || !commonDir || !topLevel || real(gitDir) === real(commonDir)) return resolved;
    // Linked only when the common dir belongs to a main checkout with a work tree; a bare repo's worktrees have none.
    const bare = gitSafe(real(commonDir), ["rev-parse", "--is-bare-repository"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (bare !== "false") return resolved;
    const main = path.dirname(real(commonDir));
    return path.join(main, path.relative(real(topLevel), resolved));
  } catch {
    return resolved;
  }
}
