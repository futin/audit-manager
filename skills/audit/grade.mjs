#!/usr/bin/env node
// Health score (spec 2026-11-30): per dimension penalty = 10·C + 3·I + Minor weight per 10 KLOC, score = round(1000 / (10 + penalty)) on 0–100, lettered
// A 90 · B 75 · C 60 · D 45 · E 30 · F 0. Overall = min(round(mean of the scores that ran), lowest + 15); heldBy names the lowest dimension when the
// cap strictly decided it (tie: first in DIMENSIONS order). A Minor weighs one, or `standsFor` files when it is one finding about many.
//
// CLI: node grade.mjs --state <dir>   reads <dir>/findings.json, <dir>/census.json (loc) and <dir>/scope.json (the dimensions that ran),
//                                     writes <dir>/grades.json = { [dim]: { score, grade, note? }, overall, overallScore, heldBy? }.
//                                     Without findings.json it writes nothing and exits 1.
import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { GRADED_STATUSES } from "./run-schema.mjs";

export const WEIGHT_CRITICAL = 10;
export const WEIGHT_IMPORTANT = 3;
export const SCORE_DIVISOR = 10;
export const CAP_ABOVE_WEAKEST = 15;
/** Letter bands, best first: [letter, lowest score in the band]. */
export const BANDS = Object.freeze([["A", 90], ["B", 75], ["C", 60], ["D", 45], ["E", 30], ["F", 0]].map((b) => Object.freeze(b)));

/** 10·C + 3·I + Minors per 10 KLOC, `M` being their weight (`minorsWeighed`); the Minor term is 0 when loc is not a finite number above 0. */
export function dimensionPenalty({ C, I, M, loc }) {
  const minors = Number.isFinite(loc) && loc > 0 ? (M * 10000) / loc : 0;
  return WEIGHT_CRITICAL * C + WEIGHT_IMPORTANT * I + minors;
}

/** round(1000 / (10 + penalty)), half rounds up. */
export const scoreOf = (penalty) => Math.round((SCORE_DIVISOR * 100) / (SCORE_DIVISOR + penalty));

export function letterOf(score) {
  return BANDS.find(([, min]) => score >= min)[0];
}

export function gradeDimension({ C, I, M, loc }) {
  const score = scoreOf(dimensionPenalty({ C, I, M, loc }));
  const out = { score, grade: letterOf(score) };
  if (!Number.isFinite(loc) || loc <= 0) out.note = "severity only: no denominator";
  return out;
}

/** min(round(mean), lowest + 15) over [dim, score] entries in DIMENSIONS order; heldBy names the lowest dim only when the cap strictly decided it. */
export function overallOf(entries) {
  if (entries.length === 0) return { overallScore: null, overall: null };
  const scores = entries.map(([, s]) => s);
  const mean = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
  const lowest = Math.min(...scores);
  const cap = lowest + CAP_ABOVE_WEAKEST;
  const overallScore = Math.min(mean, cap);
  const out = { overallScore, overall: letterOf(overallScore) };
  if (cap < mean) out.heldBy = entries.find(([, s]) => s === lowest)[0];
  return out;
}

/** Graded C / I / M counts of one dimension; a finding with several dimensions counts in each. */
export function countSeverities(findings, dim) {
  const counts = { C: 0, I: 0, M: 0 };
  const key = { Critical: "C", Important: "I", Minor: "M" };
  for (const f of findings) if (GRADED_STATUSES.has(f.status) && f.dimensions.includes(dim) && key[f.severity]) counts[key[f.severity]]++;
  return counts;
}

/** The Minor weight one dimension is scored with: each graded Minor counts the files it stands for, one without `standsFor`. */
export function minorsWeighed(findings, dim) {
  let weight = 0;
  for (const f of findings) if (GRADED_STATUSES.has(f.status) && f.dimensions.includes(dim) && f.severity === "Minor") weight += f.standsFor ?? 1;
  return weight;
}

/** grades.json for `dims` from the merged findings. */
export function gradeRun({ findings, dims, loc }) {
  const out = {};
  for (const dim of dims) {
    const { C, I } = countSeverities(findings, dim);
    out[dim] = gradeDimension({ C, I, M: minorsWeighed(findings, dim), loc: loc?.source });
  }
  const rank = (d) => (DIMENSIONS.includes(d) ? DIMENSIONS.indexOf(d) : DIMENSIONS.length);
  const ordered = [...dims].sort((a, b) => rank(a) - rank(b));
  return { ...out, ...overallOf(ordered.map((d) => [d, out[d].score])) };
}

const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);

export const findingsPath = (state) => path.join(state, "findings.json");

/** The findings step 4 settled, or undefined when the file is absent. Step 4 writes it even when empty, so absent means it did not finish, never "none". */
export const readFindings = (state) => readJson(findingsPath(state));

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" } });
  const state = args?.values.state;
  if (!state) {
    process.stderr.write("usage: grade.mjs --state <dir>\n");
    return 2;
  }
  const findings = readFindings(state);
  if (findings === undefined) {
    process.stderr.write(`grade: ${findingsPath(state)} is missing\n`);
    return 1;
  }
  const loc = readJson(path.join(state, "census.json"))?.loc;
  const scope = readJson(path.join(state, "scope.json"));
  const dims = scope ? Object.keys(scope.dims) : [...new Set(findings.flatMap((f) => f.dimensions))];
  writeAtomic(path.join(state, "grades.json"), `${JSON.stringify(gradeRun({ findings, dims, loc }), null, 2)}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
