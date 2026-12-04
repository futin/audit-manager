// Refuses a loop before it spends anything (spec §4): `{ refusal }` is the first unmet condition's one-line message or null, and `allowAutoMerge` is the
// repo setting as read (absent when the preflight refused before it could read it; spec §7.5).
import path from "node:path";
import { DIMENSIONS } from "../audit/dimensions.mjs";
import { identityOf } from "../audit/identity.mjs";
import { isRepoBusy } from "../audit/launch-record.mjs";
import { readRegistry, registryFile } from "../audit/register.mjs";
import { repoSlug } from "./github.mjs";
import { listRunRecords } from "./records.mjs";

/**
 * @param {{ repoDir: string, dim: string, amHome: string, runner: (cmd: string, args: string[], opts?: object) => { status: number, stdout: string, stderr: string },
 *   launchId?: string, now?: Date }} o `launchId` is the caller's own launch record, which does not count as a live run.
 * @returns {{ refusal: string | null, allowAutoMerge?: boolean }}
 */
export function preflight({ repoDir, dim, amHome, runner, launchId, now = new Date() }) {
  if (!DIMENSIONS.includes(dim)) return { refusal: `unknown dimension "${dim}": use one of ${DIMENSIONS.join(", ")}` };
  const slug = repoSlug(runner, repoDir);
  if (!slug) return { refusal: "the repo has no GitHub remote: add a github.com `origin` remote" };
  if (runner("gh", ["auth", "status"], { cwd: repoDir }).status !== 0) return { refusal: "gh is not authenticated: run `gh auth login`" };
  let allowed = false;
  try {
    allowed = JSON.parse(runner("gh", ["api", `repos/${slug}`], { cwd: repoDir }).stdout).allow_auto_merge === true;
  } catch {
    /* unreadable answer: treated as not allowed */
  }
  if (!allowed) return { refusal: `${slug} does not allow auto-merge: turn on "Allow auto-merge" in the repo's settings`, allowAutoMerge: false };
  const repo = identityOf(repoDir);
  const busy = isRepoBusy(amHome, repo, now, { exceptLaunchId: launchId });
  if (busy.busy) return { refusal: `${busy.what} is running on this repo: one run at a time`, allowAutoMerge: true };
  const newest = listRunRecords(path.join(repoDir, "audits"))[0];
  if (!newest) return { refusal: "no audit has run on this repo: run /audit first", allowAutoMerge: true };
  if (newest.run?.state?.dims?.[dim]?.status === "not-applicable") {
    return { refusal: `the newest run record lists ${dim} as not-applicable: there is nothing to score, so no score to raise`, allowAutoMerge: true };
  }
  const reg = readRegistry(registryFile({ AM_HOME: amHome }));
  if ("unreadable" in reg) return { refusal: `the registry is unreadable (${reg.unreadable}): fix or remove it`, allowAutoMerge: true };
  if (!reg.registry.repos.some((e) => e.path === repo)) return { refusal: `${repo} is not in the registry: run register.mjs --repo ${repo}`, allowAutoMerge: true };
  return { refusal: null, allowAutoMerge: true };
}

/**
 * The Measure form's preflight (spec board-run §7.1): `/improve`'s minus what only matters to a fix loop. Auto-merge is read, not required: off is a
 * `false`, never a refusal. `allowAutoMerge` is null until it was read. Each listed dimension must be known and not `not-applicable` in the newest run
 * record (a repo with no record yet is fine: a Measure is how the first record gets made).
 * @param {{ repoDir: string, dims: string[] | null, amHome: string, runner: Function, launchId?: string, now?: Date }} o
 * @returns {{ refusal: string | null, allowAutoMerge: boolean | null }}
 */
export function preflightMeasure({ repoDir, dims, amHome, runner, launchId, now = new Date() }) {
  const unknown = (dims ?? []).find((d) => !DIMENSIONS.includes(d));
  if (unknown !== undefined) return { refusal: `unknown dimension "${unknown}": use one of ${DIMENSIONS.join(", ")}`, allowAutoMerge: null };
  const slug = repoSlug(runner, repoDir);
  if (!slug) return { refusal: "the repo has no GitHub remote: add a github.com `origin` remote", allowAutoMerge: null };
  if (runner("gh", ["auth", "status"], { cwd: repoDir }).status !== 0) return { refusal: "gh is not authenticated: run `gh auth login`", allowAutoMerge: null };
  let allowed = false;
  try {
    allowed = JSON.parse(runner("gh", ["api", `repos/${slug}`], { cwd: repoDir }).stdout).allow_auto_merge === true;
  } catch {
    /* unreadable answer: treated as not allowed */
  }
  const repo = identityOf(repoDir);
  const busy = isRepoBusy(amHome, repo, now, { exceptLaunchId: launchId });
  if (busy.busy) return { refusal: `${busy.what} is running on this repo: one run at a time`, allowAutoMerge: allowed };
  const reg = readRegistry(registryFile({ AM_HOME: amHome }));
  if ("unreadable" in reg) return { refusal: `the registry is unreadable (${reg.unreadable}): fix or remove it`, allowAutoMerge: allowed };
  if (!reg.registry.repos.some((e) => e.path === repo)) return { refusal: `${repo} is not in the registry: run register.mjs --repo ${repo}`, allowAutoMerge: allowed };
  const newest = listRunRecords(path.join(repoDir, "audits"))[0];
  for (const d of dims ?? []) {
    if (newest?.run?.state?.dims?.[d]?.status === "not-applicable") {
      return { refusal: `the newest run record lists ${d} as not-applicable: there is nothing to measure`, allowAutoMerge: allowed };
    }
  }
  return { refusal: null, allowAutoMerge: allowed };
}
