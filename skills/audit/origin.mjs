// origin.mjs — whether the line a new finding cites was added or changed since a baseline: the commit of the last run that measured the finding's dimension
// (run-json.md `origin`). One `git diff` of the baseline against the audited work tree answers every finding. It dates the line, not the defect, and what it
// cannot tell it leaves out; nothing here ever throws. The checkout and the findings are untrusted: every git call goes through gitSafe, a baseline passes
// isCommitId, and a cited path is only ever looked up, never opened.
import fs from "node:fs";
import path from "node:path";

import { gitSafe, isCommitId } from "./git.mjs";

const TIMEOUT_MS = 60_000;
const MAX_BUFFER = 256 * 1024 * 1024;
const ESCAPES = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** `latin1` output keeps every byte, so a name is decoded from the bytes git printed or escaped. */
const utf8 = (latin1) => Buffer.from(latin1, "latin1").toString("utf8");

/** A name as git prints it in a header: C-style quoted (octal escapes are single UTF-8 bytes), or as it is. */
function unquote(name) {
  if (!name.startsWith('"')) return utf8(name);
  return utf8(name.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : (ESCAPES[e] ?? e))));
}

/**
 * A patch taken apart: `files` maps each path of the new side to `{ isNew, added }`, `added` holding the numbers of its added and changed lines; `gone` holds
 * the old names of deleted and renamed files. A hunk is read by the counts in its header, so no line of content is ever taken for a header.
 */
function parsePatch(out) {
  const files = new Map();
  const gone = new Set();
  let entry = null;
  const close = () => {
    if (!entry) return;
    if (entry.from !== undefined) gone.add(entry.from);
    if (entry.deleted) gone.add(entry.name);
    // A change of type is printed as a deletion and then a new file of the same name.
    else files.set(entry.name, { isNew: entry.isNew, added: entry.added });
    entry = null;
  };
  const lines = out.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      close();
      // Unless the file is renamed both names are the same, so the second starts halfway, spaces or not. A rename names itself below.
      const names = line.slice("diff --git ".length);
      entry = { name: unquote(names.slice(Math.ceil(names.length / 2))).slice("b/".length), isNew: false, deleted: false, added: new Set() };
    } else if (!entry) {
      continue;
    } else if (line.startsWith("new file mode ")) {
      entry.isNew = true;
    } else if (line.startsWith("deleted file mode ")) {
      entry.deleted = true;
    } else if (line.startsWith("rename from ")) {
      entry.from = unquote(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      entry.name = unquote(line.slice("rename to ".length));
    } else if (line.startsWith("@@ ")) {
      const header = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!header) throw new Error("unreadable hunk header");
      let before = Number(header[1] ?? 1);
      let after = Number(header[3] ?? 1);
      let number = Number(header[2]);
      while ((before > 0 || after > 0) && ++i < lines.length) {
        const mark = lines[i][0];
        if (mark === "\\") continue; // "\ No newline at end of file"
        if (mark === "-") before--;
        else if (mark === "+") {
          after--;
          entry.added.add(number++);
        } else {
          before--;
          after--;
          number++;
        }
      }
    }
  }
  close();
  return { files, gone };
}

/** The comparison of `baseline` with the work tree of `repo`, paths relative to `repo`. Ignores whitespace and follows renames, whatever any config says. */
function diffSince(repo, baseline) {
  return parsePatch(gitSafe(repo, [
    "-c", "core.quotePath=true", "diff", "--text", "-O/dev/null", "--no-textconv", "--no-ext-diff", "--ignore-submodules=dirty", "--submodule=short",
    "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "-U0", "--inter-hunk-context=0", "--diff-algorithm=myers", "--indent-heuristic", "-l1000", "-w",
    "-M50%", "--relative", "--end-of-options", baseline, "--",
  ], { encoding: "latin1", maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }));
}

/** Every path under `repo` at `baseline`, relative to it; a submodule is one path. */
function treeOf(repo, baseline) {
  const out = gitSafe(repo, ["ls-tree", "-r", "--name-only", "-z", "--end-of-options", baseline], {
    encoding: "utf8", maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"],
  });
  return new Set(out.split("\0").filter(Boolean));
}

/** `fn`, run once per key; a failure is remembered as null. */
function once(fn) {
  const results = new Map();
  return (key) => {
    if (!results.has(key)) {
      try {
        results.set(key, fn(key));
      } catch {
        results.set(key, null);
      }
    }
    return results.get(key);
  };
}

/** A finding's `file` as git would name it, or null when it is absolute or leaves the audited folder. */
function insidePath(file) {
  if (typeof file !== "string" || file === "" || path.isAbsolute(file)) return null;
  const rel = path.posix.normalize(file);
  return rel === ".." || rel.startsWith("../") ? null : rel;
}

/** Whether `rel` is a file of `repo` under exactly that name: not through a link, and not in another letter case on a file system that forgives it. */
function onDisk(repo, rel) {
  try {
    const real = fs.realpathSync.native(path.join(repo, rel));
    return path.relative(fs.realpathSync.native(repo), real) === path.normalize(rel) && fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

/** The folders above `rel`, as git names them. */
const foldersOf = (rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/**
 * The origin of each finding, in order. Only a `new` finding without a `key` gets one. `repo` is the audited folder (`manifest.repo`, never the record's
 * `repo`, which names the main checkout); `baselines` maps a dimension to the commit that last measured it. A finding in two dimensions is `older` when it
 * is old against either, `introduced` when it is new against every baseline there is, and left out when one could not be compared and none says `older`.
 * @param {{ repo: unknown, findings: object[], baselines: Record<string, unknown> }} input
 * @returns {Array<"introduced" | "older" | undefined>}
 */
export function originsOf({ repo, findings, baselines }) {
  const usable = typeof repo === "string" && repo !== "";
  const diffOf = once((baseline) => diffSince(repo, baseline));
  const listOf = once((baseline) => treeOf(repo, baseline));

  function againstOne(rel, line, baseline) {
    if (!isCommitId(baseline)) return undefined;
    const diff = diffOf(baseline);
    if (!diff) return undefined;
    const entry = diff.files.get(rel);
    if (entry) {
      if (line !== undefined) return entry.added.has(line) ? "introduced" : "older";
      return entry.isNew ? "introduced" : undefined;
    }
    const folders = foldersOf(rel);
    // Deleted or renamed away, or inside a submodule that is new.
    if (diff.gone.has(rel) || folders.some((f) => diff.files.has(f))) return undefined;
    const tree = listOf(baseline);
    if (!tree) return undefined;
    if (tree.has(rel)) return "older";
    // A listed path above the file is a submodule: what is in it cannot be compared.
    return !folders.some((f) => tree.has(f)) && onDisk(repo, rel) ? "introduced" : undefined;
  }

  return findings.map((finding) => {
    try {
      if (!usable || finding.status !== "new" || finding.key !== undefined) return undefined;
      const rel = insidePath(finding.file);
      if (rel === null) return undefined;
      const line = Number.isInteger(finding.line) && finding.line > 0 ? finding.line : undefined;
      const measured = finding.dimensions.filter((d) => Object.hasOwn(baselines, d)).map((d) => baselines[d]);
      const known = [...new Set(measured.filter((b) => b !== undefined && b !== null))];
      const answers = known.map((baseline) => againstOne(rel, line, baseline));
      if (answers.includes("older")) return "older";
      return answers.length > 0 && answers.every((a) => a === "introduced") ? "introduced" : undefined;
    } catch {
      return undefined;
    }
  });
}
