// Parses an /improve request: `<dimension> [to <target>] [max <N>]`, the two options in either order.
import { BANDS, letterOf } from "../audit/grade.mjs";
import { DIMENSIONS } from "../audit/dimensions.mjs";

export const DEFAULT_TARGET = 100;
export const DEFAULT_MAX_ROUNDS = 3;
const MAX_ROUNDS_LIMIT = 5;

const USAGE = "usage: /improve <dimension> [to <letter A–E | score 1–100>] [max <1–5>]";
const TARGET_HELP = "target must be a letter A–E or a score 1–100";
const MAX_HELP = `max must be 1–${MAX_ROUNDS_LIMIT}`;

const targetOf = (token) => {
  if (token === undefined) return null;
  if (/^\d+$/.test(token)) {
    const score = Number(token);
    return score >= 1 && score <= 100 ? score : null;
  }
  const band = BANDS.find(([letter, min]) => min > 0 && letter === token.toUpperCase());
  return band ? band[1] : null;
};

/** `/improve` tokens → `{ dimension, target: { score, grade, source }, maxRounds }`, or `{ error }` naming the allowed forms. */
export function parseRequest(tokens) {
  const [dimension, ...rest] = tokens ?? [];
  if (!DIMENSIONS.includes(dimension)) return { error: `dimension must be one of ${DIMENSIONS.join(", ")}. ${USAGE}` };
  let score = null;
  let maxRounds = null;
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
    } else {
      return { error: `unexpected "${keyword}". ${USAGE}` };
    }
  }
  const typed = score !== null;
  const final = typed ? score : DEFAULT_TARGET;
  return { dimension, target: { score: final, grade: letterOf(final), source: typed ? "typed" : "default" }, maxRounds: maxRounds ?? DEFAULT_MAX_ROUNDS };
}
