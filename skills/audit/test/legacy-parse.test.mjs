import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCard, parseFindings, parseHeader, parseNotCovered, parseOverall, parseReport, sections } from "../legacy-parse.mjs";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture-legacy");
const fx = (name) => fs.readFileSync(path.join(DIR, name), "utf8");

// Each row: [dim, grade, C, I, M], copied from the fixture's report card.
const CARDS = {
  "bullets-heading.md": [
    ["architecture", "B", 0, 0, 1],
    ["fe-be", "A", 0, 0, 0],
    ["db", null, 0, 0, 0],
    ["tests", "F", 0, 6, 2],
    ["docs", "F", 0, 0, 14],
    ["bugs", "C", 0, 2, 0],
    ["security", "C", 0, 1, 0],
  ],
  "dot-paragraph.md": [
    ["architecture", "C", 0, 1, 2],
    ["fe-be", "C", 0, 1, 3],
    ["db", "B", 0, 0, 2],
    ["tests", "D", 0, 0, 7],
    ["docs", "D", 0, 0, 7],
    ["bugs", "C", 0, 0, 4],
    ["security", "A", 0, 0, 0],
  ],
  "bold-lines.md": [
    ["architecture", "F", 0, 3, 12],
    ["fe-be", "D", 0, 0, 8],
    ["db", "D", 0, 3, 2],
    ["runtime", "D", 0, 3, 3],
    ["tests", "F", 0, 2, 25],
    ["docs", "F", 0, 0, 22],
    ["bugs", "F", 0, 5, 18],
    ["security", "B", 0, 0, 1],
  ],
  "bullets-still-open.md": [
    ["architecture", null, 0, 0, 0],
    ["fe-be", "D", 0, 1, 7],
    ["db", null, 0, 0, 0],
    ["tests", null, 0, 0, 0],
    ["docs", null, 0, 0, 0],
    ["bugs", "C", 0, 1, 3],
    ["security", null, 0, 0, 0],
  ],
  "scoped-prior.md": [
    ["architecture", "F", 0, 1, 10],
    ["fe-be", "F", 0, 3, 5],
    ["db", null, 0, 0, 0],
    ["tests", "F", 0, 4, 8],
    ["docs", null, 0, 0, 0],
    ["bugs", "F", 0, 7, 6],
    ["security", "A", 0, 0, 0],
  ],
};

test("bullets-heading.md: quick tier, skipped db row, Overall F without bump, no prior", () => {
  const md = fx("bullets-heading.md");
  assert.equal(parseHeader(md).tier, "quick");
  assert.equal(parseHeader(md).priorLink, null);
  const db = parseCard(md).find((r) => r.dim === "db");
  assert.equal(db.grade, null);
  assert.match(db.note, /^Skipped: deps, schemaPaths/);
  assert.deepEqual(parseOverall(md), { grade: "F", bump: false });
});

test("dot-paragraph.md: census is read after the Census label only", () => {
  const md = fx("dot-paragraph.md");
  const h = parseHeader(md);
  assert.equal(h.tier, "deep");
  assert.equal(h.census.files, 1212);
  assert.equal(h.census.loc, null);
  assert.equal(h.priorLink, "2026-10-24-audit.md");
  assert.equal(parseOverall(md).bump, false);
});

test("scoped-prior.md: bold em-dash rows are skipped with zero counts", () => {
  const card = parseCard(fx("scoped-prior.md"));
  for (const dim of ["db", "docs"]) {
    const row = card.find((r) => r.dim === dim);
    assert.equal(row.grade, null);
    assert.deepEqual([row.C, row.I, row.M], [0, 0, 0]);
  }
});

for (const [name, rows] of Object.entries(CARDS)) {
  test(`card of ${name} matches the fixture`, () => {
    const got = parseCard(fx(name)).map((r) => [r.dim, r.grade, r.C, r.I, r.M]);
    assert.deepEqual(got, rows);
  });
}

