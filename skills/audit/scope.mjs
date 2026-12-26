#!/usr/bin/env node
// The command line of the scope planner (scope-plan.mjs): plans a run once and records the plan.
// CLI: node scope.mjs <repo> --state <dir> --tier <quick|deep> --dims <a,b> [--full]  →  writes <dir>/scope.json once per run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS, isScriptDim } from "./dimensions.mjs";
import { readLedger } from "./ledger.mjs";
import { capturePlan, evidenceIdOf, writePlan } from "./plan-facts.mjs";
import { readInventory, readTestsOverride, scopePathOf, unmeasured } from "./scope-plan.mjs";

async function main(argv) {
  const parsed = parseCli(argv, { state: { type: "string" }, tier: { type: "string" }, dims: { type: "string" }, full: { type: "boolean" } });
  const args = parsed && { positional: parsed.positionals, flags: parsed.values };
  const usage = "usage: scope.mjs <repo> --state <dir> --tier <quick|deep> --dims <a,b> [--full]";
  if (!args || args.positional.length !== 1 || !args.flags.state || !["quick", "deep"].includes(args.flags.tier)) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const repoRoot = path.resolve(args.positional[0]);
  const outFile = path.join(args.flags.state, "scope.json");
  if (fs.existsSync(outFile)) {
    // Captured once per run (Review Focus 5): a rerun mid-run must not see a ledger or tree that changed since.
    process.stdout.write(`${outFile}\n`);
    return 0;
  }
  const dims = args.flags.dims ? args.flags.dims.split(",").map((d) => d.trim()).filter(Boolean) : DIMENSIONS;
  const bad = dims.filter((d) => !DIMENSIONS.includes(d));
  if (bad.length > 0) {
    process.stderr.write(`unknown dimension(s): ${bad.join(", ")}\n${usage}\n`);
    return 2;
  }
  // No auditor reads for these, so one that was never measured would go on to be graded from zero findings: a perfect score for a check that did not run.
  for (const dim of dims.filter(isScriptDim)) {
    const cause = unmeasured(args.flags.state, dim);
    if (cause === null) continue;
    process.stderr.write(`${dim} was not measured (${cause}): run its check first, or leave it out of --dims and name the dimensions that remain\n`);
    return 2;
  }
  const censusFile = path.join(args.flags.state, "census.json");
  let census;
  try {
    census = JSON.parse(fs.readFileSync(censusFile, "utf8"));
  } catch {
    // Loaded only here: a run that has its census.json plans with a census.mjs that fails to load.
    const { runCensus } = await import("./census.mjs");
    census = runCensus(repoRoot);
  }
  const scopePath = scopePathOf(repoRoot);
  const ledgerResult = readLedger(path.join(repoRoot, "audits", "coverage.json"), { scope: scopePath });
  const dimensionsMd = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "references", "dimensions.md"), "utf8");
  const { scope, facts } = capturePlan({
    repoRoot, census, ledgerResult, tier: args.flags.tier, dims, full: Boolean(args.flags.full), dimensionsMd, now: new Date(),
    inventory: readInventory(args.flags.state), testsOverride: readTestsOverride(args.flags.state),
  });
  evidenceIdOf(args.flags.state);
  // The plan lands first and scope.json, the marker that this run is planned, last and whole: an interrupted run re-plans, a finished one never does.
  writePlan(args.flags.state, { scopePath, facts });
  writeAtomic(outFile, `${JSON.stringify({ ...scope, scopePath }, null, 2)}\n`);
  process.stdout.write(`${outFile}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
