// path-inside.mjs — the one test whether a path lies inside a root. Hand-written copies tested for a leading `..` alone and took a name such as `..cov.json`
// for a path outside. A leaf: it only compares the two paths as given and never touches the disk, so a caller that must see through links resolves them first.
import path from "node:path";

/**
 * The path from `root` to `target`, with the system's separators: `""` when they are the same, null when `target` lies outside `root`.
 * @param {string} root
 * @param {string} target
 * @returns {string | null}
 */
export function relativeInside(root, target) {
  const rel = path.relative(root, target);
  // Absolute: `target` is on another Windows drive.
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel;
}
