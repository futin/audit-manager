import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCard, parseHeader, parseNotCovered, parseOverall, sections } from "../legacy-parse.mjs";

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
