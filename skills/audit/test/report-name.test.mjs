import assert from "node:assert/strict";
import { test } from "node:test";

import { formatReportName, parseReportName } from "../report-name.mjs";

test("parseReportName reads the canonical and legacy spellings", () => {
  assert.deepEqual(parseReportName("2026-12-01-audit.md"), { date: "2026-12-01", n: 1, spelling: "canonical", ext: "md" });
  assert.deepEqual(parseReportName("2026-12-01-audit-2.json"), { date: "2026-12-01", n: 2, spelling: "canonical", ext: "json" });
  assert.deepEqual(parseReportName("2026-12-01-3-audit.md"), { date: "2026-12-01", n: 3, spelling: "legacy", ext: "md" });
  assert.deepEqual(parseReportName("2026-12-01-10-audit.json"), { date: "2026-12-01", n: 10, spelling: "legacy", ext: "json" });
});

test("parseReportName rejects both-positions, other extensions, paths, prefixes, suffixes, bad dates and other files", () => {
  for (const name of [
    "2026-12-01-2-audit-3.md", "2026-12-01-audit.txt", "2026-12-01-audit", "audits/2026-12-01-audit.md", "x2026-12-01-audit.md",
    "2026-12-01-audit.md.bak", "2026-1-01-audit.md", "coverage.json", "",
  ]) {
    assert.equal(parseReportName(name), null, name);
  }
});

test("formatReportName writes canonical names (no suffix for n 1) and the legacy spelling on request", () => {
  assert.equal(formatReportName({ date: "2026-12-01", n: 1, ext: "md" }), "2026-12-01-audit.md");
  assert.equal(formatReportName({ date: "2026-12-01", n: 2, ext: "json" }), "2026-12-01-audit-2.json");
  assert.equal(formatReportName({ date: "2026-12-01", n: 2, ext: "md", spelling: "legacy" }), "2026-12-01-2-audit.md");
});

test("parseReportName(formatReportName(x)) gives x back, spelling filled in", () => {
  const cases = [];
  for (const ext of ["md", "json"]) {
    for (const n of [1, 2, 12]) cases.push({ date: "2026-12-01", n, ext });
    for (const n of [1, 2]) cases.push({ date: "2026-12-01", n, ext, spelling: "legacy" });
  }
  for (const x of cases) assert.deepEqual(parseReportName(formatReportName(x)), { spelling: "canonical", ...x }, JSON.stringify(x));
});
