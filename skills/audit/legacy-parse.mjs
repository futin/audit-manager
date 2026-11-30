// Pure parser for legacy markdown audit reports (no I/O). Everything but findings: header, report card, overall, census, Not covered, section split.
// Header values and card cells are read after stripping emphasis and code markup (`**`, `*`, backticks).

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
const num = (s) => Number(s.replace(/,/g, ""));

/** `sections(md)`: section key → body lines, for each `## ` section whose title names a known section. Fenced code is not scanned for headings. */
export function sections(md) {
  const out = new Map();
  let current = null;
  let fenced = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const h = !fenced && /^##\s+(.*?)\s*$/.exec(line);
    if (h) {
      const hit = SECTION_KEYS.find(([, re]) => re.test(strip(h[1])));
      current = hit ? hit[0] : null;
      if (current) out.set(current, []);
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
    if (!(h.label in fields)) fields[h.label] = raw.replace(/[\s·]+$/, "").trim();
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
  const link = /\]\(([^)\s]+)\)/.exec(prior) ?? /^(\S+\.md)\b/.exec(prior);
  return { tier: tier ? tier[1].toLowerCase() : null, census: parseCensus(f["Census topline"] ?? f.Census), priorLink: link ? link[1] : null };
}

/** `parseCard(md)`: one row per report-card table row; `null` when there is no `## Report card` table. */
export function parseCard(md) {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => /^##\s+Report card\b/i.test(l));
  if (at < 0) return null;
  const rows = [];
  for (const line of lines.slice(at + 1)) {
    if (/^##\s/.test(line)) break;
    if (!/^\s*\|/.test(line)) continue;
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
