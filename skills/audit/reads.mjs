#!/usr/bin/env node
// reads.mjs — what a subagent actually read, and what it cost, taken from its own transcript (spec D3, D7).
//
// readSpans pairs every Read / Bash tool_use with its tool_result and turns the successful ones into 1-based inclusive line spans per repo-relative file. A
// successful Read earns the numbered lines its result shows, clamped to the call's offset/limit and the file's line count (a size refusal, or a result with no
// numbered line, earns none). Only reads count: a Grep hit, a `grep -r` or a read piped into a filter is search, not review, and covers nothing; nor
// does a read whose stdout is redirected to a file or captured by a `$(…)`. A Bash glob expands against the repo's files, a `for v in …; do …; done` body runs
// once per item, a `sed -n` over several files numbers its lines across them (from a glob whose matches or their order are in doubt on, it covers nothing), and
// a Bash output Claude Code persisted to a tool-results file is credited only for the lines of that file the agent later sees: those the result of a Read of
// it shows, or those a later Bash read of it prints. A Bash command that ran in the background counts for nothing, and so does a later read of its output.
// Whatever its command says, a Bash call never earns more lines than its result holds: one that does was misread, and earns nothing (`shell_output_short`).
// transcriptUsage sums token usage once per API message (`message.id`): Claude Code writes one record per content block, each repeating the message's usage.
//
// Two optional hooks on readSpans (onEvent, onIssue) tap the parse per tool call before the union (audit-observability spec §3.2);
// the Map it returns is unchanged.
// Library: import { readSpans, coveredFraction, transcriptUsage, READ_THRESHOLD, WHOLE_READ_CAP } from "./reads.mjs"

import fs from "node:fs";
import path from "node:path";

import { gitSafe } from "./git.mjs";
import { countLines } from "./lines.mjs";

/** Share of a file's lines a dimension's auditor must have read for its coverage to be `read` rather than `listed` (spec D3). */
export const READ_THRESHOLD = 0.5;
/** Lines a `Read` without a limit asks for. It only tells a page that was cut short (`truncated`); credit comes from the lines the result shows. */
export const WHOLE_READ_CAP = 2000;
const HEAD_TAIL_DEFAULT = 10;
/** How many lines a Bash result may fall short of the lines its command earns: the tool may cut blank lines at both ends of the output. */
const CUT_BLANK_LINES = 3;

/** Parsed JSONL records, malformed lines skipped. */
function records(jsonl, onBad) {
  const out = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      onBad?.(); // A torn last line or a non-JSON line is not a record.
    }
  }
  return out;
}

/** A tool_result's text: its `content` string, or the `text` of its text blocks joined. */
function resultText(result) {
  const c = result?.content;
  if (typeof c === "string") return c;
  return Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : "";
}

function contentOf(rec) {
  return Array.isArray(rec?.message?.content) ? rec.message.content : [];
}

/**
 * Roots that mean the audited checkout: the root as given and its realpath, nothing more. A read counts only when it resolves under the checkout itself;
 * another worktree of the same repo may sit on another branch with other bytes, so its copy of a file never counts. A caller that knows another
 * directory holds the same bytes passes it as `aliases`.
 */
