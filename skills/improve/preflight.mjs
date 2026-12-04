// Refuses a loop before it spends anything (spec §4): the first unmet condition's one-line message, or null.
import path from "node:path";
import { DIMENSIONS } from "../audit/dimensions.mjs";
import { identityOf } from "../audit/identity.mjs";
import { readRegistry, registryFile } from "../audit/register.mjs";
import { repoSlug } from "./github.mjs";
import { findLoops, isRunning } from "./loop-state.mjs";
import { listRunRecords } from "./records.mjs";

/**
 * @param {{ repoDir: string, dim: string, amHome: string, runner: (cmd: string, args: string[], opts?: object) => { status: number, stdout: string, stderr: string }, kill?: Function }} o
 * @returns {string | null}
 */
export function preflight({ repoDir, dim, amHome, runner, kill }) {
  if (!DIMENSIONS.includes(dim)) return `unknown dimension "${dim}": use one of ${DIMENSIONS.join(", ")}`;
  const slug = repoSlug(runner, repoDir);
  if (!slug) return "the repo has no GitHub remote: add a github.com `origin` remote";
  if (runner("gh", ["auth", "status"], { cwd: repoDir }).status !== 0) return "gh is not authenticated: run `gh auth login`";
  let allowed = false;
  try {
    allowed = JSON.parse(runner("gh", ["api", `repos/${slug}`], { cwd: repoDir }).stdout).allow_auto_merge === true;
  } catch {
    /* unreadable answer: treated as not allowed */
  }
  if (!allowed) return `${slug} does not allow auto-merge: turn on "Allow auto-merge" in the repo's settings`;
  const repo = identityOf(repoDir);
  const live = findLoops(amHome, repo).find(({ loop }) => isRunning(loop, kill ? { kill } : undefined));
  if (live) return `a loop for this repo is already running (${live.loop.loopId}, ${live.loop.dimension}): wait for it or stop it`;
  const newest = listRunRecords(path.join(repoDir, "audits"))[0];
  if (!newest) return "no audit has run on this repo: run /audit first";
  if (newest.run?.state?.dims?.[dim]?.status === "not-applicable") {
    return `the newest run record lists ${dim} as not-applicable: there is nothing to score, so no score to raise`;
  }
  const reg = readRegistry(registryFile({ AM_HOME: amHome }));
  if ("unreadable" in reg) return `the registry is unreadable (${reg.unreadable}): fix or remove it`;
  if (!reg.registry.repos.some((e) => e.path === repo)) return `${repo} is not in the registry: run register.mjs --repo ${repo}`;
  return null;
}
