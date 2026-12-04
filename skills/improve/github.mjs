// GitHub-side helpers for the loop driver: PR-state classification and the repo's slug. Pure over `gh` JSON; every external call goes through a runner.

const PENDING_STATES = new Set(["PENDING", "EXPECTED", "WAITING", "REQUESTED"]);
const GREEN = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/** One check (a check run or a status context) as "pending" | "green" | "red". */
function checkState(c) {
  if (c.__typename === "StatusContext" || (c.context !== undefined && c.status === undefined)) {
    if (PENDING_STATES.has(c.state)) return "pending";
    return GREEN.has(c.state) ? "green" : "red";
  }
  if (c.status !== "COMPLETED" || !c.conclusion) return "pending";
  return GREEN.has(c.conclusion) ? "green" : "red";
}

const checksOf = (view) => (Array.isArray(view?.statusCheckRollup) ? view.statusCheckRollup : []);

/**
 * Where a PR stands, from `gh pr view --json state,mergeStateStatus,statusCheckRollup`. Precedence: merged/closed > conflicted > behind > red >
 * pending > green. `UNKNOWN` (GitHub still computing) and an empty rollup (checks not registered yet) are pending, never conflicted or green.
 * Other merge states (BLOCKED, CLEAN, UNSTABLE, HAS_HOOKS) are decided by the checks alone.
 * @returns {"merged"|"closed"|"conflicted"|"behind"|"pending"|"green"|"red"}
 */
export function classifyPr(view) {
  if (view?.state === "MERGED") return "merged";
  if (view?.state === "CLOSED") return "closed";
  if (view?.mergeStateStatus === "DIRTY") return "conflicted";
  if (view?.mergeStateStatus === "BEHIND") return "behind";
  if (view?.mergeStateStatus === "UNKNOWN") return "pending";
  const states = checksOf(view).map(checkState);
  if (states.includes("red")) return "red";
  if (states.length === 0 || states.includes("pending")) return "pending";
  return "green";
}

/** The red checks as `{ name, link }`. */
export function failingChecks(view) {
  return checksOf(view)
    .filter((c) => checkState(c) === "red")
    .map((c) => (c.context !== undefined && c.name === undefined ? { name: c.context, link: c.targetUrl } : { name: c.name, link: c.detailsUrl }));
}

/** "owner/name" from `origin`'s github.com URL (https or ssh), or null when there is none. */
export function repoSlug(runner, dir) {
  const r = runner("git", ["-C", dir, "remote", "get-url", "origin"], {});
  if (r.status !== 0) return null;
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?\s*$/.exec(String(r.stdout).trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
