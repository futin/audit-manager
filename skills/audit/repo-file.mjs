// Reads one file of an audited checkout by its fixed name. The checkout is untrusted and git stores symlinks, so a committed link (at the file or at a
// folder above it) could aim the read at a file outside the repo, or at an untracked local one inside it, and a parse error would then quote that file's
// text into the report. Such a path is refused, and the refusal never says where the link points. The write side has the same rule: audits-write.mjs.
import fs from "node:fs";
import path from "node:path";

/** The text of `<root>/<rel>`, or null when nothing is there. Throws when the path is reached through a symlink or is not a regular file. */
export function readRepoFile(root, rel) {
  let real;
  try {
    real = fs.realpathSync(path.join(root, rel));
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw new Error(`cannot read ${rel}: ${err.code}`);
  }
  if (real !== path.join(fs.realpathSync(root), rel) || !fs.statSync(real).isFile()) throw new Error(`cannot read ${rel}: not a regular file in the repo`);
  return fs.readFileSync(real, "utf8");
}