test("topLanguages follow the header order", () => {
  const langs = (name) => parseHeader(fx(name)).census.topLanguages;
  assert.deepEqual(langs("bullets-heading.md"), [["ts", 23306], ["md", 22927], ["json", 10277], ["html", 7342], ["tsx", 4166]]);
  assert.deepEqual(langs("bold-lines.md"), [["ts", 50988], ["md", 17208], ["tsx", 6044], ["css", 1819], ["html", 1424]]);
  assert.deepEqual(langs("dot-paragraph.md"), [["json", 1063213], ["ts", 41507], ["md", 18972], ["tsx", 4007], ["css", 3757]]);
  assert.deepEqual(langs("bullets-still-open.md"), [["ts", 15173], ["tsx", 8535], ["md", 6120], ["css", 2883]]);
  assert.deepEqual(langs("scoped-prior.md").slice(0, 2), [["tsx", 4757], ["ts", 4313]]);
});

test("bullets-still-open.md: `·`-separated languages inside a `·`-separated header", () => {
  const h = parseHeader(fx("bullets-still-open.md"));
  assert.equal(h.tier, "deep");
  assert.equal(h.census.files, 269);
  assert.deepEqual(h.census.loc, { total: 33153, source: null, docs: null });
  assert.equal(h.priorLink, "2026-10-15-audit.md");
});

test("bold-lines.md: bare grades, census figures and prior link target", () => {
  const md = fx("bold-lines.md");
  for (const r of parseCard(md)) assert.match(r.grade, /^[A-F]$/);
  const h = parseHeader(md);
  assert.equal(h.tier, "deep");
  assert.equal(h.census.files, 385);
  assert.deepEqual(h.census.loc, { total: 80499, source: null, docs: null });
  assert.equal(h.priorLink, "2026-11-17-audit.md");
  assert.deepEqual(parseOverall(md), { grade: "F", bump: false });
});

test("scoped-prior.md: a prior link target outside the folder is kept as written", () => {
  assert.equal(parseHeader("# T\n\n**Prior report:** [x](../apps/web/audits/2026-09-03-audit.md) — scoped\n\n## Report card\n").priorLink,
    "../apps/web/audits/2026-09-03-audit.md");
  assert.equal(parseHeader("# T\n\n**Prior report:** audits/2026-09-03-audit.md\n\n## Report card\n").priorLink, "audits/2026-09-03-audit.md");
  assert.equal(parseHeader(fx("scoped-prior.md")).priorLink, null);
});

test("priorLinked tells a markdown link target from a bare path", () => {
  assert.equal(parseHeader("# T\n\n**Prior report:** [x](../pkg/audits/2026-09-03-audit.md)\n\n## Report card\n").priorLinked, true);
  assert.equal(parseHeader("# T\n\n**Prior report:** pkg/audits/2026-09-03-audit.md\n\n## Report card\n").priorLinked, false);
});

test("a language-only LOC figure is not the total", () => {
  const h = parseHeader("# T\n\nTier: quick · Census: 88 files, ts 63,165 LOC · Prior report: first audit.\n\n## Report card\n");
  assert.equal(h.census.loc, null);
  assert.equal(h.census.files, 88);
  assert.equal(h.priorLink, null);
});

test("a header without a census gives null files and no languages", () => {
  const h = parseHeader("# T\n\n- **Tier:** quick\n\n## Report card\n");
  assert.deepEqual(h.census, { files: null, loc: null, topLanguages: [] });
});

test("bump rules", () => {
  assert.equal(parseOverall("**Overall: D.** No bump applies.\n").bump, false);
  assert.equal(parseOverall("**Overall: C.** Worst grade is D, so it ends there. The overall grade is bumped one letter.\n").bump, true);
  const dated = "**Overall: D.** No bump applies. On 2026-11-27 the grade was D (tests alone at F, bumped).\n";
  assert.deepEqual(parseOverall(dated), { grade: "D", bump: false });
  assert.deepEqual(parseOverall("no overall here"), { grade: null, bump: false });
});

test("parseCard is null without a report card", () => {
  assert.equal(parseCard("# Audit\n\n## Critical findings\n\nNone.\n"), null);
});

test("parseNotCovered returns the bullets without their dash", () => {
  const got = parseNotCovered(fx("bullets-still-open.md"));
  assert.equal(got.length, 5);
  assert.equal(got[0], "Dimensions not requested this run: architecture, db, tests, docs, security — see the quick report for their grades.");
  assert.equal(parseNotCovered("# T\n\n## Critical findings\n\nNone.\n").length, 0);
  assert.equal(parseNotCovered(fx("dot-paragraph.md")).length, 3);
});

