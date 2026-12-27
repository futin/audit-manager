// loop-errors.mjs — the /improve driver's two error classes and the small pure helpers its modules share. `Halt` ends a loop (`failed` or `stopped`);
// `Limited` is a usage-limit stop the round loop waits out. One module defines both classes, so every `instanceof` in loop.mjs, loop-steps.mjs and
// loop-round.mjs tests against the same class objects.
import { GRADED_STATUSES } from "../audit/run-schema.mjs";

/** Ends the loop: `outcome` `failed` or `stopped`, a one-line reason, and extra loop.json fields (`conflicts`). */
export class Halt extends Error {
  constructor(outcome, reason, extra = {}) {
    super(reason);
    this.outcome = outcome;
    this.extra = extra;
  }
}
export const fail = (reason, extra) => {
  throw new Halt("failed", reason, extra);
};
/** A session the account's usage limit stopped before it wrote its report: `ended` is sessionEnd's view of it. Caught by the round loop, never final. */
export class Limited extends Error {
  constructor(ended) {
    super(ended.text || ended.apiError || "usage limit reached");
    this.ended = ended;
  }
}

export const isUsageLimit = (ended) => ended?.isError === true && (ended.apiError === "usage_limit_reached" || ended.apiErrorStatus === 429);

export const lastLine = (s) => String(s ?? "").trim().split("\n").filter(Boolean).at(-1) ?? "";
export const minutes = (ms) => Math.round(ms / 60_000);
export const lines = (s) => String(s).split("\n").map((l) => l.trim()).filter(Boolean);
/** The paths a git call with `-z` printed, as they are on disk: never trimmed, a name may start or end with a space. */
export const paths = (s) => String(s).split("\0").filter(Boolean);
/** Ids of the run record's graded Critical findings of `dim`: the ones no round may fix unattended. */
export const gradedCriticals = (run, dim) =>
  (Array.isArray(run?.findings) ? run.findings : [])
    .filter((f) => f?.severity === "Critical" && GRADED_STATUSES.has(f.status) && Array.isArray(f.dimensions) && f.dimensions.includes(dim))
    .map((f) => f.id);
/** A call as it reads in a reason: `git push origin <branch>`, `gh pr create` — never `-C <dir>` or a PR body. */
export function describe(cmd, args) {
  const shown = cmd === "git" && args[0] === "-C" ? args.slice(2) : args;
  return [cmd, ...shown.slice(0, cmd === "gh" ? 2 : 3)].join(" ");
}
/** The one read path for a round's or Measure's record name: the name reconcile moved it to when it did, else the session's. */
export const recordName = (step, fallback) => step.run ?? fallback;
