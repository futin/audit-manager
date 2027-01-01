// Pure parser for legacy markdown audit reports (no I/O): header, report card, overall, census, Not covered, section split, and the findings rows.
// Every value but the Not covered bullets is read after stripping emphasis and code markup (`**`, `*`, backticks).

import { DIMENSIONS } from "./dimensions.mjs";
import { CARRIED_REASONS, SEVERITIES, STATUSES } from "./run-schema.mjs";

const LABELS = ["Tier", "Dimensions run", "Dimensions skipped", "Not requested", "Census topline", "Census", "Scope", "Prior report"];
const LABEL_RE = new RegExp(`(?:^|\\n|\\s·\\s)(?:-\\s+)?(${LABELS.join("|")}):`, "g");
const SECTION_KEYS = [
  ["critical", /^critical/i],
  ["important", /^important/i],
  ["minor", /^minor/i],
  ["still-open", /^still open/i],
  ["resolved", /^resolved/i],
  ["refuted", /^refuted/i],
  ["not-covered", /^not covered/i],
];

const strip = (s) => s.replace(/[*`]/g, "");
/** `s` without the white space and the characters of `extra` at its end: a loop, because a pattern for it rescans every run of them. */
function trimEndOf(s, extra) {
  let end = s.length;
  while (end > 0 && (extra.includes(s[end - 1]) || /\s/.test(s[end - 1]))) end--;
  return s.slice(0, end);
}
const num = (s) => Number(s.replace(/,/g, ""));

/** `sections(md)`: section key → body lines, for each `## ` section whose title names a known section. Fenced code is not scanned for headings. */
export function sections(md) {
  const out = new Map();
  let current = null;
  let fenced = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (!fenced && /^##\s/.test(line)) {
      const title = strip(line.slice(2).trim());
      const hit = SECTION_KEYS.find(([, re]) => re.test(title));
      current = hit ? hit[0] : null;
      if (current && !out.has(current)) out.set(current, []);
    } else if (current) out.get(current).push(line);
  }
  return out;
}

/** The header block: everything between the H1 and the first `## ` heading, markup stripped, `---` rules dropped. */
function headerText(md) {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^#\s/.test(l));
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  return strip((end < 0 ? rest : rest.slice(0, end)).filter((l) => !/^\s*-{3,}\s*$/.test(l)).join("\n"));
}

/** label → value, each value running to the next header label (any of the three dressings). */
function headerFields(md) {
  const text = headerText(md);
  const hits = [...text.matchAll(LABEL_RE)].map((m) => ({ label: m[1], at: m.index, end: m.index + m[0].length }));
  const fields = {};
  hits.forEach((h, i) => {
    const raw = text.slice(h.end, i + 1 < hits.length ? hits[i + 1].at : text.length);
    if (!(h.label in fields)) fields[h.label] = trimEndOf(raw, "·").trim();
  });
  return fields;
}

function parseCensus(value) {
  if (value == null) return { files: null, loc: null, topLanguages: [] };
  const files = /(\d[\d,]*)\s+files\b/.exec(value);
  let total = null;
  for (const m of value.matchAll(/(\d[\d,]*)\s+LOC\b/g)) {
    const before = value.slice(0, m.index);
    const owned = /([A-Za-z][\w+#.-]*)\s+$/.exec(before);
    if (!owned || /^(files?|total|about|approx)$/i.test(owned[1])) {
      total = num(m[1]);
      break;
    }
  }
  const topLanguages = [];
  for (const item of value.split(/,(?!\d)|[·()]|\.(?=\s|$)/)) {
    const m = /(?:^|[:;—–])\s*([A-Za-z][\w+#.-]*)\s+(\d[\d,]*)(?:\s+LOC)?\s*$/.exec(item.trim());
    if (m && topLanguages.length < 5) topLanguages.push([m[1], num(m[2])]);
  }
  return { files: files ? num(files[1]) : null, loc: total == null ? null : { total, source: null, docs: null }, topLanguages };
}

export function parseHeader(md) {
  const f = headerFields(md);
  const tier = /^(quick|deep)\b/i.exec(f.Tier ?? "");
  const prior = f["Prior report"] ?? "";
  const linked = /\]\(([^)\s]+)\)/.exec(prior);
  const link = linked ?? /^(\S+\.md)\b/.exec(prior);
  // `priorLinked`: the path is a markdown link target (relative to the report's folder), not a bare path (relative to the repo).
  return { tier: tier ? tier[1].toLowerCase() : null, census: parseCensus(f["Census topline"] ?? f.Census), priorLink: link ? link[1] : null,
    priorLinked: Boolean(linked) };
}

/** `parseCard(md)`: one row per report-card table row; `null` when there is no `## Report card` table. */
export function parseCard(md) {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => /^##\s+Report card\b/i.test(l));
  if (at < 0) return null;
  const rows = [];
  let inTable = false;
  for (const line of lines.slice(at + 1)) {
    if (/^##\s/.test(line)) break;
    if (!/^\s*\|/.test(line)) {
      if (inTable && line.trim() === "") break; // the first table ends at its first blank line
      continue;
    }
    inTable = true;
    const cells = line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => strip(c).replace(/\\\|/g, "|").trim());
    if (cells.length < 3 || /^dimension$/i.test(cells[0]) || /^:?-{3,}/.test(cells[0])) continue;
    const grade = /^[A-F]$/.exec(cells[1]);
    const cim = /(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)/.exec(cells[2]);
    rows.push({
      dim: cells[0],
      grade: grade ? grade[0] : null,
      C: grade && cim ? Number(cim[1]) : 0,
      I: grade && cim ? Number(cim[2]) : 0,
      M: grade && cim ? Number(cim[3]) : 0,
      note: cells.slice(3).join("|"),
    });
  }
  return rows.length ? rows : null;
}

const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/;
const NO_BUMP_RE = /\bno bump\b|\bnot (?:\w+ )*bump|\bbump\w* (?:is |was )?(?:not|never)\b|\bwithout (?:a )?bump/i;

/** `parseOverall(md)`: grade from the `Overall: X` line; bump from the first sentence of that paragraph mentioning one, ignoring dated sentences. */
export function parseOverall(md) {
  const lines = md.split("\n").map(strip);
  const at = lines.findIndex((l) => /^\s*Overall:\s*[A-F]\b/.test(l));
  if (at < 0) return { grade: null, bump: false };
  const para = [];
  for (const l of lines.slice(at)) {
    if (!l.trim()) break;
    para.push(l.trim());
  }
  const text = para.join(" ");
  const grade = /^Overall:\s*([A-F])\b/.exec(text)[1];
  for (const s of text.split(/(?<=[.!?])\s+/)) {
    if (!/bump/i.test(s) || DATE_RE.test(s)) continue;
    return { grade, bump: !NO_BUMP_RE.test(s) && /bump(?:s|ed)\b/i.test(s) };
  }
  return { grade, bump: false };
}

/**
 * `parseNotCovered(md)`: the *Not covered* bullets without `- `. This is the one value exempt from markup stripping: the spec keeps the text as written,
 * and stripping would turn `` `*.tsx` `` into `.tsx`.
 * An indented continuation line joins its bullet with a space. */
export function parseNotCovered(md) {
  const out = [];
  for (const line of sections(md).get("not-covered") ?? []) {
    if (/^-\s+/.test(line)) out.push(line.replace(/^-\s+/, "").trimEnd());
    else if (out.length && /^\s+\S/.test(line)) out[out.length - 1] += ` ${line.trim()}`;
  }
  return out;
}

// ---- Findings ----
// The spec's *Findings* section is the contract: line shapes 1–3, context fills, candidate lines, escaped pipes and the section → status table.

const FINDING_SECTIONS = ["critical", "important", "minor", "still-open", "resolved", "refuted"];
// Severities, statuses and carried reasons are run-schema.mjs's own, so a rename there reaches the importer instead of failing validateRun.
const status = (name) => {
  if (!STATUSES.includes(name)) throw new Error(`legacy-parse: ${name} is not a run.json status`);
  return name;
};
const [CRITICAL, IMPORTANT, MINOR] = SEVERITIES; // run-schema orders them Critical, Important, Minor
const SECTION_SEVERITY = { critical: CRITICAL, important: IMPORTANT, minor: MINOR };
const SECTION_STATUS = { critical: status("new"), important: status("new"), minor: status("new"), resolved: status("resolved"),
  refuted: status("refuted") };
const [STILL_OPEN, CARRIED_UNCHANGED, CARRIED_NOT_RUN] = ["still-open", "carried-unchanged", "carried-not-run"].map(status);
const KEY_ORDER = ["section", "severity", "dimensions", "file", "line", "range", "was", "claim", "evidence", "failureScenario", "verification", "fix", "status",
  "reason"];
// A bold or italic label ending in `.` or `:` (`**Failure scenario.**`, `*Verification (UPHELD):*`).
const ENTRY_LABEL_RE = /(\*\*|\*)([A-Z][^*\n]{0,120}?[.:])\1(?!\*)/g;

const clean = (s) => strip(s).replace(/\\\|/g, "|").replace(/\s+/g, " ").trim();
const isCandidateLine = (line) => (line.match(/\s\|\s/g) ?? []).length >= 3;

function parseSeverity(cell) {
  const word = /^[a-z]+/i.exec(clean(cell))?.[0].toLowerCase();
  return SEVERITIES.find((s) => s.toLowerCase() === word) ?? null;
}

function parseDims(cell) {
  const dims = clean(cell).toLowerCase().split("+").map((d) => d.trim());
  return dims.every((d) => DIMENSIONS.includes(d)) ? dims : null;
}

/**
 * `file:line`, `file:a-b`, `file:symbol` or a bare path → `{ file, line?, range? }`; anything else → `null`. A comma-separated list of locations
 * (`a.ts:1-9, b.ts:4-12`, cad 2026-08-27) reads as its first one.
 */
function parseLocation(cell) {
  const s = clean(cell);
  if (/,\s/.test(s)) {
    const all = s.split(/,\s+/).map(parseLocation);
    return all.every(Boolean) ? all[0] : null;
  }
  let m = /^(\S+?):(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(s);
  if (m) return m[3] ? { file: m[1], line: Number(m[2]), range: [Number(m[2]), Number(m[3])] } : { file: m[1], line: Number(m[2]) };
  m = /^(\S+?):[A-Za-z_$][\w$.]*(?:\(\))?$/.exec(s);
  if (m) return { file: m[1] };
  return /^[^\s:]*[./][^\s:]*$/.test(s) && /\w/.test(s) ? { file: s } : null;
}

/** Strips a `(was file:line)` or a `; was file:line` suffix from `text` and returns it as the previous location. Other parentheticals stay. */
function takeWas(text) {
  for (const re of [/\s*\(was\s+([^)]+)\)/, /\s*;\s*was\s+([^\s)]+?)\.?(?=\)|\s*$)/]) {
    const m = re.exec(text);
    const loc = m && parseLocation(m[1]);
    if (loc && loc.line != null) return [text.slice(0, m.index) + text.slice(m.index + m[0].length), { file: loc.file, line: loc.line }];
  }
  return [text, undefined];
}

function statusFor(section, cell) {
  if (section !== "still-open") return { status: SECTION_STATUS[section] };
  const m = /^not re-checked\s*[—–-]+\s*(.*)$/.exec(clean(cell ?? "").toLowerCase());
  if (m && m[1].startsWith("file unchanged")) return { status: CARRIED_UNCHANGED };
  const reason = m && CARRIED_REASONS.find((r) => m[1].startsWith(r));
  return reason ? { status: CARRIED_NOT_RUN, reason } : { status: STILL_OPEN };
}

/**
 * One finding from its cells, or `null` when a field cannot be read. `sev` is `undefined` when the shape has no severity: the Critical / Important /
 * Minor sections then fill it, the other sections cannot (a bullet passes its own `Minor` default instead).
 */
function makeRow(section, { sev, dims, loc, claim, evidence = "", statusCell }) {
  const severity = sev === undefined ? SECTION_SEVERITY[section] ?? null : parseSeverity(sev);
  const dimensions = parseDims(dims);
  const [locText, wasLoc] = takeWas(loc);
  const where = parseLocation(locText);
  const [claimText, wasClaim] = takeWas(claim);
  const [statusText, wasStatus] = takeWas(statusCell ?? "");
  if (!severity || !dimensions || !where || !clean(claimText)) return null;
  const was = wasLoc ?? wasClaim ?? wasStatus;
  return { section, severity, dimensions, ...where, ...(was && { was }), claim: clean(claimText), evidence: clean(evidence), failureScenario: "",
    verification: "", ...statusFor(section, statusText) };
}

/** Shape 1: `Severity | dims | file:line | claim | evidence`, or the 4-field line without evidence. Extra ` | ` go to the evidence. */
function lineRow(section, text) {
  const parts = text.trim().split(/\s+\|\s+/);
  if (parts.length < 4) return null;
  return makeRow(section, { sev: parts[0], dims: parts[1], loc: parts[2], claim: parts[3], evidence: parts.slice(4).join(" | ") });
}

/**
 * Shape 3: a bullet naming `file:line`, a claim, and its dimension with an optional severity at the end: `(dims[, Severity])` (lookout) or
 * `— dims (Severity)` (cad 2026-10-15, where `; was …` sits inside that parenthesis).
 */
function bulletRow(section, text) {
  const [t, was] = takeWas(text);
  const loc = [...t.matchAll(/`([^`\s]+)`|(\S+:\d+(?:-\d+)?)/g)].find((m) => parseLocation(m[1] ?? m[2])?.line != null);
  if (!loc) return null;
  const rest = t.slice(0, loc.index) + t.slice(loc.index + loc[0].length);
  const tail = /\s[—–-]\s*([a-z-]+(?:\+[a-z-]+)*)\s*\(\s*(critical|important|minor)\b[^)]*\)\s*\.?\s*$/i.exec(rest)
    ?? /\(\s*([a-z-]+(?:\s*\+\s*[a-z-]+)*)\s*(?:,\s*(critical|important|minor)\b[^)]*)?\)\s*\.?\s*$/i.exec(rest);
  if (!tail) return null;
  const claim = trimEndOf(rest.slice(0, tail.index).replace(/^[\s—–:-]+/, ""), "—–:;-");
  const row = makeRow(section, { sev: tail[2] ?? SECTION_SEVERITY[section] ?? MINOR, dims: tail[1], loc: loc[1] ?? loc[2], claim });
  return row && was && !row.was ? { ...row, was } : row;
}

/** Shape 2: a table, columns located by header name; a body row whose cell count differs from the header's is unparsed. */
function tableRows(section, block, out) {
  const cells = (line) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
  const isSep = (line) => cells(line).every((c) => /^:?-{3,}:?$/.test(c));
  if (block.length < 2 || !isSep(block[1])) {
    out.unparsed.push(...block); // not headed: its first line is a body row of a table cut by a blank line
    return;
  }
  const head = cells(block[0]).map((c) => clean(c).toLowerCase());
  const col = (re) => head.findIndex((h) => re.test(h));
  const at = { sev: col(/^severity/), dims: col(/^dimensions?$/), loc: col(/^(location|file(:line)?|where)\b/), claim: col(/^(claim|finding)/),
    evidence: col(/^evidence/), status: col(/^status/) };
  for (const line of block.slice(1)) {
    if (isSep(line)) continue;
    const c = cells(line);
    const get = (k) => (at[k] < 0 ? undefined : c[at[k]]);
    const row = c.length === head.length && at.dims >= 0 && at.loc >= 0 && at.claim >= 0
      && makeRow(section, { sev: get("sev"), dims: get("dims"), loc: get("loc"), claim: get("claim"), evidence: get("evidence"), statusCell: get("status") });
    if (row) out.rows.push(row);
    else out.unparsed.push(line);
  }
}

/** An entry's paragraph: labelled parts fill `failureScenario`, `verification`, `fix` and `dimensions`; unlabelled `UPHELD` / `REFUTED` is verification. */
function applyEntryText(row, text) {
  const hits = [...text.matchAll(ENTRY_LABEL_RE)];
  const parts = [{ label: "", body: text.slice(0, hits[0]?.index ?? text.length) }];
  hits.forEach((h, k) => parts.push({ label: h[2].slice(0, -1).trim(), body: text.slice(h.index + h[0].length, hits[k + 1]?.index ?? text.length) }));
  const put = (key, value) => {
    if (value) row[key] = row[key] ? `${row[key]} ${value}` : value;
  };
  for (const { label, body } of parts) {
    const value = clean(body);
    // A merged entry's `**Also reported by:** … it counts toward db, runtime, bugs.` (ixray 2026-11-17/-27) names the dimensions it counts toward.
    const toward = /^also reported by$/i.test(label) && /\bcounts toward\s+([a-z-]+(?:\s*,\s*(?:and\s+)?[a-z-]+)*)/i.exec(value)?.[1];
    const dims = toward ? toward.split(/\s*,\s*(?:and\s+)?/).join("+")
      : /^dimensions$/i.test(label) ? value : !label && /^Dimensions:\s*(\S+)/.exec(value)?.[1];
    if (dims) row.dimensions = parseDims(dims) ?? row.dimensions;
    else if (/^failure scenario$/i.test(label)) put("failureScenario", value);
    else if (/^fix\b/i.test(label)) put("fix", value);
    else if (/^(verification|refutation)\b/i.test(label)) {
      const verdict = /\(([A-Z]{2,}\b[^)]*)\)/.exec(label)?.[1];
      put("verification", verdict && value && !value.startsWith(verdict) ? `${verdict} — ${value}` : value);
    } else if (!label && /^(UPHELD|REFUTED)\b/.test(value)) put("verification", value);
  }
}

/** Walks one findings section: tables, `###` headings, bullets, candidate lines, and the entry paragraphs that follow a row. */
function parseSection(section, lines, out) {
  let entry = null; // the row whose labelled paragraphs follow it
  let heading = null; // a `### file:line` / `### <n>. <title>` heading waiting for its 5-field line
  const dropHeading = () => {
    if (heading) out.unparsed.push(heading);
    heading = null;
  };
  const found = (row) => {
    out.rows.push(row);
    entry = row;
    heading = null;
  };
  const stop = (l) => !l.trim() || /^\s*\|/.test(l) || /^#{3,}\s/.test(l) || /^\s*[-*+]\s+\S/.test(l) || /^\s*```/.test(l);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      i++;
    } else if (/^\s*```/.test(line)) {
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) i++;
      i++;
    } else if (/^\s*\|/.test(line)) {
      let j = i;
      while (j < lines.length && /^\s*\|/.test(lines[j])) j++;
      dropHeading();
      entry = null;
      tableRows(section, lines.slice(i, j), out);
      i = j;
    } else if (/^#{3,}\s/.test(line)) {
      dropHeading();
      entry = null;
      const text = line.replace(/^#+\s+/, "");
      const row = isCandidateLine(text) && lineRow(section, text);
      if (row) found(row);
      else if (parseLocation(text) || /^\d+\.\s/.test(clean(text))) heading = line;
      else out.unparsed.push(line);
      i++;
    } else if (/^\s*[-*+]\s+\S/.test(line)) {
      let j = i + 1;
      while (j < lines.length && /^\s{2,}\S/.test(lines[j]) && !/^\s*[-*+]\s+\S/.test(lines[j])) j++;
      const raw = lines.slice(i, j);
      const text = raw.map((l) => l.trim()).join(" ").replace(/^[-*+]\s+/, "");
      dropHeading();
      entry = null;
      const row = (isCandidateLine(text) && lineRow(section, text)) || bulletRow(section, text);
      if (row) found(row);
      else out.unparsed.push(raw.join("\n"));
      i = j;
    } else {
      let j = i + 1;
      while (j < lines.length && !stop(lines[j])) j++;
      const para = lines.slice(i, j);
      i = j;
      if (/^\*\*\d+\.\s/.test(para[0].trim())) {
        const row = lineRow(section, para[0]);
        if (!row) {
          dropHeading();
          entry = null;
          out.unparsed.push(para.join("\n"));
          continue;
        }
        found(row);
        para.shift();
      }
      const text = [];
      for (const l of para) {
        if (!isCandidateLine(l)) {
          text.push(l.trim());
          continue;
        }
        const row = lineRow(section, l);
        if (row) {
          if (entry && text.length) applyEntryText(entry, text.splice(0).join(" "));
          found(row);
        } else {
          dropHeading();
          entry = null;
          text.length = 0;
          out.unparsed.push(l);
        }
      }
      dropHeading();
      if (entry && text.length) applyEntryText(entry, text.join(" "));
    }
  }
  dropHeading();
}

const ordered = (row) => Object.fromEntries(KEY_ORDER.filter((k) => k in row).map((k) => [k, row[k]]));

/** `parseFindings(md)`: every finding row of the six findings sections, section by section, and the candidates that fit no shape, verbatim. */
export function parseFindings(md) {
  const out = { rows: [], unparsed: [] };
  const all = sections(md);
  for (const key of FINDING_SECTIONS) if (all.has(key)) parseSection(key, all.get(key), out);
  return { rows: out.rows.map(ordered), unparsed: out.unparsed };
}

/** `parseReport(md)`: everything Task 3 needs from one report, or `{ error: 'no report card' }`. */
export function parseReport(md) {
  const card = parseCard(md);
  if (!card) return { error: "no report card" };
  return { header: parseHeader(md), card, overall: parseOverall(md), notCovered: parseNotCovered(md), ...parseFindings(md) };
}
