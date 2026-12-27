// Refuses a loop before it spends anything (spec §4): `{ refusal }` is the first unmet condition's one-line message or null, and `allowAutoMerge` is the
// repo setting as read (absent when the preflight refused before it could read it; spec §7.5).
// A repo that plainly runs no CI is refused too: the loop merges only on green checks, so its PRs could never land (bug #118).
import path from "node:path";
import { DIMENSIONS } from "../audit/dimensions.mjs";
import { identityOf } from "../audit/identity.mjs";
import { isRepoBusy, oneRunPerDimension } from "../audit/launch-record.mjs";
import { readRegistry, registryFile } from "../audit/register.mjs";
import { shellWord } from "../audit/shell-quote.mjs";
import { repoHasChecks, repoSlug } from "./github.mjs";
import { lastLine } from "./loop-errors.mjs";
import { listRunRecords } from "./records.mjs";

/** The repo's `allow_auto_merge` and `default_branch` from one `gh api repos/<slug>` read; `{ error }`, the refusal, when the call fails or is not JSON. */
function readRepo(runner, repoDir, slug) {
  const r = runner("gh", ["api", `repos/${slug}`], { cwd: repoDir });
  const unreadable = (why) => ({ error: `cannot read ${slug} from GitHub (gh api repos/${slug}): ${why}` });
  if (r.status !== 0) return unreadable(lastLine(r.stderr) || `exit ${r.status}`);
  try {
    const j = JSON.parse(r.stdout);
    return { allowed: j?.allow_auto_merge === true, defaultBranch: typeof j?.default_branch === "string" && j.default_branch ? j.default_branch : null };
  } catch {
    return unreadable("the answer is not JSON");
  }
}

/** The no-CI refusal, or null: only a definite "no checks" refuses; an unknown answer or a missing default branch is left to the loop's runtime guard. */
function noChecksRefusal(runner, repoDir, slug, defaultBranch) {
  if (!defaultBranch || repoHasChecks(runner, repoDir, slug, defaultBranch) !== false) return null;
  const why = `no Actions workflows, nothing reported on ${defaultBranch}`;
  return `${slug} has no CI checks (${why}): the loop merges only on green checks, so add a CI workflow first`;
}

/**
 * Refuses, in order: an unknown dimension, no GitHub remote, gh not authenticated, the repo unreadable on GitHub, auto-merge off, no CI checks on the repo, a
 * live run, no run record, a not-applicable dimension, the registry unreadable or missing the repo.
 * @param {{ repoDir: string, dim: string, amHome: string, runner: (cmd: string, args: string[], opts?: object) => { status: number, stdout: string, stderr: string },
 *   launchId?: string, now?: Date }} o `launchId` is the caller's own launch record, which does not count as a live run.
 * @returns {{ refusal: string | null, allowAutoMerge?: boolean }}
 */
export function preflight({ repoDir, dim, amHome, runner, launchId, now = new Date() }) {
  if (!DIMENSIONS.includes(dim)) return { refusal: `unknown dimension "${dim}": use one of ${DIMENSIONS.join(", ")}` };
  const slug = repoSlug(runner, repoDir);
  if (!slug) return { refusal: "the repo has no GitHub remote: add a github.com `origin` remote" };
  if (runner("gh", ["auth", "status"], { cwd: repoDir }).status !== 0) return { refusal: "gh is not authenticated: run `gh auth login`" };
  const { error, allowed, defaultBranch } = readRepo(runner, repoDir, slug);
  if (error) return { refusal: error };
  // allow_auto_merge is only the repo's statement that unattended merges are fine: the driver never calls `gh pr merge --auto`
  // (`land` in loop-steps.mjs, the merge step).
  if (!allowed) return { refusal: `${slug} does not allow auto-merge: turn on "Allow auto-merge" in the repo's settings`, allowAutoMerge: false };
  const noChecks = noChecksRefusal(runner, repoDir, slug, defaultBranch);
  if (noChecks) return { refusal: noChecks, allowAutoMerge: true };
  const repo = identityOf(repoDir);
  const busy = isRepoBusy(amHome, repo, now, { exceptLaunchId: launchId, dims: [dim] });
  if (busy.busy) return { refusal: oneRunPerDimension(busy, [dim]), allowAutoMerge: true };
  const newest = listRunRecords(path.join(repoDir, "audits"))[0];
  if (!newest) return { refusal: "no audit has run on this repo: run /audit first", allowAutoMerge: true };
  if (newest.run?.state?.dims?.[dim]?.status === "not-applicable") {
    return { refusal: `the newest run record lists ${dim} as not-applicable: there is nothing to score, so no score to raise`, allowAutoMerge: true };
  }
  const reg = readRegistry(registryFile({ AM_HOME: amHome }));
  if ("unreadable" in reg) return { refusal: `the registry is unreadable (${reg.unreadable}): fix or remove it`, allowAutoMerge: true };
  if (!reg.registry.repos.some((e) => e.path === repo)) return { refusal: `${repo} is not in the registry: run register.mjs --repo ${shellWord(repo)}`, allowAutoMerge: true };
  return { refusal: null, allowAutoMerge: true };
}