test("sections maps each heading to its body lines", () => {
  const s = sections(fx("dot-paragraph.md"));
  assert.deepEqual([...s.keys()], ["critical", "important", "minor", "still-open", "resolved", "refuted", "not-covered"]);
  assert.ok(s.get("minor").some((l) => l.startsWith("| Minor | architecture |")));
  assert.ok(!s.get("minor").some((l) => l.includes("README.md:30")));
});

test("topLanguages keeps `lang N LOC` items, which are still never the total", () => {
  const h = (census) => parseHeader(`# T\n\nTier: quick · Census: ${census} · Prior report: first audit.\n\n## Report card\n`).census;
  const a = h("88 files, ts 63,165 LOC · md 35,981");
  assert.deepEqual(a.topLanguages, [["ts", 63165], ["md", 35981]]);
  assert.equal(a.loc, null);
  const b = h("120 files, TypeScript 88,776 LOC, TSX 12,314");
  assert.deepEqual(b.topLanguages, [["TypeScript", 88776], ["TSX", 12314]]);
  assert.equal(b.loc, null);
});

test("parseNotCovered keeps bullet markup as written", () => {
  const md = "# T\n\n## Not covered\n\n- **Skipped:** the `*.tsx` files, see *notes*\n";
  assert.deepEqual(parseNotCovered(md), ["**Skipped:** the `*.tsx` files, see *notes*"]);
});

// ---- Findings (Task 2) ----

const doc = (title, body) => `# T\n\n## ${title}\n\n${body}\n`;
const one = (title, body) => {
  const { rows, unparsed } = parseFindings(doc(title, body));
  assert.deepEqual(unparsed, []);
  assert.equal(rows.length, 1);
  return rows[0];
};
const by = (rows, section) => rows.filter((r) => r.section === section);

test("bullets-heading.md: `###` 5-field headings, labelled paragraphs, 4-field bold Refuted lines", () => {
  const { rows, unparsed } = parseFindings(fx("bullets-heading.md"));
  assert.deepEqual(unparsed, []);
  const imp = by(rows, "important");
  assert.deepEqual(imp.map((r) => [r.status, r.severity, r.dimensions, r.file, r.line]), [
    ["new", "Important", ["security", "bugs"], "server/index.ts", 83],
    ["new", "Important", ["tests"], "server/api.ts", 613],
  ]);
  assert.equal(imp[0].claim,
    "serveStatic's traversal guard is a bare string prefix, so a sibling directory whose name merely starts with dist escapes confinement");
  assert.equal(imp[0].evidence, "clientDist has no trailing separator, so path.join(clientDist, '../dist-secret/x') resolves into client/dist-secret/x, "
    + "which .startsWith(clientDist) accepts");
  assert.equal(imp[0].failureScenario, "serveStatic passes raw req.url into a clean that only strips leading slashes, then path.join(clientDist, clean) "
    + "collapses the .. segments. A leftover client/dist-old would be served to any unauthenticated GET.");
  assert.equal(imp[0].verification, "UPHELD — Verified with node that the join yields the escaping path and that .startsWith returns true.");
  assert.equal(imp[1].failureScenario, "A regression in the toggle's gating or its released count would ship undetected.");
  assert.ok(!("fix" in imp[0]));
  const refuted = by(rows, "refuted");
  assert.deepEqual(refuted.map((r) => [r.status, r.severity, r.dimensions, r.file, r.line, r.range, r.evidence]), [
    ["refuted", "Important", ["architecture"], "server/api.ts", 1, [1, 1153], ""],
    ["refuted", "Important", ["tests"], "server/lib/config.ts", 137, undefined, ""],
  ]);
  assert.equal(refuted[0].claim, "God file: 1152 LOC carrying 9+ distinct responsibilities");
  assert.match(refuted[1].verification, /^REFUTED — the grep proved only that no test names toBool;/);
  assert.equal(by(rows, "minor").length, 3);
  assert.equal(rows.length, 7);
});

