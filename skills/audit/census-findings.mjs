#!/usr/bin/env node
// Script-filed docs findings (docs-sync). With a docs-sync plan the census attaches each planned doc's sync state; every planned doc that is not
// verified-current (state `current` and no dead link) is one keyed Minor finding that no model writes, dedupes or re-words.
//
//   file   step 3, before the fan-out, when docs runs: reads <state>/census.json and <state>/scope.json, writes <state>/census-findings.json —
//          { findings: [{ key, severity, file, line, claim, evidence }], notCovered: [string] }. Its entries never reach an auditor or a skeptic.
//
// CLI: node census-findings.mjs file --state <dir>
import fs from "node:fs";
import path from "node:path";

import { isMain, parseCli } from "./cli.mjs";

const USAGE = "usage: census-findings.mjs file --state <dir>\n";
const CHANGED_SHOWN = 5;
const DEAD_SHOWN = 3;
const LAYOUT_SHOWN = 10;
const LAYOUT_BULLET = "docs layout (info, not graded): ";

const byFile = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
const sha7 = (sync) => (sync.verified ?? "").slice(0, 7);

/** One row per non-current state (spec §6.3): claim and evidence for a doc whose sync state is `state`. */
const ROWS = {
  unstamped: (s) => ["never verified against the code it describes", `docs-sync: unstamped; sources: ${s.sources.join(", ")}`],
  untracked: () => ["planned but carries no docs-sync stamp", "docs-sync: untracked"],
  "baseline-missing": (s) => [`its verified baseline ${sha7(s)} is not an ancestor of HEAD`, "docs-sync: baseline-missing"],
  "no-sources": () => ["tracked but declares no sources", "docs-sync: no-sources"],
  stale: (s) => {
    const changed = s.changed ?? [];
    const more = changed.length > CHANGED_SHOWN ? ` (+${changed.length - CHANGED_SHOWN} more)` : "";
    return [`not verified since ${sha7(s)}; its sources changed`, `docs-sync: stale; changed: ${changed.slice(0, CHANGED_SHOWN).join(", ")}${more}`];
  },
};

const deadPart = (dead) =>
  `${dead.length} dead: ${dead
    .slice(0, DEAD_SHOWN)
    .map((d) => `${d.target} (${d.reason})`)
    .join("; ")}`;

/** The keyed finding for one census docs entry, or null when the doc is verified-current. */
function findingOf(entry) {
  const { sync } = entry;
  const dead = entry.syncDeadLinks ?? [];
  if (sync.state === "current") {
    if (dead.length === 0) return null;
    return { line: dead[0].line, claim: "has dead links or anchors", evidence: `docs-sync: ${deadPart(dead)}` };
  }
  // A state this script does not know is still not verified-current: it is filed, never dropped, so a newer checker cannot raise the score.
  const [claim, evidence] = ROWS[sync.state]?.(sync) ?? [`docs-sync reports it ${sync.state}`, `docs-sync: ${sync.state}`];
  return { line: 1, claim, evidence: dead.length ? `${evidence}; ${deadPart(dead)}` : evidence };
}

/**
 * The *file* step: keyed findings and the report's *Not covered* bullets from the census's docs section. Pure.
 * @param {{ census: object, scopePath?: string }} input  `scopePath` is scope.json's: the audited directory relative to the git root, "." at the top
 * @returns {{ findings: object[], notCovered: string[] }}
 */
export function fileFindings({ census, scopePath = "." }) {
  const docs = census?.docs;
  if (!docs) return { findings: [], notCovered: [] };
  if (!docs.plan) {
    return { findings: [], notCovered: docs.planError ? [`docs-sync plan unusable — docs audited without it: ${docs.planError}`] : [] };
  }

  const findings = [];
  // The checker's lines name git-root paths; a finding's file is relative to the audited directory. A planned-untracked line for a doc that has its
  // `untracked` finding is not repeated as a bullet.
  const rootPath = (file) => (scopePath === "." ? file : `${scopePath}/${file}`);
  const repeated = [];
  for (const entry of docs.docs ?? []) {
    if (!entry.sync) continue;
    const found = findingOf(entry);
    if (!found) continue;
    findings.push({ key: `docs-sync:${entry.path}`, severity: "Minor", file: entry.path, ...found });
    if (entry.sync.state === "untracked") repeated.push(`planned-untracked: ${rootPath(entry.path)} `);
  }
  findings.sort(byFile);
  const layout = (docs.plan.violations ?? []).filter((line) => !repeated.some((head) => line.startsWith(head)));

  const notCovered = [`docs scope follows docs/.docs-sync.yml: ${docs.plan.planned} planned, ${docs.plan.outOfScope} out-of-scope entries`];
  for (const line of layout.slice(0, LAYOUT_SHOWN)) notCovered.push(`${LAYOUT_BULLET}${line}`);
  if (layout.length > LAYOUT_SHOWN) notCovered.push(`${LAYOUT_BULLET}(+${layout.length - LAYOUT_SHOWN} more)`);
  return { findings, notCovered };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" } });
  const [command, ...extra] = args?.positionals ?? [];
  const state = args?.values.state;
  if (!args || command !== "file" || extra.length > 0 || !state) {
    process.stderr.write(USAGE);
    return 2;
  }
  const census = readJson(path.join(state, "census.json"));
  const scope = readJson(path.join(state, "scope.json"));
  writeJson(path.join(state, "census-findings.json"), fileFindings({ census, scopePath: scope.scopePath ?? "." }));
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
