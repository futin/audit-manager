# docs-sync `as-is` layout (PR 2 of 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A repo with its own docs structure can put its docs under a docs-sync plan without moving a file: `layout: as-is` lists the docs where they
already are.

**Architecture:** `provenance.mjs` learns a second layout id. The plan parser lets a doc go kindless under it, and the two layout judges
(`kindViolations`, `planDrift`) consult the plan's layout: placement, kind and the `unaccounted` sweep go quiet, plan ↔ tree membership stays loud.
Stamps, staleness, links and overlap warnings are untouched code. The skill's prose offers the layout at bootstrap sign-off.

**Tech Stack:** Node ESM, built-ins only; `node --test`; markdown.

**Spec:** `docs/superpowers/specs/2026-12-01-docs-one-truth-design.md` — this plan implements §5 and the *`as-is`* line of §9. §10 call 8 is the reading of
"layout checks off" this plan builds.

**This plan gives behaviour and exact test cases, never literal code.** Where it names a string, the string is exact; everything else is yours to write,
and you may contest a case by saying why. Sizes are soft: do not compress a rule away to keep a step short.

## Global Constraints

- **Prerequisite: PR 1 is merged** (`skills/docs-sync/` exists on the base). If it is not, stop and say so — do not build on the user-level copy.
- Branch `feat/docs-sync-as-is-layout` in its own worktree, cut from `origin/main` once PR 1 is in. Never commit on `main`.
- **Every existing test in `skills/docs-sync/tools/provenance.test.mjs` passes unedited.** New tests are appended in a new section at the end of the file,
  reusing its helpers (`repoFixture`, `docWith`, `kindDoc`, `planOf`, `run`, `PLAN_PATH`); none is changed.
- `provenance.mjs` keeps its own style (single quotes, no semicolons, its hand-rolled `main`); zero dependencies.
- `standard-1` behaviour does not change in any case: same violations, same lines, same exit codes. A repo with no plan file (legacy mode) likewise.
- The violation line texts that exist today are not reworded, with one stated exception (`layout-drift`, Task 1).
- Authored prose wraps at 160 columns in new text; the skill's existing prose is wrapped narrower — match the paragraph you edit, never reflow one you
  do not. Commit bodies at 72.
- PR title `feat(docs-sync): as-is layout`; body from `.github/pull_request_template.md` with `## What's new` and `## Verification`. Push and PR only
  when the user asks.

## Review Focus

1. **A kindless doc slipping in under `standard-1`.** The relaxation must be keyed to the exact id `as-is`: a kindless plan doc under `standard-1`, or
   under an unknown id such as `foo`, still throws. Task 1 cases 2 and 4.
2. **A typo in the layout id.** `layout: as_is` must not silently behave like either layout: it parses only if every doc has a kind, and then reports
   `layout-drift` and exits 1. Task 1 cases 12 and 13.
3. **Removing the stamp to hide a doc.** Under `as-is` a planned doc with no stamp block must still be reported (`planned-untracked`), and a stamped doc
   outside the plan too (`tracked-not-in-plan`). Task 1 case 8.
4. **A bogus kind riding in on "kinds are optional".** A given kind must be a real one, in the plan (throws) and in a stamp (`unknown-kind`). Task 1
   cases 3 and 11.
5. **The per-doc verdicts drifting between layouts.** The same docs must read the same states and dead links whichever layout the plan declares — PR 3
   grades on them. Task 1 case 9.

---

### Task 1: The checker knows `as-is`

**Files:**
- Modify: `skills/docs-sync/tools/provenance.mjs` — the layout constants (`:17-24`), `parsePlan`'s kind check (the `for (const d of plan.docs)` loop near
  the end of the function, `:295-298`), `kindViolations` (`:378-407`), `planDrift` (`:413-452`)
- Test: `skills/docs-sync/tools/provenance.test.mjs` (append)

**Interfaces:**
- Consumes: the file's existing exports.
- Produces:
  - `export const LAYOUTS` — `['standard-1', 'as-is']`, the layout ids this tool implements. `LAYOUT` stays what it is: the definition of `standard-1`.
  - `parsePlan(text)` — same return shape; under `layout: as-is` a `docs` entry may have no `kind` key at all.
  - `kindViolations(docs, plan)`, `planDrift(repo, plan, docs)` — same signatures, same return type (array of lines).

**Behaviour:**

- **Parser.** A plan doc with no `kind` is accepted only when the plan's layout is exactly `as-is`; under any other id it throws
  `plan: <path> has no kind` as today. A `kind` that is given must be one of `KINDS` under every layout (`plan: <path> has unknown kind <kind>`, as
  today). A kindless entry is returned without a `kind` key (not `kind: undefined`, not `null`).
- **`kindViolations` under `as-is`** (`plan?.layout === 'as-is'`): reports only `unknown-kind`. No `kindless`, no `kind-mismatch`, no `duplicate-*`.
  Under every other layout, and with no plan, exactly as today.
