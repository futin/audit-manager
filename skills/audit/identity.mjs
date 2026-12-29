// identity.mjs — the identity of an audited path: its realpath, except that a path inside a linked git worktree maps to the same path inside the
// worktree's main checkout (spec §8). run.json's `repo` and the registry's entries use it, so every worktree of a repo lands on one board row.
// Built-ins only; every git call goes through gitSafe.
import fs from "node:fs";
import path from "node:path";

import { gitSafe } from "./git.mjs";
import { relativeInside } from "./path-inside.mjs";

const real = (p) => fs.realpathSync(p);
const revParse = (dir, ...args) => gitSafe(dir, ["rev-parse", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");

/**
 * True when `top`/.git is the git directory `gitDir` (a real path) or a file that names it. The top level git prints can come from `core.worktree`, a
 * setting of the audited repo, which may name any folder; only this entry says that `top` is the checkout of `gitDir`. Throws when `top` has no such entry.
 */
const isCheckoutOf = (top, gitDir) => real(revParse(top, "--resolve-git-dir", path.join(top, ".git"))[0]) === gitDir;

/**
 * The top level of the main checkout whose git directory is `commonDir` (a real path), or null when git does not know it. `<checkout>/.git` names it by
 * its place. A submodule's git directory sits in `<super>/.git/modules/` and names its checkout in `core.worktree`; that counts only when the folder is a
 * checkout of this very directory, which a linked worktree and a folder inside a checkout are not. May throw.
 */
function mainCheckoutOf(commonDir) {
  if (path.basename(commonDir) === ".git") return path.dirname(commonDir);
  const top = real(revParse(commonDir, "--show-toplevel")[0]);
  return isCheckoutOf(top, commonDir) ? top : null;
}

/**
 * The realpath of `p`, or for a path inside a linked worktree the main checkout's top level joined with `p`'s path relative to the worktree's top
 * level. A submodule's worktree maps to the submodule's own checkout. A plain checkout, a submodule, a worktree of a bare repo, a worktree of a
 * `--separate-git-dir` repo (git does not record where its main checkout is), a non-git directory and any git failure leave the realpath unchanged. So
 * does a `core.worktree` that names a folder which is no checkout of that git directory, so the repo's own config cannot point an identity at a folder
 * outside its checkout. One layout cannot be told apart: a `--separate-git-dir` that is itself named `.git` makes its parent folder a checkout for git
 * too, and its worktrees map there. A path that does not exist gives `path.resolve(p)`. Never throws.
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
    const [gitDir, printedCommonDir, topLevel] = revParse(dir, "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel");
    if (!gitDir || !printedCommonDir || !topLevel) return resolved;
    const commonDir = real(printedCommonDir);
    const ownGitDir = real(gitDir);
    if (ownGitDir === commonDir) return resolved;
    const top = real(topLevel);
    const inside = relativeInside(top, resolved);
    // A copy of the worktree has the same git directory, so the checkout git names may be a real one and still not hold this path.
    if (inside === null || !isCheckoutOf(top, ownGitDir)) return resolved;
    // Linked only when the common dir belongs to a main checkout with a work tree; a bare repo's worktrees have none.
    if (revParse(commonDir, "--is-bare-repository")[0] !== "false") return resolved;
    const main = mainCheckoutOf(commonDir);
    return main === null ? resolved : path.join(main, inside);
  } catch {
    return resolved;
  }
}
