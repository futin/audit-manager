// The two sync plans a repo sets up once. Without one, `/improve` on that dimension fixes audit findings only (`skills/improve/references/specialists.md`), so
// the board says it is missing. The server looks for the files, the client draws the names and commands: both read this table.

export type PlanDim = 'tests' | 'docs';

/** `file` is relative to the git root; `command` is what a person types once in the repo to set the plan up. */
export const PLANS: Readonly<Record<PlanDim, { file: string; name: string; command: string }>> = {
  tests: { file: '.tests-sync/plan.json', name: 'tests-sync', command: '/tests-sync' },
  docs: { file: 'docs/.docs-sync.yml', name: 'docs-sync', command: '/docs-sync' }
};

/** Whether each plan is there; null when it could not be told, which is never drawn as missing. */
export type PlansView = Record<PlanDim, boolean | null>;

/** `dim` when it is a dimension with a plan and that plan is missing, else null. */
export const missingPlan = (plans: PlansView, dim: string | null): PlanDim | null =>
  (dim === 'tests' || dim === 'docs') && plans[dim] === false ? dim : null;