- **`planDrift` under `as-is`:** reports `out-of-scope-tracked`, `tracked-not-in-plan`, `planned-missing`, `planned-untracked` exactly as today; never
  `kind-disagree`, never `unaccounted`.
- **`layout-drift`** is reported when the plan's layout is not in `LAYOUTS` — so not for `as-is`. Its line becomes
  `layout-drift: plan declares layout <id>, this tool implements standard-1, as-is — run migration or update the skill` (the list is `LAYOUTS` joined
  by `, `). A plan with an unknown id is otherwise judged by `standard-1`'s rules, as today.
- The two comments this makes untrue are updated with the code: the one above `kindViolations` ("`plan` only gates the kindless complaint") and the
  one above `planDrift` ("every git-tracked markdown file must be planned or explicitly out-of-scope") — both hold for `standard-1` only.
- `main`, `statusOf`, `checkLinks`, `overlapWarnings`, `trackedDocs`: no change. The report header already prints the plan's layout id.

**Test cases** (each a `test(...)` appended under a `// --- the as-is layout ---` banner; fixtures use `repoFixture()`; sources point at a committed
`src/a.ts`):

| # | Fixture | Assert |
|---|---|---|
| 1 | plan text: `layout: as-is`, docs `guides/api.md` (no kind) and `docs/notes/flow.md` (`kind: workflow`) | `parsePlan` returns; first entry has no own `kind` property; second has `kind === 'workflow'` |
| 2 | case 1's text with `layout: standard-1` | throws, message matches `guides/api.md has no kind` |
| 3 | `layout: as-is`, one doc with `kind: gizmo` | throws, message matches `has unknown kind gizmo` |
| 4 | case 1's text with `layout: foo` | throws, message matches `has no kind` |
| 5 | repo: stamped kindless `guides/api.md`, stamped `docs/notes/arch.md` declaring `subsystem`, stamped `a.md` and `b.md` both declaring `overview`; `as-is` plan listing all four | `kindViolations` returns `[]` |
| 6 | case 5's docs, plan object with `layout: 'standard-1'` | `kindViolations` contains a line starting `kindless: guides/api.md`, one starting `kind-mismatch: docs/notes/arch.md`, one starting `duplicate-overview` — the control that the fixture discriminates |
| 7 | `as-is` plan listing `guides/api.md` with `kind: workflow`; the doc's stamp declares `subsystem`; a committed, unstamped, unplanned `NOTES.md` | `planDrift` has no line starting `kind-disagree` and none starting `unaccounted` |
| 8 | `as-is` plan listing `gone.md` (never written), `bare.md` (committed, no stamp block); out-of-scope `records/`; stamped `rogue.md` not in the plan; stamped `records/old.md` | `planDrift` contains lines starting `planned-missing: gone.md`, `planned-untracked: bare.md`, `tracked-not-in-plan: rogue.md`, `out-of-scope-tracked: records/old.md`; and no line starting `layout-drift` |
| 9 | one repo: `docs/overview.md` (overview, stale — its source changed after the baseline) and `docs/subsystems/a.md` (subsystem, current, one link to a missing file); run the CLI with a `standard-1` plan, rewrite only the plan's `layout:` line to `as-is`, commit, run again | both exit 1; the two stdouts are equal once the header line's `(standard-1)` / `(as-is)` is replaced; and for each doc `statusOf` and `checkLinks` deep-equal across the two plans |
| 10 | green `as-is` repo (one planned kindless doc, stamped at its baseline) plus a committed stray `NOTES.md` | CLI exit 0; stdout matches `plan: docs/.docs-sync.yml (as-is)`; no `layout:` block |
| 11 | case 10's repo plus a planned, stamped doc whose stamp says `kind: gizmo` | CLI exit 1; stdout matches `unknown-kind: <path> declares gizmo` |
| 12 | `planOf(...)` with every doc kinded, `plan.layout = 'as_is'`, through `planDrift` and through the CLI; both again with `'foo'` | `planDrift` contains exactly one line starting `layout-drift`, and it equals `layout-drift: plan declares layout as_is, this tool implements standard-1, as-is — run migration or update the skill` (`foo` in its place the second time); CLI exit 1 |
| 13 | case 1's text with `layout: as_is` | throws, message matches `guides/api.md has no kind` — a near-miss id is not `as-is` |

- [ ] **Step 1: Write the thirteen tests.** Case 9's stale doc needs two commits (baseline, then a change to its source) — build it the way the file's
  existing stale fixtures do.
