// sweep.mjs — removes what crashed and finished audits leave under AM_HOME and nothing else would: preview snapshots past their retention, staging
// directories whose stager died, old recovery journals that cannot be applied to their checkout as it stands, claim files whose run is gone, and the run
// state of an audit whose checkout is gone. Built-ins only.
//
// Each rule lives with the module that owns the files (sweepStaging in evidence-package.mjs, sweepRecovery in evidence-journal.mjs, sweepClaims and
// sweepStates in state-owner.mjs); previews have no other owner.
// Three callers run it on their way, through trySweep, so its failure never becomes theirs: `state-owner.mjs cleanup` (every finished audit), the /improve
// driver when a loop starts, and `evidence.mjs status`.
//
// CLI:  node sweep.mjs [--dry-run]    one `remove <path>` line per item removed (with --dry-run: that would be), one `kept <path>: <reason>` per item left
// Exit 0 done, 1 refused (a linked coverage/ or pending/), 2 usage.
//
// Library: import { RETENTION_DAYS, sweepHome, trySweep } from "./sweep.mjs"
import fs from "node:fs";
import path from "node:path";

import { amHome } from "./am-home.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { sweepRecovery } from "./evidence-journal.mjs";
import { coverageDir, sweepStaging } from "./evidence-package.mjs";
import { UUID } from "./evidence-schema.mjs";
import { readProcess } from "./process-identity.mjs";
import { RETENTION_DAYS, sweepClaims, sweepStates } from "./state-owner.mjs";

export { RETENTION_DAYS };

const DAY = 24 * 60 * 60_000;

/** @typedef {{ removed: string[], kept: { path: string, reason: string }[] }} Swept absolute paths; `kept` holds only items the sweep is responsible for */

/** Snapshots `coverage/previews/<evidenceId>.json` past the retention. verify-preview.mjs reads a missing one as "unavailable". */
function sweepPreviews(home, { now, dryRun }) {
  const dir = path.join(coverageDir(home), "previews");
  const out = { removed: [], kept: [] };
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return out;
  if (!st.isDirectory()) return { removed: [], kept: [{ path: dir, reason: "not a real directory" }] };
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json") || !UUID.test(name.slice(0, -".json".length))) continue;
    const file = path.join(dir, name);
    try {
      const fst = fs.lstatSync(file);
      if (!fst.isFile()) continue;
      if (now.getTime() - fst.mtimeMs <= RETENTION_DAYS * DAY) {
        out.kept.push({ path: file, reason: `written within ${RETENTION_DAYS} days` });
        continue;
      }
      if (!dryRun) fs.rmSync(file, { force: true });
      out.removed.push(file);
    } catch (e) {
      if (e.code !== "ENOENT") out.kept.push({ path: file, reason: `remove failed: ${e.message}` }); // ENOENT: another sweep took it first
    }
  }
  return out;
}

/**
 * Sweeps one AM_HOME. The staging directories go first: they are where a linked `coverage/` or `pending/` is refused (it throws EVIDENCE_PATH), before
 * anything was removed. The claims go before the run states: a state removed here takes its own claims and reservations with it, unlisted, so the other order
 * would remove claim files a dry run lists. An item that cannot be removed is kept with the reason `remove failed: …`; the others still go.
 * @param {{ home?: string, now?: Date, readProc?: import("./state-owner.mjs").ReadProc, dryRun?: boolean }} [o]
 * @returns {Swept}
 */
export function sweepHome({ home = amHome(), now = new Date(), readProc = readProcess, dryRun = false } = {}) {
  const parts = [
    sweepStaging(home, { now, dryRun }), sweepPreviews(home, { now, dryRun }), sweepRecovery(home, { now, days: RETENTION_DAYS, dryRun }),
    sweepClaims({ home, readProc, dryRun }), sweepStates({ home, readProc, now, dryRun }),
  ];
  return { removed: parts.flatMap((p) => p.removed), kept: parts.flatMap((p) => p.kept) };
}

/**
 * sweepHome for a caller with other work to finish: never throws. A sweep that throws, or an item that could not be removed, is one line through `report`.
 * @param {Parameters<typeof sweepHome>[0]} o
 * @param {(line: string) => void} report
 * @returns {Swept | null} null when the sweep threw
 */
export function trySweep(o, report) {
  try {
    const swept = sweepHome(o);
    const failed = swept.kept.find((k) => k.reason.startsWith("remove failed: "));
    if (failed) report(`sweep: ${failed.path}: ${failed.reason}`);
    return swept;
  } catch (e) {
    report(`sweep: ${e?.message ?? e}`);
    return null;
  }
}

/** The CLI body; returns the exit code. */
function main(argv) {
  const parsed = parseCli(argv, { "dry-run": { type: "boolean" } });
  if (!parsed || parsed.positionals.length) {
    process.stderr.write("usage: sweep.mjs [--dry-run]\n");
    return 2;
  }
  try {
    const { removed, kept } = sweepHome({ dryRun: parsed.values["dry-run"] === true });
    process.stdout.write([...removed.map((p) => `remove ${p}\n`), ...kept.map((k) => `kept ${k.path}: ${k.reason}\n`)].join(""));
    return 0;
  } catch (e) {
    process.stderr.write(`sweep.mjs: ${e.message}\n`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