test("bold-lines.md: a `### file:line` heading plus its plain 5-field line is one row; escaped pipes stay in the claim", () => {
  const { rows, unparsed } = parseFindings(fx("bold-lines.md"));
  assert.deepEqual(unparsed, []);
  const imp = by(rows, "important");
  assert.deepEqual(imp.map((r) => [r.severity, r.dimensions, r.file, r.line]), [
    ["Important", ["architecture", "db", "runtime"], "apps/api/src/db/queries/shapes.ts", 139],
    ["Important", ["architecture"], "packages/core/src/recommendations.ts", 1101],
  ]);
  assert.match(imp[0].evidence, /^key = shapes\|…\|\$\{orderCol\}\|\$\{orderDir\}\|…\. aggregateShapes/);
  assert.match(imp[0].failureScenario, /^Clicking through the six sortable/);
  assert.match(imp[0].verification, /^UPHELD — the key carries orderCol/);
  const open = by(rows, "still-open");
  assert.equal(open.length, 1);
  assert.deepEqual([open[0].status, open[0].severity, open[0].dimensions, open[0].file, open[0].line, open[0].evidence],
    ["still-open", "Minor", ["architecture", "db"], "apps/api/src/db/queries/analysisCache.ts", 106, ""]);
  assert.match(open[0].claim, /such as recs\|all \(about 56 s cold\)$/);
  assert.deepEqual(by(rows, "minor").map((r) => r.severity), ["Minor", "Minor"]);
  assert.deepEqual(by(rows, "resolved").map((r) => [r.status, r.severity, r.file, r.line]),
    [["resolved", "Critical", "apps/api/src/routes/reports.ts", 79]]);
  assert.equal(rows.length, 6);
});

