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
 * Where a PR stands, from `gh pr view --json state,mergeStateStatus,statusCheckRollup`. Precedence: merged/closed > conflicted > behind > `UNKNOWN`
 * (GitHub still computing: pending) > red > pending > none > green. `none` is an empty or missing rollup: no check registered on the PR, which is normal
 * for the first seconds after a push and permanent on a repo that runs no CI — the caller tells the two apart by how long it lasts. Never green.
 * Other merge states (BLOCKED, CLEAN, UNSTABLE, HAS_HOOKS) are decided by the checks alone.
 * @returns {"merged"|"closed"|"conflicted"|"behind"|"pending"|"none"|"green"|"red"}
 */
export function classifyPr(view) {
  if (view?.state === "MERGED") return "merged";
  if (view?.state === "CLOSED") return "closed";
  if (view?.mergeStateStatus === "DIRTY") return "conflicted";
  if (view?.mergeStateStatus === "BEHIND") return "behind";
  if (view?.mergeStateStatus === "UNKNOWN") return "pending";
  const states = checksOf(view).map(checkState);
  if (states.includes("red")) return "red";
  if (states.includes("pending")) return "pending";
  if (states.length === 0) return "none";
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

/**
 * Whether the repo runs any CI: `true` at the first positive of its Actions workflows, then the check runs, then the commit statuses on
 * `defaultBranch`'s head (so a repo on external CI counts); `false` when all three were read and are zero; `null` (unknown) when any call exits
 * non-zero or prints unparseable JSON. Same runner signature as `repoSlug`.
 * @returns {boolean | null}
 */
export function repoHasChecks(runner, dir, slug, defaultBranch) {
  const reads = [`repos/${slug}/actions/workflows`, `repos/${slug}/commits/${defaultBranch}/check-runs`, `repos/${slug}/commits/${defaultBranch}/status`];
  for (const p of reads) {
    const r = runner("gh", ["api", p], { cwd: dir });
    if (r.status !== 0) return null;
    let total;
    try {
      total = JSON.parse(r.stdout).total_count;
    } catch {
      return null;
    }
    if (typeof total !== "number") return null;
    if (total > 0) return true;
  }
  return false;
}
