#!/usr/bin/env node
// reads.mjs — what a subagent actually read, and what it cost, taken from its own transcript (spec D3, D7).
//
// readSpans pairs every Read / Bash tool_use with its tool_result and turns the successful ones into 1-based inclusive line spans per repo-relative
// file. Only reads count: a Grep hit, a `grep -r` or a read piped into a filter is search, not review, and covers nothing. transcriptUsage sums token
// usage once per API message (`message.id`): Claude Code writes one record per content block, each repeating the message's usage.
//
// Library: import { readSpans, coveredFraction, transcriptUsage, READ_THRESHOLD, WHOLE_READ_CAP } from "./reads.mjs"

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Share of a file's lines a dimension's auditor must have read for its coverage to be `read` rather than `listed` (spec D3). */
export const READ_THRESHOLD = 0.5;
/** Lines a whole-file `Read` returns when no limit is given. */
export const WHOLE_READ_CAP = 2000;
const HEAD_TAIL_DEFAULT = 10;

/** Parsed JSONL records, malformed lines skipped. */
function records(jsonl) {
  const out = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A torn last line or a non-JSON line is not a record.
    }
  }
  return out;
}

function contentOf(rec) {
  return Array.isArray(rec?.message?.content) ? rec.message.content : [];
}

/** Roots that mean this repo, longest first so a nested worktree under the repo (`.worktrees/x`) wins over the repo itself. */
function defaultAliases(repoRoot) {
  const roots = new Set([path.resolve(repoRoot)]);
  let real = null;
  try {
    real = fs.realpathSync(repoRoot);
    roots.add(real);
  } catch {
    // A repo root that does not exist (tests with synthetic paths) has no realpath.
  }
  if (real) {
    try {
      const prefix = execFileSync("git", ["-C", real, "rev-parse", "--show-prefix"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const list = execFileSync("git", ["-C", real, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      for (const line of list.split("\n")) {
        if (!line.startsWith("worktree ")) continue;
        const top = line.slice("worktree ".length);
        roots.add(prefix ? path.join(top, prefix) : top);
      }
    } catch {
      // Not a git repo: the realpath is the only alias.
    }
  }
  return [...roots];
}

/** Realpath of `abs`, or of its nearest existing ancestor joined with the rest; `abs` itself when nothing resolves. */
function realpathLoose(abs) {
  let cur = abs;
  const rest = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** Makes `(rawPath, cwd) => rel | null`: maps any spelling of a path inside the repo to its repo-relative POSIX form, else null. */
function makeMapper(repoRoot, aliases) {
  const roots = [...new Set([path.resolve(repoRoot), ...aliases.map((a) => path.resolve(a))])].sort((a, b) => b.length - a.length);
  const realRoots = [...new Set(roots.map(realpathLoose))].sort((a, b) => b.length - a.length);
  const strip = (abs, list) => {
    for (const root of list) {
      if (abs === root) return null;
      if (abs.startsWith(root + path.sep)) return abs.slice(root.length + 1).split(path.sep).join("/");
    }
    return undefined;
  };
  return (raw, cwd) => {
    if (typeof raw !== "string" || raw.length === 0) return null;
    const abs = path.resolve(cwd || repoRoot, raw);
    const direct = strip(abs, roots);
    if (direct !== undefined) return direct;
    const viaReal = strip(realpathLoose(abs), realRoots);
    return viaReal === undefined ? null : viaReal;
  };
}

// --- Bash command parsing -----------------------------------------------------------------------------------------------------------------------------

/** Splits a shell command into segments of word tokens on unquoted `&&`, `;`, `||` and newlines; a segment with an unquoted `|` is marked piped. */
function shellSegments(command) {
  const segments = [];
  let words = [];
  let word = null;
  let piped = false;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push({ words, piped });
    words = [];
    piped = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      if (word === null) word = "";
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      word = (word ?? "") + command[++i];
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      endSegment();
      i++;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      endSegment();
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      endSegment();
      continue;
    }
    if (ch === "|") {
      endWord();
      piped = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      endWord();
      continue;
    }
    word = (word ?? "") + ch;
  }
  endSegment();
  return segments;
}

/** Drops redirections (`2>/dev/null`, `> out`, `2>&1`) from a word list. */
function withoutRedirects(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d*>>?$/.test(w) || w === "<") {
      i++;
      continue;
    }
    if (/^\d*>>?/.test(w) || /^\d*>&/.test(w) || w.startsWith("<")) continue;
    out.push(w);
  }
  return out;
}

/** `[{ file, spanFor(lineCount) }]` for one non-piped segment, or [] when the segment is not a read command we parse. */
function readsInSegment(words) {
  const [cmd, ...args] = withoutRedirects(words);
  const whole = (n) => (n > 0 ? [[1, n]] : []);
  if (cmd === "cat" || cmd === "nl") {
    return args.filter((a) => !a.startsWith("-")).map((file) => ({ file, spanFor: whole }));
  }
  if (cmd === "head" || cmd === "tail") {
    let n = HEAD_TAIL_DEFAULT;
    let fromStart = null;
    const files = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      let value = null;
      if (a === "-n" || a === "--lines") value = args[++i];
      else if (a.startsWith("--lines=")) value = a.slice("--lines=".length);
      else if (/^-n.+/.test(a)) value = a.slice(2);
      else if (/^-\d+$/.test(a)) value = a.slice(1);
      else if (a.startsWith("-")) continue;
      else {
        files.push(a);
        continue;
      }
      if (value === undefined || value === null) continue;
      if (cmd === "tail" && value.startsWith("+")) fromStart = Number(value.slice(1));
      else n = Number(value.replace(/^[-+]/, ""));
    }
    if (!Number.isFinite(n) || (fromStart !== null && !Number.isFinite(fromStart))) return [];
    return files.map((file) => ({
      file,
      spanFor: (lc) => {
        if (lc <= 0) return [];
        if (cmd === "head") return n > 0 ? [[1, Math.min(n, lc)]] : [];
        if (fromStart !== null) return fromStart <= lc ? [[Math.max(1, fromStart), lc]] : [];
        return n > 0 ? [[Math.max(1, lc - n + 1), lc]] : [];
      },
    }));
  }
  if (cmd === "sed") {
    let quiet = false;
    let script = null;
    const files = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-n") quiet = true;
      else if (a === "-e") script = args[++i];
      else if (a.startsWith("-")) {
        if (a.includes("n") && !a.startsWith("--")) quiet = true;
      } else if (script === null) script = a;
      else files.push(a);
    }
    if (!quiet || script === null) return [];
    const ranges = [];
    for (const part of script.split(";")) {
      const m = part.trim().match(/^(\d+)(?:,(\d+|\$))?p$/);
      if (!m) return [];
      ranges.push([Number(m[1]), m[2] === undefined ? Number(m[1]) : m[2]]);
    }
    return files.map((file) => ({
      file,
      spanFor: (lc) =>
        ranges
          .map(([a, b]) => [a, Math.min(b === "$" ? lc : b, lc)])
          .filter(([a, b]) => a >= 1 && a <= b),
    }));
  }
  return [];
}

