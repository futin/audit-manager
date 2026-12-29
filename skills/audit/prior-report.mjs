#!/usr/bin/env node
// Picks the prior report of /audit step 3b among the candidates the session collected: the newest run record, by run id (`compareRunAge`, the rule every
// other reader uses), never by the number in the file name, which a merge of two machines' audits can give to an older run. A report with a record beats
// every markdown-only one, since those were written before run.json existed; among markdown-only ones the higher date, then the higher number.
// CLI: node prior-report.mjs --repo <dir> [<candidate .md> …]   (a candidate is relative to --repo, or absolute)
// Prints one JSON line, `{ report, record }`: the .md path as given and the .json beside it, each null when there is none. A candidate whose name is no
// report name, or that is not there, is skipped. A record that cannot be read exits 1 naming it: an older prior is never picked in its place unsaid.
import fs from "node:fs";
import path from "node:path";

import { isMain, parseCli } from "./cli.mjs";
import { parseReportName } from "./report-name.mjs";
import { compareRunAge } from "./state.mjs";

const USAGE = "usage: prior-report.mjs --repo <dir> [<candidate .md> …]\n";

/** The run record at `abs`, or null when nothing is there; throws, naming it as `rel`, on anything that is no readable record. */
function readRecord(abs, rel) {
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`${rel} is not a regular file`);
  let run;
  try {
    run = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch {
    throw new Error(`${rel} is unreadable or not valid JSON`);
  }
  if (run === null || typeof run !== "object" || Array.isArray(run)) throw new Error(`${rel} is not a JSON object`);
  if (typeof run.runId !== "string" || run.runId === "") throw new Error(`${rel} has no runId`);
  return run;
}

function main(argv) {
  const args = parseCli(argv, { repo: { type: "string" } });
  if (!args?.values.repo) {
    process.stderr.write(USAGE);
    return 2;
  }
  const candidates = [];
  try {
    for (const report of args.positionals) {
      if (parseReportName(path.basename(report))?.ext !== "md" || !fs.existsSync(path.resolve(args.values.repo, report))) continue;
      const record = report.replace(/\.md$/, ".json");
      candidates.push({ file: report, record, run: readRecord(path.resolve(args.values.repo, record), record) });
    }
  } catch (err) {
    process.stderr.write(`prior-report: ${err.message}\n`);
    return 1;
  }
  // A markdown-only report has no run id, so compareRunAge puts it before every record.
  const newest = candidates.sort(compareRunAge).at(-1);
  process.stdout.write(`${JSON.stringify({ report: newest?.file ?? null, record: newest?.run ? newest.record : null })}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
