#!/usr/bin/env node
// Picks the report path of /audit step 6: prints the absolute `<repo>/audits/<date>-audit[-N].md`, the first number none of whose report files (md or
// json, either spelling) exists — by lstat, so a committed symlink, dangling or not, is never chosen as a path to write through (backlog #120).
// CLI: node report-path.mjs <repo> [--date YYYY-MM-DD]   (date defaults to today's local date; exit 1 when <repo>/audits is a symlink)
import path from "node:path";

import { assertWritable, nextReportName } from "./audits-write.mjs";
import { isMain, parseCli } from "./cli.mjs";

const USAGE = "usage: report-path.mjs <repo> [--date YYYY-MM-DD]\n";

/** Today's local date as YYYY-MM-DD. */
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function main(argv) {
  const args = parseCli(argv, { date: { type: "string" } });
  const date = args?.values.date ?? today();
  if (!args || args.positionals.length !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    process.stderr.write(USAGE);
    return 2;
  }
  const audits = path.resolve(args.positionals[0], "audits");
  const name = nextReportName(audits, date);
  try {
    assertWritable(path.join(audits, name));
  } catch (err) {
    process.stderr.write(`report-path: ${err.message}\n`);
    return 1;
  }
  process.stdout.write(`${path.join(audits, name)}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
