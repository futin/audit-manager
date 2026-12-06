// The one way the skill writes a file under an audited repo's audits/ folder, and the one way it picks a report name there. The audited checkout is
// untrusted and git stores symlinks, so a committed `audits` link or a link at the file itself would aim the write outside the repo (e.g. at ~/.zshrc):
// `open(2)` follows a final-component symlink, dangling or not. Every writer — runjson, render-report --out, the ledger, merge-ledger — goes through
// writeAuditsFile, and the report name comes from nextReportName, which treats a link (dangling included) as taken (backlog #120).
import fs from "node:fs";
import path from "node:path";

import { formatReportName } from "./report-name.mjs";

/** lstat, or null when the path does not exist. */
function lstatOrNull(abs) {
  try {
    return fs.lstatSync(abs);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/** Throw when `abs` is a symlink, naming it as `rel`; `label` names what was being written ("the ledger"), or nothing. */
function refuseLink(abs, rel, label) {
  if (lstatOrNull(abs)?.isSymbolicLink()) throw new Error(`${rel} is a symlink — refusing to write ${label ? `${label} ` : ""}through it`);
}

/**
 * Throw unless `file` and its parent directory are both free of symlinks (a missing one is fine). `file`'s parent is the repo's `audits` folder, and the
 * Error names the offending path relative to the repo: `audits` or `audits/<name>`.
 */
export function assertWritable(file, { label } = {}) {
  const dir = path.dirname(file);
  const relDir = path.basename(dir);
  refuseLink(dir, relDir, label);
  refuseLink(file, `${relDir}/${path.basename(file)}`, label);
}

/**
 * Write `text` to `file`, a path directly inside a repo's `audits` folder, never through a symlink: refuse (assertWritable) when the folder or the file
 * is one, create the folder when missing, re-check it, then write a sibling temp file with O_EXCL and rename it over `file` — a rename replaces a link
 * rather than following it, so a link planted between the check and the write is still never written through. An existing regular file is replaced.
 */
export function writeAuditsFile(file, text, { label } = {}) {
  const dir = path.dirname(file);
  assertWritable(file, { label });
  fs.mkdirSync(dir, { recursive: true });
  refuseLink(dir, path.basename(dir), label);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { flag: "wx" });
    refuseLink(dir, path.basename(dir), label);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * The bare name of the next free report of `date` in `auditsDir`: `<date>-audit.md` for n 1, `<date>-audit-<n>.md` after — the first n for which none of
 * the four names (md and json, canonical and legacy spelling) exists by lstat, so a dangling link counts as taken.
 */
export function nextReportName(auditsDir, date) {
  const taken = (n) =>
    ["md", "json"].some((ext) => ["canonical", "legacy"].some((spelling) => lstatOrNull(path.join(auditsDir, formatReportName({ date, n, ext, spelling })))));
  let n = 1;
  while (taken(n)) n++;
  return formatReportName({ date, n, ext: "md" });
}
