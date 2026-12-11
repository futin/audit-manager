# Docs earn their place — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/docs-sync`, the `/audit` docs dimension and `/improve docs` judge docs by "earns its place" (contract / decision / ops fact) and a per-kind
line budget, and stop pushing docs to grow.

**Architecture:** The docs-sync checker (`provenance.mjs`) counts prose lines, applies per-kind caps and plan exemptions, and reports over-budget docs.
The census carries those fields, `census-findings.mjs` files a keyed `docs-budget:` Minor, the docs grade divides by `loc.source`. Prompt contracts
(`dimensions.md`, docs-sync references, improve specialist) carry the judgment half.

**Tech Stack:** zero-dependency Node ESM (built-ins only), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-11-docs-earn-their-place-design.md`

**This plan specifies behaviour and exact test cases, not literal code** (user's standing rule, overriding the writing-plans template): write the
bodies yourself from the signatures, values and tests below; disagree with the plan when the code shows it is wrong, and say so in the task report.

## Global Constraints

- Nothing under `skills/` imports an app dependency; built-ins only (`CLAUDE.md`).
- Authored prose wraps at 160 columns; commit bodies at 72.
- `skills/audit/references/dimensions.md` changes only as the spec §3 says.
- Caps (prose lines): `overview` 150, `workflow` 200, `subsystem` 300, `readme` 300; `index` and kindless: no cap. Over-budget means `lines > max`.
- Prose lines = physical lines before the line opening the closing stamp (`<!-- docs-sync:`); legacy frontmatter-stamped doc: lines after the
  frontmatter's closing `---`; unstamped: all lines. A trailing newline does not add a line (`"a\nb\n"` is 2 lines).
- Over-budget never changes the checker's exit code.
- Finding key `docs-budget:<doc path>`; severity `Minor`; settle texts start with `docs-sync`.
- Exemptions are never written by an unattended path.
- `git add <paths>` by name, never `-A`.

## Review Focus

1. A doc with exactly `max` prose lines is **not** over budget (off-by-one at the cap) — pinned in Task 1 and Task 3.
2. A stamp quoted inside a doc's body (not the closing block) must not end the prose count early — Task 1 (`findStamp` is tail-anchored; reuse it).
3. A plan `budget:` on a kindless doc under `as-is` sets a cap where there was none — Task 1.
4. A doc both stale and over budget yields two findings with different keys, and settling one never settles the other — Task 3.
5. A census made before this change (no `lines`/`overBudget` on entries) files no budget finding and does not throw — Task 3.

---

### Task 1: Prose lines, caps and plan exemptions in the checker

**Files:**
- Modify: `skills/docs-sync/tools/provenance.mjs` (near `KINDS` line 26; `parsePlan` lines 247-337)
- Test: `skills/docs-sync/tools/provenance.test.mjs`

**Interfaces:**
- Produces: `export const BUDGETS` — frozen `{ overview: 150, workflow: 200, subsystem: 300, readme: 300 }`;
  `export function proseLines(text: string): number`;
  `export function budgetOf(planEntry: {kind?, budget?, budgetReason?} | undefined, stampKind?: string, layout?: string): { max: number, kind?: string, reason?: string } | null` — `kind` is the kind in force (plan's, else the stamp's under `as-is`), absent when there is none;
  `parsePlan` docs items gain `budget: number` and `budgetReason: string`.

- [ ] **Step 1: Write the failing tests** in `provenance.test.mjs`:
  - `proseLines`: closing stamp opening on line 425 of a 434-line doc → `424`; unstamped `"a\nb\n"` → `2`; legacy frontmatter (`---\ndocs-sync:\n  sources:\n    - x\n---\n# T\nbody\n`) → `2`; a doc whose body quotes `<!-- docs-sync:` mid-text and has no closing stamp → all lines counted.
  - `budgetOf`: `{kind:'subsystem'}` → `{max:300, kind:'subsystem'}`; `{kind:'index'}` → `null`; `undefined` entry with stamp kind `workflow` under `as-is` → `{max:200, kind:'workflow'}`; `{kind:'workflow'}` with stamp kind `subsystem` under `standard-1` → `{max:200, kind:'workflow'}` (plan wins); `{kind:'subsystem', budget:600, budgetReason:'r'}` → `{max:600, kind:'subsystem', reason:'r'}`; kindless `{budget:90, budgetReason:'r'}` under `as-is` → `{max:90, reason:'r'}` (no `kind`); planned kindless `{}` with stamp kind `workflow` under `as-is` → `{max:200, kind:'workflow'}`; the same under `standard-1` → `null`; `{kind:'index', budget:500, budgetReason:'r'}` → `{max:500, kind:'index', reason:'r'}`.
  - `parsePlan`: `budget: 600` + `budget-reason: long contract` on a docs item → `budget === 600`, `budgetReason === 'long contract'`; `budget` without `budget-reason` throws `/budget-reason/`; `budget-reason` without `budget` throws `/budget/`; `budget: 0`, `budget: -3`, `budget: 1.5`, `budget: abc` each throw; `budget:` on an out-of-scope item throws `/belongs to docs items/`; `reason:` on a docs item still throws as today.
