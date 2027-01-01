// The coverage ledger: which file × dimension was last audited at which content version, template and tier. The contract — its shape and the validity
// rule — is docs/subsystems/coverage-json.md.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeAuditsFile } from "./audits-write.mjs";
import { gitSafe } from "./git.mjs";
import { templateSection } from "./template-section.mjs";

export const SCHEMA = 1;
const TIER_RANK = { quick: 0, deep: 1 };

/** `p` as a C-quoted string, which `--stdin-paths` reads back as one path: a raw newline in a file name would end the line and make two paths of it. */
function quotedPath(p) {
  const named = { "\n": "\\n", "\r": "\\r", "\t": "\\t", '"': '\\"', "\\": "\\\\" };
  return `"${p.replace(/["\\\x00-\x1f\x7f]/g, (ch) => named[ch] ?? `\\${ch.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

/**
 * `{ rel → version }` for the files in `rels` that exist and can be read: git blob sha of the working-tree bytes when `git`, else sha1 hex of the bytes. An
 * unreadable file is left out like a missing one, because git fails the whole batch on it. A caller reads a missing version as "cannot be validated", so the
 * file stays in scope and is never credited as read.
 */
export function contentVersions(repoRoot, rels, { git }) {
  const present = [...new Set(rels)].filter((rel) => {
    const abs = path.join(repoRoot, rel);
    try {
      if (!fs.statSync(abs).isFile()) return false;
      fs.accessSync(abs, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  });
  const out = new Map();
  if (present.length === 0) return out;
  if (git) {
    const shas = gitSafe(repoRoot, ["hash-object", "--stdin-paths"], {
      input: present.map((rel) => quotedPath(path.join(repoRoot, rel))).join("\n") + "\n", encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
    }).trim().split("\n");
    present.forEach((rel, i) => out.set(rel, shas[i]));
    return out;
  }
  for (const rel of present) out.set(rel, crypto.createHash("sha1").update(fs.readFileSync(path.join(repoRoot, rel))).digest("hex"));
  return out;
}

/**
 * sha256 of the severity rubric plus the dimension's own section — the only template text that changes what an auditor of `dim` looks for. A CRLF checkout
 * of the template gives the same hash as an LF one.
 */
export function templateHash(dimensionsMd, dim) {
  return crypto.createHash("sha256").update(`${templateSection(dimensionsMd, "Severity rubric")}\n\0\n${templateSection(dimensionsMd, dim)}`).digest("hex");
}

/** `{ ledger }`, `{ missing: true }` or `{ unusable: cause }` — cause is exactly one of the spec's four strings. */
export function readLedger(file, { scope }) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { missing: true };
    throw err;
  }
  if (/^<<<<<<< /m.test(text) || /^<<<<<<<$/m.test(text)) return { unusable: "merge-conflict markers" };
  let ledger;
  try {
    ledger = JSON.parse(text);
  } catch {
    return { unusable: "invalid JSON" };
  }
  if (ledger === null || typeof ledger !== "object" || Array.isArray(ledger)) return { unusable: "invalid JSON" };
  if (ledger.schema !== SCHEMA) return { unusable: `unknown schema version ${ledger.schema}` };
  if (ledger.scope !== scope) return { unusable: "scope differs" };
  return { ledger };
}

/**
 * Write the ledger text to `<repoRoot>/audits/coverage.json`. The audited checkout is untrusted and git stores symlinks, so a committed `audits` or
 * `audits/coverage.json` symlink would aim this write outside the repo (e.g. at ~/.zshrc): either one is refused with an Error naming it — the rule
 * every write under audits/ shares, in audits-write.mjs.
 */
export function writeLedgerFile(repoRoot, text) {
  writeAuditsFile(path.join(repoRoot, "audits", "coverage.json"), text, { label: "the ledger" });
}

/** True when `entry` still counts: same content version and template, recorded at the run's tier or deeper (deep satisfies quick). */
export function isValid(entry, { v, tpl, tier }) {
  if (!entry) return false;
  return entry.v === v && entry.tpl === tpl && (TIER_RANK[entry.tier] ?? -1) >= (TIER_RANK[tier] ?? Infinity);
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]));
}

/** Byte-stable JSON: keys sorted at every depth, one line per `runs` id and per `entries` path (so git diffs and merges stay per file). */
export function serializeLedger(ledger) {
  const sorted = sortDeep(ledger);
  const top = Object.keys(sorted).map((key) => {
    const value = sorted[key];
    const perLine = (key === "entries" || key === "runs") && value && typeof value === "object" && Object.keys(value).length > 0;
    if (!perLine) return `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`;
    const rows = Object.keys(value).map((k) => `    ${JSON.stringify(k)}: ${JSON.stringify(value[k])}`);
    return `  ${JSON.stringify(key)}: {\n${rows.join(",\n")}\n  }`;
  });
  return `{\n${top.join(",\n")}\n}\n`;
}

/** `YYYYMMDDTHHMMSS-<7-char sha>` in UTC, or `-nogit` outside git. */
export function makeRunId(date, sha) {
  const stamp = date.toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `${stamp}-${sha ? sha.slice(0, 7) : "nogit"}`;
}