function defaultAliases(repoRoot) {
  const roots = new Set([path.resolve(repoRoot)]);
  try {
    roots.add(fs.realpathSync(repoRoot));
  } catch {
    // A repo root that does not exist (tests with synthetic paths) has no realpath.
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

/** A redirection operator, without its file descriptor. */
const REDIRECT = /&>>?|<<<|<<-?|<>|<&|<|>>|>\||>&|>/y;

/** The word that closes each shell group, by the word that opens it. */
const GROUP_CLOSER = { for: "done", while: "done", until: "done", select: "done", "{": "}", if: "fi", case: "esac" };
const CLOSERS = new Set(Object.values(GROUP_CLOSER));

/** Words after which the next word still starts a command. */
const COMMAND_FOLLOWS = new Set(["while", "until", "do", "if", "then", "elif", "else", "{", "!", "time"]);

/**
 * What `shellSegments` puts in a word for a quoted or escaped glob character, which is only itself, and for a `$` in double quotes, whose variable's value is
 * no glob either. `plain` gives the word as the command sees it.
 */
const QUOTED = { "*": "\uE000", "?": "\uE001", "[": "\uE002", "]": "\uE003" };
const QUOTED_DOLLAR = "\uE004";
const UNQUOTED = { "\uE000": "*", "\uE001": "?", "\uE002": "[", "\uE003": "]", "\uE004": "$" };
const quoteGlobs = (text) => text.replace(/[*?[\]]/g, (ch) => QUOTED[ch]);
const plain = (word) => word.replace(/[\uE000-\uE004]/g, (mark) => UNQUOTED[mark]);

/**
 * The index of the last character of a here-document's body, its delimiter's line included, so parsing goes on right after it. `at` is the newline before the
 * body. A body ends at the first line that is its delimiter, else with the command. `within` is what encloses it: in a `$(…)` or `<(…)` (`paren`) bash also
 * ends it at a line that only starts with the delimiter and holds a `)` further on, and parses the rest of that line (`EOF)`); in backquotes (`tick`) it never
 * goes past the closing one, whatever its text says. A here-document whose backquotes close before the newline has no body after it and never gets here.
 */
function skipHereDoc(command, at, { delimiter, quoted, tabs }, within) {
  let limit = command.length;
  if (within.tick) {
    const unescaped = /\\[^]|(`)/g;
    unescaped.lastIndex = at + 1;
    for (let m = unescaped.exec(command); m; m = unescaped.exec(command)) {
      if (!m[1]) continue;
      limit = m.index;
      break;
    }
  }
  let line = "";
  let rest = null; // where the line goes on after a delimiter it starts with
  while (at < limit) {
    const start = at + 1;
    at = command.indexOf("\n", start);
    if (at === -1 || at > limit) at = limit;
    let escapes = 0;
    if (!quoted) while (at - escapes > start && command[at - escapes - 1] === "\\") escapes++;
    const end = at - (escapes % 2); // a backslash-newline joins the next line to this one
    line += command.slice(start, end);
    const text = tabs ? line.replace(/^\t+/, "") : line;
    if (rest === null && text.startsWith(delimiter)) rest = end - (text.length - delimiter.length);
    if (end < at) continue;
    if (text === delimiter) break;
    if (within.paren && rest !== null && text.includes(")", delimiter.length)) return rest - 1;
    line = "";
    rest = null;
  }
  return at < limit ? at : limit - 1;
}

/**
 * Splits a shell command into segments of word tokens on unquoted `&&`, `;`, `||`, `&` and newlines; a segment with an unquoted `|` is marked piped, and
 * `first` counts the words of its first pipe stage. Comments, backslash-newlines and redirections with their targets are no words. `to` is the descriptor
 * (1 or 2, both shown in a tool result) its stdout ends on, or null where the agent does not see it: redirected away, by itself or by a group around it, in a
 * piped group, or captured by a `$(…)`. `scope` lists the parentheses open around its command, outermost first, one object each, and `cd` says that a `cd`
 * stands anywhere in it where a command starts. Words keep their `QUOTED` marks until `plain`.
 *
 * A here-document's body is skipped. Three of them do matter to a shell and are left out on purpose, because a read that earns nothing is only done again: a
 * body fed to a shell (`bash <<'EOF'`), a `$(cat f)` in a body with an unquoted delimiter, and a here-document inside double quotes, which stays part of the
 * quoted word.
 */
function shellSegments(command) {
  const segments = [];
  let words = [];
  let word = null;
  let piped = false;
  let firstStage = 0;
  let quote = null;
  let to = 1;
  let wordQuoted = false; // whether any part of the current word was quoted or escaped
  let redirect = null; // the redirection whose target is the next word
  let hereDocs = []; // the here-documents opened on this line, whose bodies start after its newline
  let fds = { 1: 1, 2: 2 }; // the stage's descriptors → the one of the group around it each writes to, null when nobody sees it
  // Open groups and parentheses, innermost last: what closes each and its first segment. `literal` is a `(` that starts no subshell (`tick`: a backquote),
  // `pattern` a `case` whose next `)` ends a pattern, `arithmetic` a `(` inside `((…))` or `$((…))`, where `<<` is a shift.
  const open = [];
  // The group this segment has closed, whose redirection or pipe is still to come: its first segment, where its last command's stdout went, its descriptors.
  let closed = null; // { from, own, fds, piped }
  let atCommand = true; // whether the next word starts a command, the only place a shell reads `done` or `{` as more than text
  let scope = null; // the parentheses around this segment's `cd`, or around its first word when it has none
  let cd = false;
  const parens = () => open.filter((g) => g.closer === ")");
  const endWord = () => {
    if (word === null) return;
    const ended = redirect && !/^[<>]\(/.test(word) ? null : word;
    if (!redirect) words.push(word);
    else {
      // Whatever the operator, it says where its descriptor now points: `1<>out` takes stdout away too, and `1<&2` is `1>&2`. A target other than a
      // descriptor counts as unseen, a `>(…)` included: what its command prints is unknown.
      const [, fd] = word.match(/^[<>]&$/.test(redirect.op) ? /^(\d+)$/ : /^\/dev\/(?:fd\/)?(\d+|stdout|stderr)$/) ?? [];
      const target = fds[{ stdout: 1, stderr: 2 }[fd] ?? fd] ?? null;
      if (redirect.op.startsWith("&>") || (redirect.op === ">&" && redirect.fd === 1 && !fd)) fds = { 1: target, 2: target };
      else fds[redirect.fd] = target;
      if (redirect.hereDoc) hereDocs.push({ delimiter: plain(word), quoted: wordQuoted, tabs: redirect.op === "<<-", tick: redirect.tick });
    }
    redirect = null;
    word = null;
    wordQuoted = false;
    if (ended !== null && (atCommand || (ended === "esac" && open.at(-1)?.pattern))) startCommand(ended.replace(/^.*[(`]/s, "")); // `$(case` starts a case
  };
  /** Ends a here-document's delimiter at the closer of `open[at]`, the group its operator stands in (`<<EOF)`). A group the delimiter opened is its text. */
  const endDelimiter = (at) => {
    if (redirect?.hereDoc && redirect.depth > at) endWord();
  };
  /** Opens or closes a group when `w`, the word at a command's start, is a reserved one. */
  const startCommand = (w) => {
    if (w === "cd" && !cd) {
      cd = true;
      scope = parens();
    } else scope ??= parens();
    if (open.at(-1)?.pattern && w !== "esac") atCommand = false;
    else if (CLOSERS.has(w)) {
      // A closer whose opener we missed (`function f { …; }`) closes everything since the innermost `(`: too much hidden is the safe side.
      const at = open.findLastIndex((g) => g.closer === w || g.closer === ")");
      const from = open[at]?.from ?? 0;
      if (open[at]?.closer === w) open.length = at;
      closeGroup(from);
    } else {
      if (Object.hasOwn(GROUP_CLOSER, w)) open.push({ closer: GROUP_CLOSER[w], from: segments.length, pattern: w === "case" });
      atCommand = COMMAND_FOLLOWS.has(w) || w === ")"; // `f()` is followed by the function's body
    }
  };
  const endStage = () => {
    endWord();
    if (closed && !closed.fds) closed.fds = fds; // redirections right after a group are the group's
    else if (to !== null) to = fds[1];
    redirect = null;
    fds = { 1: 1, 2: 2 };
  };
  /** Takes the closed group's segments through the group's own redirections and pipe. One with a pipe of its own is credited nothing anyway. */
  const endGroup = () => {
    if (!closed) return;
    const via = (fd) => (fd === null ? null : closed.fds[fd]);
    for (const seg of segments.slice(closed.from)) {
      seg.to = via(seg.to);
      if (seg.to === 1 && closed.piped && (!seg.piped || to === null)) seg.to = null;
    }
    const own = via(closed.own);
    if (own === null || !closed.piped) to = own;
    closed = null;
  };
  const closeGroup = (from) => {
    endStage();
    endGroup();
    closed = { from, own: to, fds: null, piped: false };
    to = 1;
    atCommand = true;
  };
  /**
   * Closes a `$(…)`, a backquote or another literal `(` that held several commands: all but the first, which stands in the outer command's segment, wrote
   * their stdout into the outer command and not to the agent. What follows is the outer command's again, its redirections included.
   */
  const closeCapture = (from) => {
    closeGroup(from);
    for (const seg of segments.slice(from + 1)) if (seg.to === 1) seg.to = null;
    if (closed.own === 1) closed.own = null;
    atCommand = false;
  };
  const endSegment = () => {
    endStage();
    endGroup();
    if (words.length) segments.push({ words, piped, to, first: piped ? firstStage : words.length, scope: scope ?? parens(), cd });
    words = [];
    piped = false;
    to = 1;
    scope = null;
    cd = false;
    atCommand = true;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && command[i + 1] === "\n" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) word += quoteGlobs(command[++i]);
      else word += ch === "$" && quote === '"' ? QUOTED_DOLLAR : quoteGlobs(ch);
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wordQuoted = true;
      if (word === null) word = "";
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      word = (word ?? "") + quoteGlobs(command[++i]);
      wordQuoted = true;
      continue;
    }
    const atStart = word === null || /^\(+$/.test(word);
    if (ch === "#" && atStart) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    REDIRECT.lastIndex = i;
    const op = REDIRECT.exec(command)?.[0];
    if (op) {
      if ((op === "<" || op === ">") && command[i + 1] === "(") {
        // Process substitution: an operand of unknown content, so it counts as stdin's `-`. Its first word is dropped like a redirection's target.
        endWord();
        if (!redirect) words.push("-");
        redirect ??= { op: "<", fd: 0 };
        word = `${op}(`;
        open.push({ closer: ")", from: segments.length, literal: true });
        atCommand = true;
        i++;
        continue;
      }
      let fd = op.startsWith("<") ? 0 : 1;
      if (word !== null && !op.startsWith("&") && /^\d+$/.test(word) && command.slice(i - word.length, i) === word) {
        fd = Number(word);
        word = null;
      } else endWord();
      redirect = { op, fd, hereDoc: /^<<-?$/.test(op) && !open.at(-1)?.arithmetic, depth: open.length, tick: open.find((g) => g.tick) };
      i += op.length - 1;
      continue;
    }
    if (ch === "(" && !(atStart && open.at(-1)?.pattern)) { // the optional `(` before a case pattern opens nothing
      // The second `(` of a `((` starts arithmetic, and so does every `(` in it but that of a `$(…)`.
      const arithmetic = command[i - 1] === "(" || (command[i - 1] !== "$" && open.at(-1)?.arithmetic === true);
      open.push({ closer: ")", from: segments.length, literal: !atStart, arithmetic });
      if (atStart) continue; // a subshell's `(` is no part of its first word, so `(cd` is a `cd`
      if (word.endsWith("$")) atCommand = true;
    } else if (ch === ")") {
      if (atCommand && CLOSERS.has(word)) endWord(); // `esac)`, `done)`
      const at = open.findLastIndex((g) => g.pattern || g.closer === ")");
      const { from = 0, literal = false, pattern = false } = open[at] ?? {};
      if (literal) endDelimiter(at);
      if (at !== -1) open.length = pattern ? at + 1 : at;
      // A subshell's `)` ends the word before it, a redirection's target included. A `case` pattern keeps its own, so `cat)` is never taken for a command.
      if (pattern) word = (word ?? "") + ch;
      else if (!literal) endWord();
      if (pattern) {
        open[at].pattern = false;
        endWord();
        atCommand = true;
        continue;
      }
      if (!literal) {
        closeGroup(from);
        continue;
      }
      if (segments.length > from) {
        closeCapture(from);
        word = ch;
        continue;
      }
    }
    if (ch === "`") {
      const at = open.findLastIndex((g) => g.tick);
      if (at === -1) {
        open.push({ closer: ")", from: segments.length, literal: true, tick: true });
        atCommand = true;
      } else {
        const group = open[at];
        const { from } = group;
        endDelimiter(at);
        hereDocs = hereDocs.filter((doc) => doc.tick !== group); // bash ends their bodies here: what follows the newline is no part of them
        open.length = at;
        if (segments.length > from) {
          closeCapture(from);
          word = ch;
          continue;
        }
      }
    }
    if (ch === ";" && /[;&]/.test(command[i + 1] ?? "") && open.at(-1)?.closer === "esac") open.at(-1).pattern = true;
    if (ch === ";" || ch === "\n" || ch === "&") {
      endSegment();
      if (ch === "\n") {
        const capture = open.findLast((g) => g.literal);
        const within = { tick: open.some((g) => g.tick), paren: capture !== undefined && !capture.tick };
        for (const doc of hereDocs) i = skipHereDoc(command, i, doc, within);
        hereDocs = [];
      }
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      endSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      endWord();
      if (command[i + 1] === "&") {
        fds[2] = fds[1]; // `|&` is `2>&1 |`
        i++;
      }
      endStage();
      if (!piped) firstStage = words.length;
      piped = true;
      if (closed) closed.piped = true;
      atCommand = true;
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

/**
 * `[{ file, spanFor(lineCount, before) }]` for one non-piped segment, or [] when the segment is not a read command we parse. An entry with `earlier` (a sed
 * over several files) numbers its lines across them: `before` is the line count of those earlier operands together. Between the reads stand `{ lines }`, output
 * lines that show no file: the headings `head` and `tail` print over several files, Infinity where how many lines there are is unknown.
 */
function readsInSegment(words) {
  const [cmd, ...args] = words;
  const whole = (n) => (n > 0 ? [[1, n]] : []);
  if (cmd === "cat" || cmd === "nl") {
    return args.filter((a) => !a.startsWith("-")).map((file) => ({ file, spanFor: whole }));
  }
  if (cmd === "head" || cmd === "tail") {
    // A byte read shows an unknown number of lines, possibly a fraction of one, so it credits nothing (an under-credit is the safe side).
    if (args.some((a) => a === "--bytes" || a.startsWith("--bytes=") || /^-[qv]*c/.test(a))) return [];
    let n = HEAD_TAIL_DEFAULT;
    let allBut = false; // `head -n -5`: all but the last 5
    let fromStart = null;
    let headings = null; // what the last of `-q` and `-v` says; without either, several files get headings and one does not
    let oldCount = false;
    const files = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      let value = null;
      // Short flags cluster (`-qn 5`), and `-n` takes the rest of the word or the next one.
      const [, flags, count] = a.match(/^-([qv]*)(?:n(.*))?$/s) ?? [];
      if (flags) headings = flags.endsWith("v");
      if (count !== undefined) value = count || args[++i];
      else if (a === "--lines") value = args[++i];
      else if (a.startsWith("--lines=")) value = a.slice("--lines=".length);
      else if (/^-\d+$/.test(a)) {
        value = a.slice(1);
        oldCount = true;
      } else if (a === "--quiet" || a === "--silent") headings = false;
      else if (a === "--verbose") headings = true;
      else if (a.startsWith("-") && a !== "-") continue;
      else {
        files.push(a);
        continue;
      }
      if (value === undefined || value === null) continue;
      if (cmd === "tail" && value.startsWith("+")) fromStart = Number(value.slice(1));
      else {
        n = Number(value.replace(/^[-+]/, ""));
        allBut = cmd === "head" && value.startsWith("-");
      }
    }
    if (!Number.isFinite(n) || (fromStart !== null && !Number.isFinite(fromStart))) return [];
    // GNU tail refuses `tail -20 a b`, BSD tail runs it: whether the files were printed is unknown.
    if (cmd === "tail" && oldCount && files.length > 1) return [UNKNOWN_OUTPUT];
    headings ??= files.length > 1;
    const read = (file) => ({
      file,
      spanFor: (lc) => {
        if (lc <= 0) return [];
        if (cmd === "head") return whole(allBut ? lc - n : Math.min(n, lc));
        if (fromStart !== null) return fromStart <= lc ? [[Math.max(1, fromStart), lc]] : [];
        return n > 0 ? [[Math.max(1, lc - n + 1), lc]] : [];
      },
    });
    // `==> file <==`, after a newline from the second on: a blank line, or only the end of a last line that has no newline of its own. Stdin, `-`, gets a
    // heading too, and what it holds is unknown.
    return files.flatMap((file, k) => [...(headings ? [k ? { lines: 2, newline: true } : { lines: 1 }] : []), file === "-" ? UNKNOWN_OUTPUT : read(file)]);
  }
  if (cmd === "sed") {
    let quiet = false;
    let separate = false;
    const scripts = [];
    const files = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--separate") separate = true;
      else if (a === "--expression") scripts.push(args[++i]);
      else if (a.startsWith("--expression=")) scripts.push(a.slice("--expression=".length));
      // A script file's ranges are unknown, and an in-place edit prints into the file.
      else if (/^--(file|in-place)(=|$)/.test(a)) return [];
      else if (a.startsWith("--")) continue;
      else if (a.startsWith("-") && a !== "-") {
        // Short flags cluster (`-ne`), and `-e` takes the rest of the word or the next one.
        const [, flags, script] = a.match(/^-([^e]*)(?:e(.*))?$/s);
        if (/[fi]/.test(flags)) return [];
        if (flags.includes("n")) quiet = true;
        if (flags.includes("s")) separate = true;
        if (script !== undefined) scripts.push(script || args[++i]);
      } else files.push(a);
    }
    if (!scripts.length) scripts.push(files.shift());
    if (!quiet || scripts.includes(undefined)) return [];
    const ranges = [];
    for (const part of scripts.join("\n").split(/[;\n]/)) {
      if (!part.trim()) continue;
      const m = part.trim().match(/^(\d+)(?:,(\d+|\$))?p$/);
      if (!m) return [];
      ranges.push([Number(m[1]), m[2] === "$" ? Infinity : Number(m[2] ?? m[1])]);
    }
    if (!ranges.length) return [];
    ranges.sort((x, y) => x[0] - y[0]); // sed prints in line order, whatever order the script names the lines in
    const reads = files.map((file, k) => ({
      file,
      earlier: separate ? [] : files.slice(0, k),
      spanFor: (lc, before = 0) =>
        ranges
          .filter(([a, b]) => a >= 1 && a <= b)
          .map(([a, b]) => [Math.max(a - before, 1), Math.min(b - before, lc)])
          .filter(([a, b]) => a <= b),
    }));
    return reads.filter((r) => r.file !== "-"); // stdin is no file, but its lines count for the files after it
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

/** The tool-results path a persisted output was saved to, or null. */
function persistedPath(result) {
  const content = result?.content;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n")
    : "";
  const m = text.match(/Full output saved to: (.+)$/m);
  return m ? m[1].trim() : null;
}

/**
 * Anchored regex for a repo-relative glob: `*`, `?` and a `[…]` class stay inside one path segment and never match its leading dot (no globstar). A character
 * with a `QUOTED` mark is itself.
 */
function globRegex(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const segStart = i === 0 || pattern[i - 1] === "/";
    if (ch === "*") {
      while (pattern[i + 1] === "*") i++;
      re += (segStart ? "(?!\\.)" : "") + "[^/]*";
    } else if (ch === "?") re += (segStart ? "(?!\\.)" : "") + "[^/]";
    else if (ch === "[") {
      // Bash takes a `]` first in the class (after an optional `!` or `^`) as a member; JS would read `[]` as an empty class. Bash also splits the path before
      // it looks for classes, so a `/` before the `]` leaves the `[` literal.
      const close = pattern.indexOf("]", i + (/[!^]/.test(pattern[i + 1] ?? "") ? 3 : 2));
      if (close === -1 || pattern.slice(i, close).includes("/")) re += "\\[";
      else {
        const body = plain(pattern.slice(i + 1, close).replace(/^!/, "^")).replace(/[\\[\]]/g, "\\$&");
        re += `${segStart ? "(?![./])" : "(?!/)"}[${body}]`;
        i = close;
      }
    } else re += plain(ch).replace(/[.+^${}()|\\*?[\]]/g, "\\$&");
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return null; // Never a path worth expanding; the word stays literal.
  }
}

/** The repo-relative files (only with `dirs`: files and directories) a glob matches on disk, ignored ones included: what bash expands it to. */
function diskMatches(root, pattern, dirs = false) {
  let found = [""];
  for (const part of pattern.split("/")) {
    const re = /[*?[]/.test(part) ? globRegex(part) : null;
    found = found.flatMap((dir) => {
      if (!re) return [path.posix.join(dir, plain(part))];
      try {
        return fs.readdirSync(path.join(root, dir)).filter((name) => re.test(name)).map((name) => path.posix.join(dir, name));
      } catch {
        return []; // not a directory, or not readable
      }
    });
  }
  return found.filter((rel) => {
    try {
      return !fs.statSync(path.join(root, rel)).isDirectory() || dirs;
    } catch {
      return false;
    }
  });
}

/**
 * True when every shell locale sorts path `a` before path `b`, given that code units do. Locales disagree on case and punctuation (en_US.UTF-8 puts `ab.ts`
 * before `a.ts` and `audit.md` before `CHANGELOG.md`), so the first difference must be between two ASCII letters or digits that compare the same without case.
 */
function sortsBefore(a, b) {
  if (b.startsWith(a)) return true;
  let i = 0;
  while (a[i] === b[i]) i++;
  return /^[a-z\d]{2}$/i.test(a[i] + (b[i] ?? "")) && a[i].toLowerCase() < b[i].toLowerCase();
}

/** What `expand` puts where a glob's matches, their order or their number are in doubt. It reads as a glob without a match, so it is never taken for a file. */
const DOUBT = "*";

/** Globs shells do not agree on: `**` (deep in zsh, and in bash with globstar) and letter ranges (some locales put `B` in `[a-c]`). */
const SHELL_DEPENDENT = /\*\*|\[[^\]]*[a-z]-[a-z]/i;

/** The commands whose words `expand` works on: those `readsInSegment` parses, `for` and `cd`. */
const EXPANDED = new Set(["cat", "nl", "head", "tail", "sed", "for", "cd"]);

/** Output of unknown length in a layout: where anything printed after it stands is unknown, so nothing after it is credited. */
const UNKNOWN_OUTPUT = { lines: Infinity };

/** Substitutes `$name` and `${name}` with `value` in one word; between double quotes the value is no glob. */
function substitute(word, name, value) {
  const variable = new RegExp(`([$${QUOTED_DOLLAR}])(?:\\{${name}\\}|${name}(?![A-Za-z0-9_]))`, "g");
  return word.replace(variable, (_, dollar) => (dollar === "$" ? value : quoteGlobs(value)));
}

/** The working directory after a `cd` whose effect the parse cannot tell: no repo holds it, so no relative path under it is credited. */
const NOWHERE = "/dev/null";

/** Whether the last line of the file at `abs` has no newline; false when that cannot be told. Only a regular file is opened: a FIFO would block. */
function endsMidLine(abs) {
  let fd = null;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size === 0) return false;
    fd = fs.openSync(abs, "r");
    const last = Buffer.alloc(1);
    return fs.readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * What one Bash command printed, in order, as far as reads go: `{ file, cwd, earlier, spanFor }` per read, `{ lines: 1 }` per `echo`, `{ lines }` for the
 * headings of a `head` or `tail` over several files and `UNKNOWN_OUTPUT` for a glob without a sure match, piped and redirected ones left out.
 * `expand(words, cwd)` expands globs. A `for v in …; do …; done` loop runs its body once per (expanded) item; a loop piped after `done`, or nested, prints
 * nothing we credit. A `cd` holds up to the `)` of its subshell. Other commands' output is not counted, so a persisted-output layout can drift by those lines.
 */
function bashOutput(command, startCwd, expand) {
  const out = [];
  let cwd = startCwd;
  const subshells = []; // the parentheses we are in, outermost first, each with the directory to return to at its `)`
  const enter = (scope) => {
    while (subshells.length && subshells.at(-1).paren !== scope[subshells.length - 1]) cwd = subshells.pop().cwd;
    for (const paren of scope.slice(subshells.length)) subshells.push({ paren, cwd });
  };
  const run = ({ words, piped, to, scope, cd }) => {
    enter(scope);
    if (words[0] === "cd") {
      const dir = expand(words, cwd)[1];
      if (dir) cwd = dir === DOUBT ? NOWHERE : path.resolve(cwd, dir);
      return;
    }
    if (cd) {
      // Behind an `if`, a `{` or a pipe: whether and for how long it moves the reads after it is not worth working out.
      cwd = NOWHERE;
      return;
    }
    if (piped || to === null) return;
    if (words[0] === "echo") {
      out.push({ lines: 1 });
      return;
    }
    // A path still holding `*` or `?` is a quoted one, or a glob without a match we know of; bash may know one. A literal `[` stays, as in Next.js's `[id].tsx`.
    for (const r of readsInSegment(expand(words, cwd))) out.push(r.lines ? r : /[*?]/.test(r.file) ? UNKNOWN_OUTPUT : { ...r, cwd });
  };
  const segs = shellSegments(command);
  for (let i = 0; i < segs.length; i++) {
    const { words, scope } = segs[i];
    if (!(words[0] === "for" && words[2] === "in" && /^[A-Za-z_]\w*$/.test(words[1] ?? ""))) {
      run(segs[i]);
      continue;
    }
    const [, name] = words;
    enter(scope);
    const items = expand(["for", ...words.slice(3)], cwd).slice(1);
    const body = [];
    let done = null;
    let nested = false;
    let j = i + 1;
    for (; j < segs.length; j++) {
      let w = segs[j].words;
      if (w[0] === "do") w = w.slice(1);
      if (!w.length) continue;
      if (w[0] === "done") {
        done = segs[j];
        break;
      }
      if (w[0] === "for" || w[0] === "while") nested = true;
      body.push({ ...segs[j], words: w });
    }
    i = j;
    if (done?.piped) continue;
    const prints = body.some((b) => b.to !== null);
    if (!done || nested) {
      if (prints) out.push(UNKNOWN_OUTPUT);
      continue;
    }
    for (const item of items) {
      if (prints && /[*?]/.test(item)) out.push(UNKNOWN_OUTPUT); // how often the body runs is unknown
      if (item === DOUBT) continue;
      enter(scope); // the item before may have ended inside the body's subshell
      for (const b of body) run({ ...b, words: b.words.map((w) => substitute(w, name, item)) });
    }
  }
  return out;
}

/** Commands whose file arguments are searched, never read: grep and its relatives. */
const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);

/** Search options that take the next word as their value (so it is never a pattern or a file); `--opt=value` forms are one word already. */
const SEARCH_VALUE_FLAGS = new Set([
  "-A", "-B", "-C", "-m", "-g", "-t", "-T", "-d", "-D",
  "--after-context", "--before-context", "--context", "--max-count", "--glob", "--type", "--type-not", "--include", "--exclude", "--exclude-dir",
  "--exclude-from", "--max-depth", "--binary-files", "--devices", "--directories", "--label",
]);

/** The file operands of a grep-like command's words (after the command): the first operand is the pattern unless `-e`/`-f` supplied it. */
function searchOperands(args) {
  const out = [];
  let patternGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-e" || a === "-f" || a === "--regexp" || a === "--file") {
      patternGiven = true;
      i++;
    } else if (SEARCH_VALUE_FLAGS.has(a)) i++;
    else if (a.startsWith("-")) continue;
    else if (!patternGiven) patternGiven = true;
    else out.push(a);
  }
  return out;
}

/** The runs of consecutive line numbers a Read result prints, in order: lines 1, 2 and 9 are `[1, 2]` and `[9, 9]`, never `[1, 9]`. */
function numberedRuns(text) {
  const seen = new Set();
  // Split on "\n" only: the `m` flag would also start a line after \r, U+2028 or U+2029, which file content can hold and so could forge a number.
  for (const line of text.split("\n")) {
    const m = /^ *(\d+)\t/.exec(line);
    if (m) seen.add(Number(m[1]));
  }
  const runs = [];
  for (const n of [...seen].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  return runs;
}

/**
 * What a Read's result shows of a file (or saved output) of `lc` lines, the one place that decides which lines a Read earns: `runs`, the runs of consecutive
 * lines shown, clamped to the call's offset and limit and to `lc`; and `outcome`: `unnumbered` when the result has no numbered line, `truncated` when it ends
 * before the lines asked for do (never for an unknown `lc`, Infinity), else `ok`.
 */
function shownLines(input, result, lc) {
  const shown = numberedRuns(resultText(result));
  const offset = Math.max(1, Number(input?.offset) || 1);
  const limit = Number(input?.limit) > 0 ? Number(input.limit) : 0;
  const end = Math.min(limit ? offset + limit - 1 : Infinity, lc);
  const runs = shown.map(([a, b]) => [Math.max(a, offset), Math.min(b, end)]).filter(([a, b]) => a <= b);
  if (!shown.length) return { runs, outcome: "unnumbered" };
  const last = (runs.at(-1) ?? shown.at(-1))[1];
  const cutShort = lc !== Infinity && last < Math.min(lc, offset + (limit || WHOLE_READ_CAP) - 1);
  return { runs, outcome: cutShort ? "truncated" : "ok" };
}

/**
 * The notice Claude Code gives for a Bash call in the background, on a line of its own behind whatever the command had printed: `Command running in background
 * with ID: …`, `Command did not complete within its … timeout and was moved to the background (ID: …)` or `Command was moved to the background (ID: …) after
 * running for …`, each followed by `. Output is being written to: …`. No `m` flag, for the reason in `numberedRuns`.
 */
const BACKGROUND_NOTICE = /(?:^|\n)Command [^\n]{0,80}\bbackground [^\n]{0,20}\bID: \w+[^\n]{0,60}\. Output is being written to: /;

/**
 * Whether a Bash call ran in the background, from the start or moved there while it ran. Its result shows at most the output up to that moment, and not which
 * reads that covers, so none of them counts.
 */
function ranInBackground(input, result) {
  return input.run_in_background === true || BACKGROUND_NOTICE.test(resultText(result));
}

/** A tool_use worth an event: reads, shell calls and searches. Everything else (edits, web, the agent's own plumbing) is not file evidence. */
const EVENT_KINDS = { Read: "read", Bash: "shell", Grep: "search", Glob: "search" };

/**
 * Read spans per repo-relative file from one subagent transcript.
 * `files` (repo-relative paths) is what Bash globs expand against; by default the repo's tracked and untracked-not-ignored files, listed on first use.
 *
 * Two optional hooks tap the parse before `unionSpans` merges anything and change nothing it returns. `onEvent(event)` gets one event per logical tool call
 * (Read, Bash, Grep, Glob) in transcript order: `{ toolId, toolKind: "read" | "saved_read" | "shell" | "search", outcome, timestamp, files: [{ rel, kind }],
 * fragments: [{ rel, lo, hi, confidence }] }`. A replayed call (same id, same input) gives no second event. `kind` is read | search | filtered | saved;
 * `outcome` is ok | failed | unpaired | truncated | empty | unnumbered | saved (also a background command) | unsupported (also a shell read whose result is
 * too short for it); `confidence` is observed (a numbered Read, with gaps in the numbering split into separate fragments) or inferred (shell output, a saved
 * output). `onIssue({ code, rel })` reports what could not be trusted: record_malformed, tool_id_missing, tool_id_conflict, tool_unpaired,
 * read_unnumbered, saved_output_unresolved, tool_input_unsupported, shell_output_short.
 *
 * What a shell read earns comes from its parsed command, with the result as a ceiling: when the lines of all its reads together, one printed twice counted
 * twice, are more than the result holds (`CUT_BLANK_LINES` aside), the whole call earns nothing. The count is no proof of which lines were shown; it keeps a
 * command shape the parser misreads from marking a file nobody saw as read. Text the tool adds to a result only makes the check weaker.
 * @param {string} jsonl
 * @param {{ repoRoot: string, aliases?: string[], lineCount: (rel: string) => number, files?: string[],
 *   onEvent?: (event: object) => void, onIssue?: (issue: { code: string, rel: string | null }) => void }} opts
 * @returns {Map<string, { spans: [number, number][], okReads: number, errored: boolean }>}
 */
export function readSpans(jsonl, { repoRoot, aliases, lineCount, files, onEvent, onIssue }) {
  const mapPath = makeMapper(repoRoot, aliases ?? defaultAliases(repoRoot));
  let fileList = files ?? null;
  const repoFiles = () => {
    if (fileList === null) {
      try {
        const z = gitSafe(repoRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: 64 * 1024 * 1024,
        });
        fileList = [...new Set(z.split("\0").filter(Boolean))];
      } catch {
        fileList = [];
      }
    }
    return fileList;
  };
  /**
   * Words with every glob (from index 1 on) replaced by its sorted absolute matches; an unmatched or out-of-repo glob stays literal, as in bash. The matches
   * come from the repo's file list, and the order from code units. Where the shell may have seen others, or another order, a `DOUBT` goes in front: the files
   * may still have been printed, but where in the output is unknown. A literal `[…]` that matches only files git does not list becomes `DOUBT` alone.
   */
  const expand = (words, cwd) => {
    if (!EXPANDED.has(words[0])) return words.map(plain);
    const outWords = [words[0]];
    for (const w of words.slice(1)) {
      const rel = /[*?[]/.test(w) ? mapPath(w, cwd) : null;
      // The directory we stand in is no part of the pattern, even when it is called `[id]`.
      const base = path.isAbsolute(w) ? null : mapPath(cwd, cwd);
      const glob = rel === null || base === null ? rel : path.posix.join(quoteGlobs(base), w);
      const re = glob ? globRegex(glob) : null;
      if (!re) {
        outWords.push(plain(w));
        continue;
      }
      const hits = repoFiles().filter((f) => re.test(f)).sort();
      // A list the caller passed is taken as complete; git's leaves out ignored files and keeps deleted ones.
      const onDisk = files ? hits : diskMatches(repoRoot, glob, words[0] === "cd").sort();
      if (!hits.length) outWords.push(onDisk.length && !/[*?]/.test(w) ? DOUBT : plain(w));
      else {
        const sameList = onDisk.length === hits.length && hits.every((f, i) => f === onDisk[i]);
        const sameOrder = hits.every((f, i) => i === 0 || sortsBefore(hits[i - 1], f));
        // `[id].ts` next to a `d.ts` is the match, or the literal file when it is the value of an unquoted `$f`, which zsh does not expand.
        const named = plain(rel);
        const literal = repoFiles().includes(named) || (!files && fs.existsSync(path.join(repoRoot, named)));
        if (!sameList || !sameOrder || literal || SHELL_DEPENDENT.test(w)) outWords.push(DOUBT);
        outWords.push(...hits.map((f) => path.join(repoRoot, ...f.split("/"))));
      }
    }
    return outWords;
  };
  const issue = (code, rel = null) => onIssue?.({ code, rel });
  const recs = records(jsonl, () => issue("record_malformed"));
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
  const touch = (ev, rel, kind) => {
    if (ev && !ev.files.some((f) => f.rel === rel && f.kind === kind)) ev.files.push({ rel, kind });
  };
  const fragment = (ev, rel, lo, hi, confidence) => ev?.fragments.push({ rel, lo, hi, confidence });

  // Persisted outputs: absolute tool-results path → the output's layout, `{ rel, spans }` blocks and `{ lines }` filler in print order. With an
  // `UNKNOWN_OUTPUT` in it, its length is Infinity.
  const saved = new Map();
  const layoutLength = (layout) => layout.reduce((n, b) => n + (b.lines ?? b.spans.reduce((m, [a, z]) => m + z - a + 1, 0)), 0);
  /** The source lines behind the lines `[from, to]` of a persisted output: `{ rel, spans }` blocks in print order, none without a span. */
  const linesBehind = (layout, from, to) => {
    const blocks = [];
    let pos = 1;
    for (const b of layout) {
      if (b.lines) {
        pos += b.lines;
        if (pos === Infinity) break;
        continue;
      }
      const spans = [];
      for (const [a, z] of b.spans) {
        const lo = Math.max(from, pos);
        const hi = Math.min(to, pos + (z - a));
        if (lo <= hi) spans.push([a + (lo - pos), a + (hi - pos)]);
        pos += z - a + 1;
      }
      if (spans.length) blocks.push({ rel: b.rel, spans });
    }
    return blocks;
  };
  /** Credits one successful read with its `{ rel, spans }` blocks; a block without a span (an empty file) still counts as read. */
  const credit = (blocks, ev) => {
    for (const { rel, spans } of blocks) {
      entry(rel).spans.push(...spans);
      touch(ev, rel, "read");
      for (const [lo, hi] of spans) fragment(ev, rel, lo, hi, "inferred");
    }
    for (const rel of new Set(blocks.map((b) => b.rel))) entry(rel).okReads += 1;
  };

  /**
   * The spans of a printed read, of a file (or saved output) of `lc` lines. A read numbered across files needs the length of every earlier operand: one we
   * cannot tell (stdin, outside the repo, an unmatched glob, a path no lines were counted for) gives null: this one is not credited, the safe side.
   */
  const spansOfRead = (p, lc) => {
    let before = 0;
    for (const file of p.earlier ?? []) {
      const layout = saved.get(path.resolve(p.cwd, file));
      const rel = layout || file === "-" || /[*?]/.test(file) ? null : mapPath(file, p.cwd);
      const n = layout ? layoutLength(layout) : rel === null ? 0 : safeCount(rel);
      if (n === 0 || n === Infinity) return null;
      before += n;
    }
    return p.spanFor(lc, before);
  };

  /** What the search and filter parts of a Bash command touched: grep-like operands are search, a read piped into a filter is filtered. */
  const shellTouches = (ev, command, cwd) => {
    for (const seg of shellSegments(command)) {
      // Only the first pipe stage names files: later stages' words (`head`, `-5`, a grep pattern) are not operands of it.
      const words = seg.words.slice(0, seg.first);
      if (SEARCH_COMMANDS.has(words[0])) {
        for (const operand of searchOperands(words.slice(1).map(plain))) {
          const rel = mapPath(operand, cwd);
          if (rel !== null) touch(ev, rel, "search");
        }
      } else if (seg.piped && seg.to !== null) {
        for (const r of readsInSegment(expand(words, cwd))) {
          const rel = r.lines || r.file === DOUBT ? null : mapPath(r.file, cwd);
          if (rel !== null) touch(ev, rel, "filtered");
        }
      }
    }
  };

  /** Credits one paired tool call (the ledger's parse) and, when `ev` is given, notes what it touched and showed. */
  const handle = (rec, c, result, ev) => {
    const failed = result.is_error === true;
    if (failed && ev) ev.outcome = "failed";
    if (c.name === "Read") {
      const layout = typeof c.input?.file_path === "string" ? saved.get(path.resolve(rec.cwd || repoRoot, c.input.file_path)) : undefined;
      if (layout) {
        if (ev) ev.toolKind = "saved_read";
        if (failed) return;
        const { runs, outcome } = shownLines(c.input, result, layoutLength(layout));
        for (const [lo, hi] of runs) credit(linesBehind(layout, lo, hi), ev);
        if (ev) ev.outcome = outcome;
        if (ev && outcome === "unnumbered") issue("read_unnumbered");
        return;
      }
      const rel = mapPath(c.input?.file_path, rec.cwd);
      if (rel === null) {
        if (ev && typeof c.input?.file_path !== "string") {
          ev.outcome = "unsupported";
          issue("tool_input_unsupported");
        }
        return;
      }
      const e = entry(rel);
      touch(ev, rel, "read");
      if (failed) {
        e.errored = true;
        return;
      }
      e.okReads += 1;
      // A file the model did not see never counts as read: the span is what the result shows, clamped to the request and to the file.
      const lc = safeCount(rel);
      const { runs, outcome } = shownLines(c.input, result, lc);
      if (ev) {
        for (const [lo, hi] of runs) fragment(ev, rel, lo, hi, "observed");
        if (lc === 0) ev.outcome = "empty";
        else if (!runs.length) {
          ev.outcome = "unnumbered";
          issue("read_unnumbered", rel);
        } else ev.outcome = outcome;
      }
      // The ledger keeps a gap in the numbering whole; only the event's fragments split it.
      if (runs.length) e.spans.push([runs[0][0], runs.at(-1)[1]]);
    } else if (c.name === "Bash" && typeof c.input?.command === "string") {
      const printed = bashOutput(c.input.command, rec.cwd || repoRoot, expand);
      if (ev) shellTouches(ev, c.input.command, rec.cwd || repoRoot);
      if (!failed && ranInBackground(c.input, result)) {
        // How much the agent saw is unknown, and no layout is kept: a later read of the output file earns nothing, so the files are read again.
        if (ev) ev.outcome = "saved";
        for (const p of printed) {
          const rel = p.lines ? null : mapPath(p.file, p.cwd);
          if (rel !== null) touch(ev, rel, "saved");
        }
        return;
      }
      if (!failed && outputPersisted(result)) {
        // The agent saw a 2 KB preview; the rest counts only once it reads the saved file.
        if (ev) ev.outcome = "saved";
        const where = persistedPath(result);
        if (!where) {
          if (ev) issue("saved_output_unresolved"); // a replayed call changes no count
          return;
        }
        const layout = [];
        let midLine = false; // whether the file printed last left its last line without a newline
        for (const p of printed) {
          if (p.lines) {
            layout.push(p.newline && midLine ? { lines: p.lines - 1 } : p);
            midLine = false;
            continue;
          }
          const rel = mapPath(p.file, p.cwd);
          const lc = rel === null ? 0 : safeCount(rel);
          const spans = lc ? spansOfRead(p, lc) : null; // no count: outside the repo, ignored, gone or empty
          layout.push(spans ? { rel, spans } : UNKNOWN_OUTPUT);
          midLine = spans?.at(-1)?.[1] === lc && endsMidLine(path.join(repoRoot, rel));
          if (rel !== null) touch(ev, rel, "saved");
        }
        saved.set(path.resolve(where), layout);
        return;
      }
      const reads = []; // what each read earns if the output holds it, as the blocks `credit` takes
      for (const p of printed) {
        if (p.lines) continue;
        const layout = saved.get(path.resolve(p.cwd, p.file));
        if (layout) {
          if (failed) continue;
          for (const [a, z] of spansOfRead(p, layoutLength(layout)) ?? []) reads.push(linesBehind(layout, a, z));
          continue;
        }
        const rel = mapPath(p.file, p.cwd);
        if (rel === null) continue;
        if (failed) {
          entry(rel).errored = true;
          touch(ev, rel, "read");
          continue;
        }
        reads.push([{ rel, spans: spansOfRead(p, safeCount(rel)) ?? [] }]);
      }
      // Counted before any union: a line printed twice stands in the output twice.
      const earned = layoutLength(reads.flat());
      if (earned > countLines(resultText(result)) + CUT_BLANK_LINES) {
        for (const { rel } of reads.flat()) touch(ev, rel, "read");
        if (ev) {
          ev.outcome = "unsupported";
          issue("shell_output_short"); // a replayed call changes no count
        }
        return;
      }
      for (const blocks of reads) credit(blocks, ev);
    } else if (ev && c.name === "Bash") {
      ev.outcome = "unsupported";
      issue("tool_input_unsupported");
    } else if (ev && c.name === "Grep") {
      const rel = mapPath(c.input?.path, rec.cwd || repoRoot);
      if (rel !== null) touch(ev, rel, "search");
    }
  };

  /** An unpaired call credits nothing; its event still says which files it was aimed at. */
  const aim = (rec, c, ev) => {
    ev.outcome = "unpaired";
    issue("tool_unpaired");
    const cwd = rec.cwd || repoRoot;
    if (c.name === "Read") {
      const rel = mapPath(c.input?.file_path, rec.cwd);
      if (rel !== null) touch(ev, rel, "read");
    } else if (c.name === "Bash" && typeof c.input?.command === "string") {
      for (const p of bashOutput(c.input.command, cwd, expand)) {
        const rel = p.lines ? null : mapPath(p.file, p.cwd);
        if (rel !== null) touch(ev, rel, "read");
      }
      shellTouches(ev, c.input.command, cwd);
    } else if (c.name === "Grep") {
      const rel = mapPath(c.input?.path, cwd);
      if (rel !== null) touch(ev, rel, "search");
    }
  };

  const calls = new Map(); // tool id → the call's name and input, to tell a replay from a conflicting reuse
  for (const rec of recs) {
    if (rec.type !== "assistant") continue;
    for (const c of contentOf(rec)) {
      if (c.type !== "tool_use") continue;
      let ev = null;
      const toolKind = Object.hasOwn(EVENT_KINDS, c.name) ? EVENT_KINDS[c.name] : null;
      if (toolKind && (onEvent || onIssue)) {
        if (typeof c.id !== "string" || !c.id) issue("tool_id_missing");
        else {
          const print = JSON.stringify([c.name, c.input ?? null]);
          const first = calls.get(c.id);
          if (first === undefined) {
            calls.set(c.id, print);
            ev = { toolId: c.id, toolKind, outcome: "ok", timestamp: rec.timestamp ?? null, files: [], fragments: [] };
          } else if (first !== print) issue("tool_id_conflict");
        }
      }
      const result = results.get(c.id);
      if (!result) {
        // No result: the call never completed, so the agent saw nothing.
        if (ev) aim(rec, c, ev);
      } else handle(rec, c, result, ev);
      if (ev && onEvent) onEvent(ev);
    }
  }
  for (const e of out.values()) e.spans = unionSpans(e.spans);
  return out;
}

/** Share of `lineCount` lines the entry's spans cover, 0..1. An empty file counts as fully read when any read of it succeeded. */
export function coveredFraction(entry, lineCount) {
  if (!lineCount) return entry.okReads > 0 ? 1 : 0;
  let covered = 0;
  for (const [a, b] of unionSpans(entry.spans)) {
    const lo = Math.max(a, 1);
    const hi = Math.min(b, lineCount);
    if (lo <= hi) covered += hi - lo + 1;
  }
  return Math.max(0, Math.min(1, covered / lineCount));
}

/**
 * Usage and activity of one transcript. Token numbers are counted once per `message.id` (the last record of a message wins: it carries the final output
 * count): `inputTotal`, `input`, `cacheRead`, `cacheCreation`, `output`, `messages`. Activity: `toolCalls` is the distinct `tool_use` ids in assistant
 * records, `peakContext` the largest per-message input total (`input + cacheRead + cacheCreation`; 0 with no usage), and `compacted` is 1 when any record
 * is a `compact_boundary` system record, else 0. An empty transcript gives zeros.
 */
export function transcriptUsage(jsonl) {
  const byId = new Map();
  const toolIds = new Set();
  let compacted = 0;
  for (const rec of records(jsonl)) {
    if (rec.type === "system" && rec.subtype === "compact_boundary") compacted = 1;
    const msg = rec.message;
    if (rec.type === "assistant" && Array.isArray(msg?.content)) {
      for (const block of msg.content) if (block?.type === "tool_use" && block.id) toolIds.add(block.id);
    }
    if (!msg || !msg.usage) continue;
    const id = msg.id ?? rec.uuid;
    if (id) byId.set(id, msg.usage);
  }
  const total = { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: byId.size, toolCalls: toolIds.size, peakContext: 0, compacted };
  for (const u of byId.values()) {
    const input = u.input_tokens || 0;
    const cacheRead = u.cache_read_input_tokens || 0;
    const cacheCreation = u.cache_creation_input_tokens || 0;
    total.input += input;
    total.cacheRead += cacheRead;
    total.cacheCreation += cacheCreation;
    total.output += u.output_tokens || 0;
    total.peakContext = Math.max(total.peakContext, input + cacheRead + cacheCreation);
  }
  total.inputTotal = total.input + total.cacheRead + total.cacheCreation;
  return total;
}
