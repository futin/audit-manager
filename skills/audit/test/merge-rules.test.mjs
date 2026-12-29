import assert from "node:assert/strict";
import { test } from "node:test";

import { sameRun } from "../merge-rules.mjs";

const rec = (over) => ({ runId: "RUN-A", dimensions: ["docs"], reportPath: "audits/2026-12-09-audit.md", state: { basis: ["RUN-A"] }, ...over });

for (const [label, a, b] of [
  ["identical records", rec(), rec()],
  ["records differing only in state", rec(), rec({ state: { basis: ["RUN-Z", "RUN-A"] } })],
  ["records differing only in reportPath", rec(), rec({ reportPath: "audits/2026-12-09-audit-2.md" })],
  ["records differing in state and reportPath", rec(), rec({ state: null, reportPath: "audits/2026-12-09-audit-2.md" })],
  ["records differing only in priorReport", rec({ priorReport: "audits/2026-12-08-audit.md" }), rec({ priorReport: "audits/2026-12-08-audit-2.md" })],
]) test(`sameRun: ${label} → true`, () => assert.equal(sameRun(a, b), true));

for (const [label, a, b] of [
  ["a different runId", rec(), rec({ runId: "RUN-B" })],
  ["a different dimensions", rec(), rec({ dimensions: ["tests"] })],
  ["a different priorReport and commit", rec({ priorReport: "audits/a.md", commit: "a" }), rec({ priorReport: "audits/b.md", commit: "b" })],
  ["null with null", null, null],
  ["an array with an array", [], []],
  ["a string with a record", "RUN-A", rec()],
]) test(`sameRun: ${label} → false`, () => assert.equal(sameRun(a, b), false));