- [ ] **Step 2: Run** `node --test skills/docs-sync/tools/provenance.test.mjs` — new tests FAIL (not exported / unrecognized line).
- [ ] **Step 3: Implement** `BUDGETS`, `proseLines` (reuse `findStamp`'s `open` index; legacy shape via the `FENCE` regex), `budgetOf`, and the parser fields (extend the field regex with `budget|budget-reason`; validate pairing and positive integer after the loop, as `reason` is validated for out-of-scope).
- [ ] **Step 4: Run** the same command — PASS; then `node --test 'skills/docs-sync/tools/*.test.mjs'` — all PASS.
- [ ] **Step 5: Commit** `feat(docs-sync): prose-line budgets per doc kind with plan exemptions`.

### Task 2: Budget in the snapshot and the CLI report

**Files:**
- Modify: `skills/docs-sync/tools/provenance.mjs` (`snapshot` lines 550-587, `main` report lines ~688-741)
- Test: `skills/docs-sync/tools/provenance.test.mjs`

**Interfaces:**
- Consumes: `proseLines`, `budgetOf` (Task 1).
- Produces: each planned snapshot `docs[]` entry (stamped or `untracked`) gains `lines: number`, and when `budgetOf` is non-null `budget: {max, kind?, reason?}` (`budgetOf`'s result; `kind` extends spec §1's `{max, reason?}` so the census claim can name the kind) and `overBudget: true` only when `lines > max`; `snapshot().plan.docs[]` items carry `budget`/`budgetReason` when set. Unplanned tracked docs get none of these fields.

- [ ] **Step 1: Failing tests** (fixture git repo as the existing snapshot tests build one):
  - planned `subsystem` doc with 301 prose lines → `lines: 301, budget: {max:300, kind:'subsystem'}, overBudget: true`; with 300 → `overBudget` absent.
  - planned `index` doc → `lines` present, no `budget`, no `overBudget`.
  - planned doc with plan `budget: 400` and reason, 350 lines → `budget: {max:400, kind, reason}`, not over.
  - planned doc not stamped (`untracked`) with 160 lines, kind `overview` → `lines: 160, overBudget: true`.
  - planned doc missing on disk → no entry (unchanged behaviour).
  - CLI: a repo with one over-budget doc prints a section headed `budget: 1 over` with the line `  <path> 301/300 prose lines` (exemption reason appended as ` — exempt: <reason>` when one raised the cap), and exits `0` when nothing else fails.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**: compute from each doc's text (read the file for `untracked` entries); in `main`, print the section after `overlap:` and before `links:`; exit code logic untouched.
- [ ] **Step 4: Run** `node --test 'skills/docs-sync/tools/*.test.mjs'` — PASS.
- [ ] **Step 5: Commit** `feat(docs-sync): report over-budget docs in snapshot and CLI`.

### Task 3: Census carries the budget; keyed `docs-budget:` finding; incremental scope

**Files:**
- Modify: `skills/audit/census.mjs` (`buildDocs` lines 912-928), `skills/audit/census-findings.mjs` (`docsFile` 73-99, `docsSettle` 199-209, `dimOfKey` 102 unchanged), `skills/audit/scope.mjs:297-300`
- Test: `skills/audit/test/census-findings.test.mjs`, `skills/audit/test/scope.test.mjs`, `skills/audit/test/census.test.mjs`

**Interfaces:**
- Consumes: snapshot fields from Task 2.
- Produces: census `docs.docs[]` entries carry `lines`, `budget`, `overBudget` at the entry's top level (lifted out of `sync`, like `deadLinks` is today); `docsFile` emits budget entries; `docsSettle` settles both prefixes.

- [ ] **Step 1: Failing tests:**
  - census: a planned over-budget doc's census entry has top-level `lines`, `budget`, `overBudget: true` and none of them under `sync`.
  - census-findings `fileFindings`: entry `{path:'docs/subsystems/a.md', sync:{state:'current'}, lines:301, budget:{max:300, kind:'subsystem'}, overBudget:true}` → exactly one finding `{key:'docs-budget:docs/subsystems/a.md', severity:'Minor', file:'docs/subsystems/a.md', line:1, claim:'over its subsystem budget: 301/300 prose lines', evidence:'docs-sync: over-budget; keep contracts, decisions and ops facts'}`; `budget:{max:400, kind:'subsystem', reason:'long schema'}` with 401 lines → claim `over its subsystem budget: 401/400 prose lines`, evidence ending `; exempt: long schema`; a kindless exempt doc (`budget:{max:90, reason:'r'}`, 91 lines) → claim `over its budget: 91/90 prose lines`, evidence ending `; exempt: r`; 300 lines / no `overBudget` → none; a `stale` and over-budget entry → two findings, keys `docs-sync:…` and `docs-budget:…`; an entry with no `lines`/`overBudget` (old census) → no budget finding, no throw.
  - `docsSettle` for a `docs-budget:` prior: doc planned and not over → `docs-sync: within budget`; doc missing (`planned-missing:` violation) → `docs-sync: doc missing`; not planned → `docs-sync: no longer planned`; a `docs-budget:` prior whose doc is still over budget is a re-filed key (`still-open`), not settled.
  - `mergeFindings`, two docs `a.md` and `b.md`, priors `docs-sync:a.md` and `docs-budget:a.md` and `docs-budget:b.md`: census has `a.md` current and still over budget, `b.md` within budget → `docs-sync:a.md` resolved, `docs-budget:a.md` `still-open`, `docs-budget:b.md` resolved (`docs-sync: within budget`); mirror: `a.md` stale and within budget → `docs-sync:a.md` `still-open`, `docs-budget:a.md` resolved.
  - scope, incremental run (not quick, not full; `scope.mjs:282-285` returns before buckets on quick), docs, two docs both `sync.state: 'current'` with unchanged ledger entries: the over-budget one is in the docs `changed` bucket, the within-budget one is not.
- [ ] **Step 2: Run** `node --test skills/audit/test/census-findings.test.mjs skills/audit/test/scope.test.mjs skills/audit/test/census.test.mjs` — FAIL.
- [ ] **Step 3: Implement**: the claim's kind is `budget.kind` (Task 2); settle derives the doc path by stripping whichever prefix the key has; scope adds `overBudget` entries to the `unsynced` set.
- [ ] **Step 4: Run** the three files, then `pnpm test:skill` — PASS.
- [ ] **Step 5: Commit** `feat(audit): file a docs-budget finding for over-budget planned docs`.

### Task 4: Docs grade over `loc.source`

**Files:**
- Modify: `skills/audit/grade.mjs:68`, `skills/audit/state.mjs:23-31`
- Test: `skills/audit/test/grade.test.mjs`, `skills/audit/test/state.test.mjs`

**Interfaces:** `gradeRun` and `denominator(run, dim)` signatures unchanged.

- [ ] **Step 1: Failing tests:**
  - `gradeRun({findings: [one Minor docs], dims:['docs'], loc:{source:20000, docs:2000}})` → docs score `95` (penalty 0.5, `round(1000/10.5)`); today it is `scoreOf(5)` = `67`.
  - `gradeRun` docs with `loc:{docs:2000}` and no `source` → `note: 'severity only: no denominator'`.
  - `regradeRun` on a never-scored record with `census.loc {source:20000, docs:2000}` and one docs Minor → docs score `95`; an imported record with `loc {total:50000, docs:2000}` and one docs Minor → docs score `98` (`round(1000/10.2)`; today `67` over `loc.docs`).
- [ ] **Step 2: Run** `node --test skills/audit/test/grade.test.mjs skills/audit/test/state.test.mjs` — FAIL. Existing tests that pin the old `loc.docs` behaviour fail too: update their expected values to the `loc.source` result and name each in the task report.
- [ ] **Step 3: Implement**: both sites use `loc.source` for every dimension; keep the imported-record `loc.total` fallback; update the `state.mjs:23` comment.
- [ ] **Step 4: Run** `pnpm test:skill` — PASS.
- [ ] **Step 5: Commit** `feat(audit): grade docs Minors over source lines`.

### Task 5: Auditor contract and audit SKILL.md prose

**Files:**
- Modify: `skills/audit/references/dimensions.md` §docs (lines 499-598), `skills/audit/SKILL.md` (lines ~165, 304, 512, 689, 734)
- Test: `skills/audit/test/contract-docs.test.mjs` (existing; must stay green), `skills/audit/test/skill-doc.test.mjs:73-76` (pins `dimensions.md`'s SHA-256 — update the hash after Step 1; keep the `:143-148` never-report-sync-state bullet, starting `- With a docs-sync plan`, intact)

- [ ] **Step 1:** Edit §docs exactly as spec §3 says: Role sentence with the three-part rule in full; remove "Missing coverage for a major subsystem"; add *Restates code* (Minor, cite the section's first line) and *Undocumented contract* (Important only when a reader would break the format, else Minor); *Census fields* names `lines`, `budget`, `overBudget`; *Sampling* docs-sync quick tier adds "or that are `overBudget`"; *Known findings* drops a carried coverage finding unless it meets the Undocumented-contract test; the auditor never re-reports the budget.
- [ ] **Step 2:** `SKILL.md`: `:304` census-findings output also files `docs-budget:<doc path>`; `:512` and `:689` list three key prefixes (`docs-sync:`, `docs-budget:`, `tests-sync:`); `:734` "over the census `loc.source`" for every dimension; the §1 census table's docs entry names the new fields; the docs-budget settle texts sit beside the docs-sync ones (near `:709`).
- [ ] **Step 3: Run** `pnpm test:skill` — PASS; `grep -n 'loc.docs' skills/audit/SKILL.md` shows only the `:165-166` lines about what `loc.docs` counts.
- [ ] **Step 4: Commit** `docs(audit): docs dimension judges earn-its-place and reads over-budget docs`.

### Task 6: docs-sync skill — trim procedure, guardrails, authoring, bootstrap

**Files:**
- Create: `skills/docs-sync/references/trim.md`
- Modify: `skills/docs-sync/SKILL.md` (guardrails 53-99, procedure 100-216), `skills/docs-sync/references/authoring.md:44-45, 65-66`, `skills/docs-sync/references/bootstrap.md:19, ~126`

- [ ] **Step 1:** `trim.md` per spec §4: the three-part rule; classify sections; delete restated content, keep earning content (tighten only); **edits only the doc, never a source file**; no split/merge/move/rename; Attended (cut list, user's yes, offer exemption through bootstrap with the user's reason) vs Unattended = no person answers (`/improve`, autopilot, headless): apply cuts, never write an exemption, autopilot parks the needed exemption; restamp per existing stamp rules.
- [ ] **Step 2:** `SKILL.md`: step 2 reads the `budget:` section; new step after step 4 runs `references/trim.md` for over-budget docs; *Hard guardrails* gains "never delete a decision or invariant" and "an exemption is the user's, never written unattended"; the *Do not restructure* bullet names trim as its one in-doc exception; `:164` ("A `current` doc is done. Do not open it.") gains the exception: unless the `budget:` section lists it.
- [ ] **Step 3:** `authoring.md` `:44-45` and the shape table `:65-66`, and `bootstrap.md:19` and `:126`, with the exact new text from spec §4; authoring states the caps and the rule.
- [ ] **Step 4:** `grep -n 'one per stable seam\|## Mechanism' skills/docs-sync/references/*.md` → no hits. `pnpm test:skill` — PASS.
- [ ] **Step 5: Commit** `docs(docs-sync): trim procedure and earn-its-place authoring rules`.

### Task 7: /improve docs specialist

**Files:**
- Modify: `skills/improve/references/specialists.md` §docs (lines 10-45)

- [ ] **Step 1:** Fix step handles `docs-budget:` and restates-code findings with `../docs-sync/references/trim.md`, unattended rules. Outcomes exactly per spec §5: budget `addressed` under cap, else `skipped` with `needs an exemption: <what keeps it over>`; restates-code `addressed` when cut, `disputed` with `earns its place: <contract|decision|ops fact>` and the section's line otherwise. Order: sync pass → trims → stamp step.
- [ ] **Step 2:** `pnpm test:skill` — PASS (improve tests read this file? if a test pins its text, update it and say so).
- [ ] **Step 3: Commit** `docs(improve): docs specialist trims over-budget and restating docs`.

### Task 8: Reference docs and whole-suite check

**Files:**
- Modify: `docs/subsystems/audit-skill.md`, `docs/subsystems/improve-skill.md`, `docs/subsystems/run-json.md:159`

- [ ] **Step 1:** Run `/docs-sync` on the branch (feature-branch scoping per its *Running inside a feature branch*): skip the trim step on this branch — `board.md` stays over budget and untouched (spec non-goal: no trimming in this branch); the three docs named here are the whole pass; update the three docs for the docs dimension, the keyed `docs-budget:` finding, the grade denominator and the specialist; `run-json.md:159` names `docs-budget:<doc path>` beside `docs-sync:`. `audit-skill.md` has 291/300 prose lines: replace text rather than add, net growth ≤ 9 lines. Commit prose only; do **not** stamp on this branch (the squash merge would leave the stamps `baseline-missing`, `skills/docs-sync/SKILL.md:253-267`) — the re-stamp from `main` after merge goes to the held list.
- [ ] **Step 2:** `pnpm test` — all PASS.
- [ ] **Step 3:** `node skills/docs-sync/tools/provenance.mjs --repo .` — exit 0; its `budget:` section lists `docs/subsystems/board.md` (about 424/300) and nothing else.
- [ ] **Step 4: Commit** any doc fixes: `docs: describe doc budgets and the earn-its-place rule`.