test("scoped-prior.md: backtick 5-field lines under `### n. title`; bold-numbered Refuted paragraphs are unparsed verbatim", () => {
  const md = fx("scoped-prior.md");
  const { rows, unparsed } = parseFindings(md);
  const imp = by(rows, "important");
  assert.deepEqual(imp.map((r) => [r.status, r.dimensions, r.file, r.line]), [
    ["new", ["architecture", "fe-be", "tests"], "apps/web/src/components/tagPalette.ts", 12],
    ["new", ["bugs"], "apps/web/src/Dashboard.tsx", 94],
  ]);
  assert.equal(imp[0].verification, "UPHELD — The two arrays are byte-identical 12-entry lists joined only by prose.");
  assert.equal(by(rows, "refuted").length, 0);
  assert.equal(unparsed.length, 2);
  for (const u of unparsed) assert.ok(md.includes(u), `verbatim: ${u}`);
  assert.match(unparsed[0], /^\*\*1\. `apps\/web\/src\/api\.ts:1` — "god file/);
  assert.match(unparsed[0], /\nREFUTED: every metric is literally true/);
  assert.equal(rows.length, 4);
});

test("dot-paragraph.md: a plain-paragraph line, italic labels, Minor / Still open / Resolved tables", () => {
  const { rows, unparsed } = parseFindings(fx("dot-paragraph.md"));
  assert.deepEqual(unparsed, []);
  const [imp] = by(rows, "important");
  assert.deepEqual([imp.severity, imp.dimensions, imp.file, imp.line],
    ["Important", ["architecture", "fe-be"], "apps/api/src/designs/designs.controller.ts", 124]);
  assert.match(imp.claim, /^The rule "a version must not appear under an in-flight edit" is enforced only in the web client\./);
  assert.equal(imp.evidence, "apps/web/src/store/session.ts:140 refuses when isBusy(state) is true; the controller has no such check.");
  assert.match(imp.failureScenario, /^the user has the app open on the phone and the desktop\. .* they pick a replacement colour there\. The recolour/);
  assert.equal(imp.verification, "UPHELD — recolour (designs.controller.ts:124-158) goes straight to saveNextVersion with no job check.");
  const minor = by(rows, "minor");
  assert.deepEqual(minor.map((r) => [r.status, r.severity, r.file, r.line]), [
    ["new", "Minor", "apps/viewer-min/server/run-notes.ts", 63],
    ["new", "Minor", "apps/web/src/lib/inventory-saver.ts", 97],
    ["new", "Minor", "apps/api/src/jobs/worker.ts", 309],
    ["new", "Minor", "PLAN.md", 379],
    ["new", "Minor", "apps/web/src/lib/manual-session.ts", 328],
  ]);
  assert.deepEqual(minor[1].dimensions, ["fe-be", "bugs"]);
  const [open] = by(rows, "still-open");
  assert.deepEqual([open.status, open.file, open.line, open.was], ["still-open", "README.md", 30, { file: "README.md", line: 25 }]);
  assert.match(open.claim, /conflicts with the CLAUDE\.md hard rule$/);
  assert.deepEqual(by(rows, "resolved").map((r) => [r.status, r.severity, r.line]),
    [["resolved", "Important", 283], ["resolved", "Important", 75], ["resolved", "Minor", 137]]);
  assert.equal(rows.length, 10);
});

test("bullets-still-open.md: Still open bullets read dimension and severity from the tail, Minor by default", () => {
  const { rows, unparsed } = parseFindings(fx("bullets-still-open.md"));
  assert.deepEqual(unparsed, []);
  const open = by(rows, "still-open");
  assert.deepEqual(open.map((r) => [r.status, r.severity, r.dimensions, r.file, r.line]), [
    ["still-open", "Minor", ["bugs"], "server/src/main.ts", 11],
    ["still-open", "Important", ["fe-be"], "server/src/poller/poller.service.ts", 182],
    ["still-open", "Minor", ["fe-be"], "client/src/api/client.ts", 26],
    ["still-open", "Minor", ["fe-be"], "client/src/screens/Settings/Settings.tsx", 58],
    ["still-open", "Minor", ["fe-be"], "client/src/screens/registryForm.ts", 6],
    ["still-open", "Minor", ["fe-be"], "server/src/widgets/widgets.controller.ts", 17],
  ]);
  assert.equal(open[0].claim, "LOOKOUT_PORT and LOOKOUT_VIEWER_PORT are read differently in three places, so an empty value puts the hub on a random port "
    + "while the tailnet serve and the Vite proxy still target 4340");
  assert.equal(open[0].evidence, "");
  const [imp] = by(rows, "important");
  assert.match(imp.failureScenario, /with a link to the first board, which may not be the board they came from\.$/);
  assert.match(imp.fix, /^navigate on success regardless of live\.current/);
  assert.deepEqual(by(rows, "minor").map((r) => [r.status, r.file]).slice(0, 2),
    [["new", "client/src/screens/AddApp/AddApp.tsx"], ["new", "server/src/prober/prober.service.ts"]]);
  assert.equal(rows.length, 12);
});

test("severity: a Minor table with no Severity column gives Minor; `Minor (unverified)` gives Minor", () => {
  assert.equal(one("Minor findings", "| Dimension | file:line | Claim |\n|---|---|---|\n| tests | a.ts:3 | c |").severity, "Minor");
  const table = "| Severity | Dimension | file:line | Claim |\n|---|---|---|---|\n";
  assert.equal(one("Important findings", `${table}| Minor (unverified) | tests | a.ts:3 | c |`).severity, "Minor");
  assert.deepEqual(parseFindings(doc("Resolved since last audit", "| Dimension | file:line | Claim |\n|---|---|---|\n| tests | a.ts:3 | c |")).unparsed,
    ["| tests | a.ts:3 | c |"]);
});

test("dimensions split on `+`", () => {
  assert.deepEqual(one("Important findings", "Important | fe-be+architecture | a.ts:1 | c | e").dimensions, ["fe-be", "architecture"]);
});

test("locations: a range keeps its start as the line; a symbol location has no line key", () => {
  const r = one("Minor findings", "Minor | bugs | server/lib/chat.ts:646-986 | c | e");
  assert.deepEqual([r.file, r.line, r.range], ["server/lib/chat.ts", 646, [646, 986]]);
  const s = one("Minor findings", "Minor | bugs | server/lib/tail.ts:readTail | c | e");
  assert.equal(s.file, "server/lib/tail.ts");
  assert.equal("line" in s, false);
  assert.equal("range" in s, false);
  assert.equal("was" in s, false);
});

test("a comma-separated location list reads as its first location", () => {
  const r = one("Refuted", "**Important | architecture | server/lib/pending.ts:251-278, server/lib/plans.ts:166-193 | Wait-store duplicated**");
  assert.deepEqual([r.file, r.line, r.range, r.status], ["server/lib/pending.ts", 251, [251, 278], "refuted"]);
  const bad = "Important | bugs | a.ts:1, not a location | c | e";
  assert.deepEqual(parseFindings(doc("Important findings", bad)).unparsed, [bad]);
});

test("a Still open bullet ending `— dims (Severity; was …)`", () => {
  const bullet = "- `server/api.ts:1279` — `serveNotifyEvent` (1320) checks the shape inline — tests (Minor; was `server/api.ts:864`)";
  const r = one("Still open from last audit", bullet);
  assert.deepEqual([r.severity, r.dimensions, r.file, r.line, r.was, r.status],
    ["Minor", ["tests"], "server/api.ts", 1279, { file: "server/api.ts", line: 864 }, "still-open"]);
  assert.equal(r.claim, "serveNotifyEvent (1320) checks the shape inline");
  const lookout = one("Still open from last audit", "- `a.ts:3` — claim (fe-be, Important); was `a.ts:1`");
  assert.deepEqual([lookout.severity, lookout.was, lookout.claim], ["Important", { file: "a.ts", line: 1 }, "claim"]);
});

test("`(was …)` in a location cell and in a Status cell", () => {
  const head = "| Severity | Dimension | file:line | Claim | Status |\n|---|---|---|---|---|\n";
  const a = one("Still open from last audit", `${head}| Minor | bugs | \`x.ts:40\` (was \`y.ts:10\`) | c | re-checked |`);
  assert.deepEqual([a.file, a.line, a.was, a.status], ["x.ts", 40, { file: "y.ts", line: 10 }, "still-open"]);
  const b = one("Still open from last audit", `${head}| Minor | docs | x.md:191 | c | re-checked (was y.md:38) |`);
  assert.deepEqual([b.file, b.line, b.was, b.status], ["x.md", 191, { file: "y.md", line: 38 }, "still-open"]);
});

test("Still open Status values map to lifecycle statuses", () => {
  const head = "| Severity | Dimension | file:line | Claim | Status |\n|---|---|---|---|---|\n";
  const st = (cell) => {
    const r = one("Still open from last audit", `${head}| Minor | bugs | a.ts:1 | c | ${cell} |`);
    return "reason" in r ? [r.status, r.reason] : [r.status];
  };
  assert.deepEqual(st("not re-checked — dimension not run"), ["carried-not-run", "dimension not run"]);
  assert.deepEqual(st("not re-checked — auditor at line cap"), ["carried-not-run", "auditor at line cap"]);
  assert.deepEqual(st("not re-checked — file unchanged"), ["carried-unchanged"]);
  assert.deepEqual(st("re-checked — merged into this run's Minor README.md:48"), ["still-open"]);
  assert.deepEqual(st("something else"), ["still-open"]);
  assert.equal(one("Minor findings", `${head}| Minor | bugs | a.ts:1 | c | not re-checked — file unchanged |`).status, "new");
});

test("entry paragraphs: several labels in one paragraph, unlabelled REFUTED, a Dimensions paragraph, a Fix label", () => {
  const line = "Important | bugs | a.ts:1 | c | e";
  const a = one("Important findings", `${line}\n\n**Failure scenario.** A **Verification note (UPHELD).** B`);
  assert.deepEqual([a.failureScenario, a.verification], ["A", "UPHELD — B"]);
  const long = one("Important findings", `${line}\n\n**Verification note (UPHELD — the skeptic reported the mechanism is worse than claimed).** B`);
  assert.equal(long.verification, "UPHELD — the skeptic reported the mechanism is worse than claimed — B");
  assert.equal(one("Refuted", `${line}\n\nREFUTED — not reachable.`).verification, "REFUTED — not reachable.");
  assert.deepEqual(one("Important findings", `${line}\n\nDimensions: bugs+tests`).dimensions, ["bugs", "tests"]);
  assert.deepEqual(one("Important findings", `${line}\n\n*Dimensions:* bugs+architecture`).dimensions, ["bugs", "architecture"]);
  const f = one("Important findings", `${line}\n\n**Failure scenario:** A. **Fix:** C **Verification:** UPHELD. D`);
  assert.deepEqual([f.failureScenario, f.fix, f.verification], ["A.", "C", "UPHELD. D"]);
  const plain = one("Important findings", line);
  assert.deepEqual([plain.failureScenario, plain.verification, "fix" in plain], ["", "", false]);
});

test("entry paragraphs: an Also reported by paragraph's `counts toward` list replaces the line's dimension (ixray 2026-11-17)", () => {
  const line = "Important | db | a.ts:1 | c | e";
  const also = (text) => one("Important findings", `${line}\n\n${text}`);
  const merged = "**Also reported by:** architecture `a.ts:1` (Important); bugs `a.ts:1` (still open from last audit). Merged as one finding; it "
    + "counts toward db, architecture, bugs.";
  assert.deepEqual(also(merged).dimensions, ["db", "architecture", "bugs"]);
  assert.equal(also(`${merged} **Fix:** C`).fix, "C");
  assert.deepEqual(also("**Also reported by:** runtime `a.ts:1` (Important). Merged as one finding; it counts toward db, runtime.").dimensions,
    ["db", "runtime"]);
  assert.deepEqual(also("**Also reported by:** runtime `a.ts:1` (Important). Merged as one finding; it counts toward db, perf.").dimensions, ["db"]);
  assert.deepEqual(also("**Also reported by:** runtime `a.ts:1` (Important).").dimensions, ["db"]);
});

test("a table body row with one cell too many, and a garbled line, land in unparsed verbatim", () => {
  const extra = "| Minor | bugs | a.ts:2 | c | extra |";
  const table = "| Severity | Dimension | file:line | Claim |\n|---|---|---|---|\n| Minor | bugs | a.ts:1 | c |\n";
  const { rows, unparsed } = parseFindings(doc("Minor findings", `${table}${extra}`));
  assert.equal(rows.length, 1);
  assert.deepEqual(unparsed, [extra]);
  const garbled = "Important | bugs | no location here | claim | ev";
  assert.deepEqual(parseFindings(doc("Important findings", garbled)), { rows: [], unparsed: [garbled] });
});

test("None., table headers, separators and prose are neither rows nor unparsed", () => {
  const body = "None.\n\nSome prose about the run.\n\n| Severity | Dimension | file:line | Claim |\n|---|---|---|---|\n";
  for (const title of ["Critical findings", "Still open from last audit", "Refuted"]) {
    assert.deepEqual(parseFindings(doc(title, body)), { rows: [], unparsed: [] });
  }
});

test("parseReport: no report card is an error; otherwise every part is returned", () => {
  assert.deepEqual(parseReport("# Audit\n\n## Critical findings\n\nNone.\n"), { error: "no report card" });
  const md = fx("bold-lines.md");
  const r = parseReport(md);
  assert.deepEqual(Object.keys(r), ["header", "card", "overall", "notCovered", "rows", "unparsed"]);
  assert.deepEqual(r.header, parseHeader(md));
  assert.deepEqual(r.card, parseCard(md));
  assert.deepEqual(r.overall, parseOverall(md));
  assert.deepEqual(r.notCovered, parseNotCovered(md));
  assert.equal(r.rows.length, 6);
});

// ---- Final-review fixes ----

test("a table block whose second line is not a separator row is unparsed line by line, not headed by its first body row", () => {
  const body = ["| Severity | Dimension | Location | Claim |", "|---|---|---|---|", "| Minor | bugs | a.ts:1 | first |", "",
    "| Minor | bugs | b.ts:2 | second |", "| Minor | bugs | c.ts:3 | third |"].join("\n");
  const { rows, unparsed } = parseFindings(doc("Minor findings", body));
  assert.deepEqual(rows.map((r) => r.file), ["a.ts"]);
  assert.deepEqual(unparsed, ["| Minor | bugs | b.ts:2 | second |", "| Minor | bugs | c.ts:3 | third |"]);
});

test("parseCard reads only the first table of the Report card section", () => {
  const md = ["# T", "", "## Report card", "", "| Dimension | Grade | C / I / M | Note |", "|---|---|---|---|", "| bugs | C | 0 / 1 / 2 | n |", "",
    "| Dimension | Last | Now | Note |", "|---|---|---|---|", "| bugs | D | C | better |", "| tests | B | B | same |", "", "## Minor findings", ""].join("\n");
  assert.deepEqual(parseCard(md).map((r) => r.dim), ["bugs"]);
});

test("a second `## ` section of the same kind appends its body instead of replacing the first", () => {
  const md = "# T\n\n## Minor findings\n\nfirst body\n\n## Minor findings (continued)\n\nsecond body\n";
  const body = sections(md).get("minor").join("\n");
  assert.match(body, /first body/);
  assert.match(body, /second body/);
});

test("the ends of a heading, a header value and a bullet's claim are trimmed of what separates them from the next part", () => {
  assert.deepEqual([...sections("##  Minor findings \t\r\nx\n").keys()], ["minor"]);
  assert.equal(parseHeader("# T\n\nTier: deep · · \nCensus: 3 files\n\n## Report card\n").tier, "deep");
  assert.deepEqual(one("Still open from last audit", "- `a.ts:3` — : claim - b —: ; (bugs, Minor)").claim, "claim - b");
});