- [ ] **Step 2: Run** `node --test skills/docs-sync/tools/provenance.test.mjs`. Expected: cases 1, 5, 7, 8 (its `layout-drift` half), 9, 10, 11 and 12 (its
  text half) FAIL; 2, 3, 4, 6, 13 pass already (they are today's behaviour — they pin what must not loosen); every older test passes.
- [ ] **Step 3: Implement** the four changes under *Behaviour*.
- [ ] **Step 4: Run** the file again, then `pnpm test:skill`. Expected: all pass; the older tests' count unchanged and none edited
  (`git diff` on the test file shows additions only).
- [ ] **Step 5: Commit** — `feat(docs-sync): as-is layout in the checker`.

### Task 2: The skill offers it

**Files:**
- Modify: `skills/docs-sync/references/bootstrap.md` — *The standard layout* (`:11`), *0. If the plan file already exists* → *The one auto-add case*
  (`:37`), *3. Sign-off* (`:107`), *4. Write the plan…* (`:115-155`), *5. Execute* (`:160`)
- Modify: `skills/docs-sync/SKILL.md` — the plan-file guardrail (`:75-82`), *0. Read the layout contract* (`:100-110`), the report table's layout row
  (`:152`)
- Modify: `skills/docs-sync/references/migration.md` — its opening section
- Modify: `skills/docs-sync/references/authoring.md` — "The kind comes first; the path follows from it" (`:30`) and the stamp step (`:78`)

**Interfaces:** none — prose. The rules below are the content; the wording is yours.

- [ ] **Step 1: `bootstrap.md`.**
  - A short section after *The standard layout*: there are two layouts. `standard-1` is the recommended one and the only one described above. `as-is`
    is for a repo that already has a docs structure it wants to keep: the plan lists the docs where they are; a `kind` is optional on the plan entry and
    in the stamp (when given it must be one of the five); the checker does not judge placement or kinds and does not sweep for unaccounted markdown; it
    still holds the plan and the tree to each other (`planned-missing`, `planned-untracked`, `tracked-not-in-plan`, `out-of-scope-tracked`).
  - *Sign-off*: the user is offered both layouts in the same sign-off, `standard-1` recommended, with the trade stated (under `as-is` nothing checks
    that a new markdown file is accounted for).
  - *Write the plan*: under `as-is` the plan's second line is `layout: as-is`, entries may omit `kind`, and the commit is
    `docs: adopt docs-sync layout plan (as-is)`.
  - *Execute*: under `as-is` there is no migration — nothing is moved, merged, renamed or deleted. Each listed doc gets its stamp block (sources, no
    `verified`), so it reports `unstamped`: bootstrap never stamps a doc as verified that it did not write, as today.
  - *The one auto-add case*: it is defined by "already satisfies `standard-1`", so it does not exist under `as-is`. There a `tracked-not-in-plan` doc is
    always a scope question: report it and stop.
- [ ] **Step 2: `SKILL.md`.** The guardrail and step 0 each say the auto-add exception applies to `standard-1` plans only. Step 0 says which checks an
  `as-is` plan switches off, in one sentence, and that the pass otherwise runs the same. The report table gets no new
  row; its layout row (`:152`) scopes its "Sole exception" clause to `standard-1` plans.
- [ ] **Step 3: `migration.md`.** One paragraph: moving a repo from `as-is` to `standard-1` is a migration like any other — proposed, signed off,
  committed as this file describes; a sync pass never does it.
- [ ] **Step 4: `authoring.md`.** Both places say they describe `standard-1`; under `as-is` a new doc's path is the user's choice, its `kind` is
  optional, and it still lands together with its plan entry after the user's yes.
- [ ] **Step 5: Check** — each of the four prose files names `as-is` as a layout (`SKILL.md` already holds the unrelated phrase
  "carried across as-is" — that hit does not count); `pnpm test:skill` passes (the stale-self-path guard from PR 1 included).
- [ ] **Step 6: Commit** — `docs(docs-sync): offer the as-is layout at bootstrap`.

### Task 3: The measure agrees — only if PR 3 is already merged

Spec §9: "a test carried by whichever of PR 2 and PR 3 merges second". Check the base: if `skills/audit/census-findings.mjs` does not exist, skip this
task, and say in the PR body that PR 3 carries the test.

**Files:**
- Test: `skills/audit/test/census-findings.test.mjs` (append)

- [ ] **Step 1: Write the test** `an as-is plan yields the same per-doc findings as standard-1`: PR 3's Fixture N9 (`makeDocsSyncRepo()` in
  `skills/audit/test/helpers.mjs`), built twice — once as it is, once with one further commit that sets the plan's layout line to `as-is` and removes
  every `kind` from plan and stamps (a further commit, so every stamp's baseline stays an ancestor). The *file* mode's
  `findings` arrays deep-equal each other.
- [ ] **Step 2: Run it.** Expected: PASS with no code change (Task 1 already made it true). If it fails, the difference is a bug in Task 1 — fix it
  there.
- [ ] **Step 3: Commit** — `test(audit): as-is and standard-1 plans file the same findings`.

### Task 4: Verify

- [ ] **Step 1:** `pnpm test`. Expected: PASS.
- [ ] **Step 2:** `node skills/docs-sync/tools/provenance.mjs --repo .` — this repo is `standard-1`; its report is unchanged from the base (eight docs,
  no `layout:` block, exit 0).
- [ ] **Step 3:** PR body from the template. `## What's new`: a second layout, `as-is`, for repos that keep their own docs structure. `## Verification`:
  test totals, this repo's unchanged report.