/**
 * The Measure form's preflight (spec board-run §7.1): `/improve`'s minus what only matters to a fix loop. Auto-merge is read, not required: off is a `false`,
 * never a refusal; a repo GitHub would not answer for is refused, since off and unknown are not the same. A repo with no CI checks is refused, as in
 * `preflight`: the audits PR could never go green. `allowAutoMerge` is null until it was read. Each listed dimension must be known and not `not-applicable` in
 * the newest run record (a repo with no record yet is fine: a Measure is how the first record gets made).
 * @param {{ repoDir: string, dims: string[] | null, amHome: string, runner: Function, launchId?: string, now?: Date }} o
 * @returns {{ refusal: string | null, allowAutoMerge: boolean | null }}
 */
export function preflightMeasure({ repoDir, dims, amHome, runner, launchId, now = new Date() }) {
  const unknown = (dims ?? []).find((d) => !DIMENSIONS.includes(d));
  if (unknown !== undefined) return { refusal: `unknown dimension "${unknown}": use one of ${DIMENSIONS.join(", ")}`, allowAutoMerge: null };
  const slug = repoSlug(runner, repoDir);
  if (!slug) return { refusal: "the repo has no GitHub remote: add a github.com `origin` remote", allowAutoMerge: null };
  if (runner("gh", ["auth", "status"], { cwd: repoDir }).status !== 0) return { refusal: "gh is not authenticated: run `gh auth login`", allowAutoMerge: null };
  const { error, allowed, defaultBranch } = readRepo(runner, repoDir, slug);
  if (error) return { refusal: error, allowAutoMerge: null };
  const noChecks = noChecksRefusal(runner, repoDir, slug, defaultBranch);
  if (noChecks) return { refusal: noChecks, allowAutoMerge: allowed };
  const repo = identityOf(repoDir);
  const want = dims ?? DIMENSIONS;
  const busy = isRepoBusy(amHome, repo, now, { exceptLaunchId: launchId, dims: want });
  if (busy.busy) return { refusal: oneRunPerDimension(busy, want), allowAutoMerge: allowed };
  const reg = readRegistry(registryFile({ AM_HOME: amHome }));
  if ("unreadable" in reg) return { refusal: `the registry is unreadable (${reg.unreadable}): fix or remove it`, allowAutoMerge: allowed };
  if (!reg.registry.repos.some((e) => e.path === repo)) return { refusal: `${repo} is not in the registry: run register.mjs --repo ${shellWord(repo)}`, allowAutoMerge: allowed };
  const newest = listRunRecords(path.join(repoDir, "audits"))[0];
  for (const d of dims ?? []) {
    if (newest?.run?.state?.dims?.[d]?.status === "not-applicable") {
      return { refusal: `the newest run record lists ${d} as not-applicable: there is nothing to measure`, allowAutoMerge: allowed };
    }
  }
  return { refusal: null, allowAutoMerge: allowed };
}
