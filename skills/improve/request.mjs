// Parses an /improve request: `<dimension> [to <target>] [max <N>] [read <pct>]`, the options in any order.
import { BANDS, letterOf } from "../audit/grade.mjs";
import { DIMENSIONS } from "../audit/dimensions.mjs";
import { DEFAULT_READ_PCT } from "./read-share.mjs";

export const DEFAULT_TARGET = 100;
export const DEFAULT_MAX_ROUNDS = 3;
const MAX_ROUNDS_LIMIT = 5;

const USAGE = "usage: /improve <dimension> [to <letter A–E | score 1–100>] [max <1–5>] [read <1–100>]";
const TARGET_HELP = "target must be a letter A–E or a score 1–100";
const MAX_HELP = `max must be 1–${MAX_ROUNDS_LIMIT}`;
const READ_HELP = "read must be an integer from 1 to 100";

const targetOf = (token) => {
  if (token === undefined) return null;
  if (/^\d+$/.test(token)) {
    const score = Number(token);
    return score >= 1 && score <= 100 ? score : null;
  }
  const band = BANDS.find(([letter, min]) => min > 0 && letter === token.toUpperCase());
  return band ? band[1] : null;
};

const MEASURE_USAGE = "usage: /improve measure [deep] [serial] [full] [<dimension>,<dimension>…]";

/** The Measure form's words (`/audit`'s own grammar, in any order) → `{ kind: 'measure', depth, serial, full, dims }`, or `{ error }` naming the first bad token. */
function parseMeasure(words) {
  let depth = "quick";
  let serial = false;
  let full = false;
  let dims = null;
  for (const word of words) {
    if (word === "deep") depth = "deep";
    else if (word === "serial") serial = true;
    else if (word === "full") full = true;
    else if (dims === null && word !== "" && !word.startsWith("-")) {
      const names = word.split(",");
      const bad = names.find((n) => !DIMENSIONS.includes(n));
      if (bad !== undefined) return { error: `unknown dimension "${bad}" in "${word}": use ${DIMENSIONS.join(", ")}. ${MEASURE_USAGE}` };
      dims = [...new Set(names)];
    } else return { error: `unexpected "${word}". ${MEASURE_USAGE}` };
  }
  if (full && depth !== "deep") return { error: "full needs deep: only a deep audit reads the coverage ledger" };
  return { kind: "measure", depth, serial, full, dims };
}

/**
 * `/improve` tokens → `{ dimension, target: { score, grade, source, readPct }, maxRounds }`, or `{ error }` naming the allowed forms. A first token `measure` is the
 * Measure form (an audit that ends in an audits-only PR): `{ kind: 'measure', depth, serial, full, dims }`, `dims` null when none are named.
 */
export function parseRequest(tokens) {
  if (tokens?.[0] === "measure") return parseMeasure(tokens.slice(1));
  const [dimension, ...rest] = tokens ?? [];
  if (!DIMENSIONS.includes(dimension)) return { error: `dimension must be one of ${DIMENSIONS.join(", ")}. ${USAGE}` };
  let score = null;
  let maxRounds = null;
  let readPct = null;
  for (let i = 0; i < rest.length; i += 2) {
    const keyword = rest[i];
    const value = rest[i + 1];
    if (keyword === "to" && score === null) {
      score = targetOf(value);
      if (score === null) return { error: `${TARGET_HELP} (got ${value === undefined ? "nothing" : `"${value}"`}). ${USAGE}` };
    } else if (keyword === "max" && maxRounds === null) {
      const n = /^\d+$/.test(value ?? "") ? Number(value) : 0;
      if (n < 1 || n > MAX_ROUNDS_LIMIT) return { error: `${MAX_HELP} (got ${value === undefined ? "nothing" : `"${value}"`}). ${USAGE}` };
      maxRounds = n;
    } else if (keyword === "read" && readPct === null) {
      const n = /^\d+$/.test(value ?? "") ? Number(value) : 0;
      if (n < 1 || n > 100) return { error: `${READ_HELP} (got ${value === undefined ? "nothing" : `"${value}"`}). ${USAGE}` };
      readPct = n;
    } else {
      return { error: `unexpected "${keyword}". ${USAGE}` };
    }
  }
  const typed = score !== null;
  const final = typed ? score : DEFAULT_TARGET;
  return { dimension, target: { score: final, grade: letterOf(final), source: typed ? "typed" : "default", readPct: readPct ?? DEFAULT_READ_PCT }, maxRounds: maxRounds ?? DEFAULT_MAX_ROUNDS };
}