// --- spans ---------------------------------------------------------------------------------------------------------------------------------------------

/** Sorted, merged copy of `spans` (adjacent spans merge too: [1,10] + [11,20] = [1,20]). */
function unionSpans(spans) {
  const sorted = spans.map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1] + 1) last[1] = Math.max(last[1], s[1]);
    else out.push(s);
  }
  return out;
}

/**
 * True when Claude Code persisted the tool's output to a file and showed the agent only a short preview (output over ~30 KB). The result still has
 * `is_error: false`, so without this check a `cat` of a large file would be credited in full although the agent saw its first 2 KB.
 */
export function outputPersisted(result) {
  const content = result?.content;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n")
    : "";
  return text.includes("<persisted-output>");
}

/**
 * Read spans per repo-relative file from one subagent transcript.
 * @param {string} jsonl
 * @param {{ repoRoot: string, aliases?: string[], lineCount: (rel: string) => number }} opts
 * @returns {Map<string, { spans: [number, number][], okReads: number, errored: boolean }>}
 */
export function readSpans(jsonl, { repoRoot, aliases, lineCount }) {
  const mapPath = makeMapper(repoRoot, aliases ?? defaultAliases(repoRoot));
  const recs = records(jsonl);
  const results = new Map();
  for (const rec of recs) {
    for (const c of contentOf(rec)) {
      if (c.type === "tool_result" && typeof c.tool_use_id === "string") results.set(c.tool_use_id, c);
    }
  }

  const out = new Map();
  const entry = (rel) => {
    if (!out.has(rel)) out.set(rel, { spans: [], okReads: 0, errored: false });
    return out.get(rel);
  };
  const safeCount = (rel) => {
    const n = Number(lineCount(rel));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  for (const rec of recs) {
    if (rec.type !== "assistant") continue;
    for (const c of contentOf(rec)) {
      if (c.type !== "tool_use") continue;
      const result = results.get(c.id);
      if (!result) continue; // No result: the call never completed, so the agent saw nothing.
      const failed = result.is_error === true;
      if (c.name === "Read") {
        const rel = mapPath(c.input?.file_path, rec.cwd);
        if (rel === null) continue;
        const e = entry(rel);
        if (failed) {
          e.errored = true;
          continue;
        }
        e.okReads += 1;
        const lc = safeCount(rel);
        const offset = Math.max(1, Number(c.input?.offset) || 1);
        const limit = Number(c.input?.limit) > 0 ? Number(c.input.limit) : WHOLE_READ_CAP;
        const end = Math.min(offset + limit - 1, lc);
        if (offset <= end) e.spans.push([offset, end]);
      } else if (c.name === "Bash" && typeof c.input?.command === "string") {
        if (!failed && outputPersisted(result)) continue; // The agent saw a preview, not the file.
        let cwd = rec.cwd || repoRoot;
        for (const seg of shellSegments(c.input.command)) {
          const words = withoutRedirects(seg.words);
          if (words[0] === "cd") {
            if (words[1]) cwd = path.resolve(cwd, words[1]);
            continue;
          }
          if (seg.piped) continue;
          for (const { file, spanFor } of readsInSegment(seg.words)) {
            const rel = mapPath(file, cwd);
            if (rel === null) continue;
            const e = entry(rel);
            if (failed) {
              e.errored = true;
              continue;
            }
            e.okReads += 1;
            e.spans.push(...spanFor(safeCount(rel)));
          }
        }
      }
    }
  }
  for (const e of out.values()) e.spans = unionSpans(e.spans);
  return out;
}

/** Share of `lineCount` lines the entry's spans cover, 0..1. An empty file counts as fully read when any read of it succeeded. */
export function coveredFraction(entry, lineCount) {
  if (!lineCount) return entry.okReads > 0 ? 1 : 0;
  let covered = 0;
  for (const [a, b] of unionSpans(entry.spans)) covered += Math.min(b, lineCount) - Math.max(a, 1) + 1;
  return Math.max(0, Math.min(1, covered / lineCount));
}

/** Token usage of one transcript, counted once per `message.id` (the last record of a message wins: it carries the final output count). */
export function transcriptUsage(jsonl) {
  const byId = new Map();
  for (const rec of records(jsonl)) {
    const msg = rec.message;
    if (!msg || !msg.usage) continue;
    const id = msg.id ?? rec.uuid;
    if (id) byId.set(id, msg.usage);
  }
  const total = { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: byId.size };
  for (const u of byId.values()) {
    total.input += u.input_tokens || 0;
    total.cacheRead += u.cache_read_input_tokens || 0;
    total.cacheCreation += u.cache_creation_input_tokens || 0;
    total.output += u.output_tokens || 0;
  }
  total.inputTotal = total.input + total.cacheRead + total.cacheCreation;
  return total;
}
