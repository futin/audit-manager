// Reads /audit run records (`audits/<date>-audit[-n].json`) and compares two of them for one dimension.
import fs from "node:fs";
import path from "node:path";
import { parseReportName } from "../audit/report-name.mjs";
import { GRADED_STATUSES, PRIOR_OPEN_STATUSES } from "../audit/run-schema.mjs";
import { compareRunAge } from "../audit/state.mjs";

/**
 * Every parseable run record in `auditsDir`, duplicates included, newest first by run id (`compareRunAge`, the rule the board and the state code use), never
 * by the number in the file name; unreadable or misnamed files are skipped.
 */
export function listRunRecords(auditsDir) {
  let names;
  try {
    names = fs.readdirSync(auditsDir);
  } catch {
    return [];
  }
  const out = [];
  for (const file of names) {
    const parsed = parseReportName(file);
    if (!parsed || parsed.ext !== "json") continue;
    try {
      out.push({ file, run: JSON.parse(fs.readFileSync(path.join(auditsDir, file), "utf8")) });
    } catch {
      /* unreadable or not JSON: skipped */
    }
  }
  return out.sort((a, b) => compareRunAge(b, a));
}

const inDim = (run, dim) => (Array.isArray(run?.findings) ? run.findings : []).filter((f) => Array.isArray(f.dimensions) && f.dimensions.includes(dim));

/**
 * Finding ids of `dim` matched across two records. Resolved: graded in prev and absent or `resolved` in next. Still open: graded in prev and still
 * open in next (a `carried-not-run` one included: it is not resolved). New: graded in next only. `refuted` counts nowhere.
 */
export function compareRecords(prev, next, dim) {
  const before = new Set(inDim(prev, dim).filter((f) => GRADED_STATUSES.has(f.status)).map((f) => f.id));
  const after = new Map(inDim(next, dim).map((f) => [f.id, f.status]));
  const resolved = [];
  const stillOpen = [];
  for (const id of before) {
    const status = after.get(id);
    if (status === undefined || status === "resolved") resolved.push(id);
    else if (PRIOR_OPEN_STATUSES.has(status)) stillOpen.push(id);
  }
  const added = [...after].filter(([id, status]) => !before.has(id) && GRADED_STATUSES.has(status)).map(([id]) => id);
  return { resolved, stillOpen, new: added };
}

/** `run.dimensions[dim].score` when it is a finite number, else null. */
export function dimScore(run, dim) {
  const score = run?.dimensions?.[dim]?.score;
  return typeof score === "number" && Number.isFinite(score) ? score : null;
}
