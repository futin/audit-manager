# Docs: one source of truth — docs-sync in the plugin, `/audit` reads it — design

Date: 2026-12-01 · Status: approved 2026-12-02 · Size: project (three PRs: the move, the `as-is` layout, the measure) · Spec 1 of the "interactive" phase;
the improve loop (`2026-12-01-improve-loop-design.md`, parked draft) is built on top of it

## 1. Intent

Two tools answer "do the docs still tell the truth about the code", and they do not know each other:

| | `/audit` docs dimension | `/docs-sync` |
|---|---|---|
| Job | find and grade | maintain and fix |
| How it spots drift | a guess: a linked file was committed later than the doc; then an LLM auditor reads what it gets to | exact: `git diff <stamp>..HEAD` over the sources each doc declares |
| Which docs count | every README and every markdown file under a `docs/` folder, specs and plans included (37 files at the fourth audit, of which the auditor read 6) | the docs in the repo's plan (8 here); records of a moment are out of scope |
| Repeatable | no | yes |

Same goal, two maps. The user wants them merged: **one source of truth, three jobs.** The docs-sync plan and stamps say which docs are reference docs,
what code each describes and when it was last verified. The checker measures. `/audit`'s auditor keeps only what needs judgment. `/docs-sync` stays the
fixer. `/audit` remains read-only — it uses the checker's read half and never stamps, bootstraps or edits a doc — so someone who only wants an audit gets
the better measure with no change applied.

This is also the stable ruler the improve loop needs: the script-measured part of the docs score no longer depends on which files an auditor happened to
read. Verify a doc and stamp it, and its finding is gone, provably.

### Goals

- docs-sync ships in this plugin (`skills/docs-sync/`), behaving exactly as it does today.
- In a repo with a docs-sync plan, `/audit`'s docs scope **is** the plan's docs; spec, plan and other out-of-scope files leave the dimension.
- Every planned doc git tracks that is not verified-current is one script-filed Minor finding — no LLM writes it, no LLM can lose it.
- The auditor is handed each stale doc together with what changed under it, and spends its lines on wrong claims, contradictions, broken onboarding and
  missing coverage.
- A repo that keeps its own docs structure can still be measured: a second docs-sync layout, `as-is`, puts its existing docs under a plan with no
  reshaping, so the docs ruler works the same in every repo.
- A repo without a plan audits exactly as it does today.

### Non-goals

- The improve loop, its docs specialist, any board change (later specs).
- Changing docs-sync's guardrails, stamp format or report text, or `standard-1` itself. The one addition is the `as-is` layout (§5).
- Grading a repo's choice of layout. Layout violations are shown, never scored (§6.3).
- Changing the score formula or the docs LOC denominator (decided: it stays every markdown file the census counts today).
- Merging on stamps alone: a repo with stamped docs but no plan file is treated as having no plan.
- A `--json` flag on the checker's CLI. The census imports the functions.
- Bootstrapping docs-sync from `/audit`, or suggesting fixes beyond what a finding's evidence already says.

### Anti-goals — failure even if it works

- **`/audit` writes.** Any stamp, plan edit or doc edit from an audit run.
- **A second implementation.** Stamp or plan parsing, or the staleness rule, re-written under `skills/audit/`.
- **The move changes behaviour.** A `/docs-sync` run after PR 1 that differs from one before it, in any of the eight repos that use it.
- **A repo without a plan audits differently.** Its census docs section, scope and findings must be what they were.
- **The audit forces a reshape through the back door** — a layout violation costs score, so the only way to a good grade is to move docs around.
- **A script-filed finding passes through an LLM.** Not written by one, not re-checked by an auditor or skeptic, not matched to its prior by resemblance.

## 2. Approaches

| | Approach | Trade-off | |
|---|---|---|---|
| A | **Move docs-sync into the plugin; the census imports its checker.** | One codebase for measure and fix; no "is it installed" branch; the other machine gets it with the plugin. Costs a relocation and a rule that the old user-level copy is removed. | **picked** |
| B | Leave docs-sync in `~/.claude/skills`; `/audit` calls it when present. | No move — but the plugin depends on a skill it does not ship, every consumer needs a fallback, and the checker would need a machine-readable CLI. | dropped |
| C | Keep the tools separate and only chain them in the improve loop. | Nothing to build here — and the two maps stay different: record docs keep being audited, the ruler keeps moving. | dropped |

Inside A, three things were the user's to settle and are settled: every non-current doc counts as a finding (not only hard facts, not "checker only
steers"); the LOC denominator stays as it is (planned-docs-only would make one Minor cost about 55 points here instead of 15: 816 lines against
5,892); the move and the merge come before the improve loop.

## 3. Constraints

- `skills/` stays zero-dependency Node ESM. The checker already is (Node built-ins only), and its tests are `node:test`.
- `skills/audit/references/dimensions.md` is the auditors' contract and changes only with a spec — this is that spec, for its `## docs` section only (§7).
- `run.json` stays schema 1; any new field is optional and is written into `docs/subsystems/run-json.md` first.
- Eight repos on this machine carry a docs-sync plan. Their plans and stamps are data in those repos and need no change. One of them
  (ixray) names the checker's old file path in four lines of its docs; those lines are edited in the rollout (§4).
- The census is fail-open per section: a docs section that cannot use the checker falls back, it never fails the run.

## 4. PR 1 — the move

`~/.claude/skills/docs-sync/` (`SKILL.md`, `references/`, `tools/provenance.mjs`, `tools/provenance.test.mjs`) becomes `skills/docs-sync/` with the same
inner layout. A move, not a rewrite:

- **The only text change** is the skill's own location: the six places its prose names `~/.claude/skills/docs-sync/…` (four in `SKILL.md`, one each in
  `references/authoring.md` and `references/bootstrap.md`) become `$CLAUDE_SKILL_DIR/…`, the form `skills/audit/SKILL.md` already uses; and the same
  path in `provenance.mjs`'s usage comments and one comment of its test is reworded.
- `provenance.mjs` changes in those comment strings only — no behaviour change. It keeps its own entry guard (`invokedDirectly`, which already compares
  real paths), its own hand-rolled flag parsing and its own code style; `CLAUDE.md` names it as the exception to both the `isMain` rule and the
  `parseCli` rule, as it names the two `parseArgs` scripts.
- `pnpm test:skill` also runs `skills/docs-sync/tools/*.test.mjs`.
- `docs/.docs-sync.yml` gains out-of-scope entries for `skills/docs-sync/SKILL.md` and `skills/docs-sync/references/`, mirroring the `skills/audit/`
  entries — without them this repo's own checker reports `unaccounted`. Approving this spec is that plan edit's sign-off, and the commit says
  so: the plan file's header asks for edits through bootstrap only.
- `README.md`, `docs/overview.md`, `CLAUDE.md` and the two `.claude-plugin/*.json` descriptions name the second skill; `CLAUDE.md`'s zero-dependency
  line and its test-suite line cover `skills/docs-sync/` too; the plugin version is bumped.

**Rollout, after the merge** (not in the PR, each step by the user or asked first): `pnpm run plugin:sync`; run the plugin's `/docs-sync` once on this repo
and compare its report with the old copy's; a small PR in ixray rewords the four lines that run the checker by its old path
(`.claude/CLAUDE.md:32`, `:67`, `docs/overview.md:131`, `:151`) to "run `/docs-sync`"; then delete `~/.claude/skills/docs-sync` — while both exist, two
skills answer to one name. The same on the other machine.

**The checker has no fixed file path after this** *(user's decision)*: the plugin cache is keyed by version. It is reached through `/docs-sync` and by
`/audit`; the bare shell one-liner goes away.

## 5. PR 2 — the `as-is` layout

Today a plan must be `standard-1`: one overview, subsystems and workflows in fixed folders, every markdown file accounted for. A repo with its own docs
structure can only get a plan by migrating to it. `as-is` is a second layout for exactly that repo: **the plan lists the docs where they already are.**

| | `standard-1` (unchanged, still the default bootstrap recommends) | `as-is` |
|---|---|---|
| Plan `docs:` | path + `kind`, kind required | path; `kind` optional (if given, one of `KINDS`) |
| Stamp `kind` | required | optional |
| Stamps, `statusOf`, `checkLinks`, overlap warnings | as today | identical |
| Placement and kind checks (`kind-mismatch`, `duplicate-*`, `kindless`, `kind-disagree`) | on | off |
| `unknown-kind` (a stamp declares a kind outside `KINDS`) | on | on — a declared kind must still be a real one |
| `unaccounted` sweep | on | off |
| Plan ↔ tree membership (`planned-missing`, `planned-untracked`, `tracked-not-in-plan`, `out-of-scope-tracked`) | on | on |
| `layout-drift` | the plan's layout is not one this tool knows | same — `as-is` is now a known id |

- `provenance.mjs`: the plan parser accepts `layout: as-is` and a kindless doc under it (a kindless doc under `standard-1` still throws); the layout
  checks consult the plan's layout. An unknown layout id reports `layout-drift` as today.
- `references/bootstrap.md` offers both layouts at sign-off, `standard-1` recommended; choosing `as-is` skips migration entirely — nothing is moved,
  merged, renamed or deleted, and (as today) bootstrap stamps no doc it did not write, so the listed docs come out `unstamped`.
- Moving a repo from `as-is` to `standard-1` later is a migration, signed off like any other. A sync pass still never restructures.
- The auto-add case (a `tracked-not-in-plan` doc appended to the plan without sign-off) is defined by "already satisfies `standard-1`", so it does
  not exist under `as-is`: there such a doc is always a scope question — report it and stop. `SKILL.md` and `references/bootstrap.md` say so.
- Which membership checks stay on under `as-is` is the author's reading of "layout checks off" — §10.

## 6. PR 3 — the measure

### 6.1 One snapshot function in docs-sync

`provenance.mjs` gains one exported function (name the builder's) that returns everything its report prints, as data, composed from what it already
exports (`readPlan`, `trackedDocs`, `statusOf`, `checkLinks`, `kindViolations`, `planDrift`):

| Field | Meaning |
|---|---|
| `plan` | `null` when `docs/.docs-sync.yml` is absent; else `{ layout, docs: [{ path, kind }], outOfScope: [path] }`. A malformed plan throws, as `readPlan` does. |
| `docs` | One per tracked doc, plus one per planned doc that git tracks but that has no closing stamp block: `{ path, kind?, state, verified?, sources, changed?, deadLinks: [{ line, target, reason }] }` — `state` is `statusOf`'s (`current`, `stale`, `unstamped`, `baseline-missing`, `no-sources`) or `untracked` for the second group; `changed` only when stale |
| `overlaps` | The overlap warnings the report prints, verbatim (the census does not use them) |
| `violations` | The layout lines the report prints (`kindViolations` + `planDrift`), verbatim |

It reads only. The text report and exit codes of `main()` do not change (the existing tests pin them). Outside a git repository it returns `plan: null`
and no docs — the checker's states are git facts.

### 6.2 Census — the docs section

`census.mjs` loads the snapshot function once, at module load: a top-level `await import()` of `../docs-sync/tools/provenance.mjs` inside `try`/`catch`.
`runCensus` stays synchronous and none of its callers change. A missing sibling, a throw or a malformed plan degrades to today's behaviour. The census
tests for the plan file itself (`docs/.docs-sync.yml` at the git root), so it knows a plan exists even when the checker cannot be used.

- **No plan file** (or not a git repository): the section's output is byte-identical to today's — no new key at all.
- **Plan file present but unusable** — the plan is malformed, the import failed, or the snapshot threw for any other reason (an unreadable doc; a tracked doc
  deleted from the working tree no longer counts, #119 — it is `planned-missing`): the output is today's plus `docs.planError` (one line), which becomes a *Not
  covered* bullet. `docs.plan` stays absent.
- **Plan present:**
  - `docs.plan` = `{ path: "docs/.docs-sync.yml", layout, planned: <n>, outOfScope: <n>, violations: [string] }`.
  - `docs.docs[]` lists **only the plan's docs** that exist. Each entry keeps `path`, `links`, `deadLinks`, `staleAgainst` and gains
    `sync: { kind?, state, verified?, sources, changed? }` and `syncDeadLinks` (the checker's, which also checks anchors).
  - The dimension's scope (`buildScope`'s `docs` files) is the same list. Markdown the plan calls out of scope, and markdown it does not account for,
    are not in the docs dimension.
  - `loc.docs` is computed exactly as today, over every `isDocFile` file. *(User's decision.)*
- **Scope buckets.** A planned doc whose state is not `current` is always in the dimension's *changed* bucket, whatever the coverage ledger holds for its
  content version: its sources moved, or it was never verified, though the file itself did not change. A `current` doc follows the ledger as any file.
- **A scoped package** (the census re-run on a monorepo package directory). The plan is the repository's: the snapshot is taken at the git root, and the
  package's docs scope is the planned docs **inside the audited directory**, their paths re-based to it as every census path is. No planned doc inside
  it: the docs dimension is skipped with the reason `no planned docs in <scope>`. `docs.plan.planned` and the scope bullet count the package's planned
  docs that exist, not the whole plan's; `outOfScope` stays the plan's own entry count. *(Author's call — §10.)*
- **A planned doc git does not track.** The census lists `git ls-files`, so a planned doc that exists only in the working tree is outside it: no
  `docs.docs` entry, no scope, no finding. The checker's `planned-untracked` line for it stays a layout info bullet (§6.3).

### 6.3 Script-filed findings

Today every finding reaches `findings.json` through the orchestrating model: it parses five-field lines, dedupes them (two findings within ±3 lines of
one file become one) and writes the file by hand. Script-filed findings take **none of that path**:

1. *File* — a new script under `skills/audit/` (name the builder's) reads `census.json` and writes `$STATE/census-findings.json`:
   `{ findings: [{ key, severity: "Minor", file, line, claim, evidence }], notCovered: [string] }`. It runs in step 3, before the fan-out, whenever
   `docs` is among the dimensions that run; without `docs.plan` its `findings` are empty. `notCovered` holds this section's report bullets, ready-made
   (the scope bullet or the `planError` line of §6.5, then the layout info bullets below); step 6 copies them verbatim into the report's *Not covered*
   list. Its entries are never appended to `findings-raw.md` and never shown to an auditor or skeptic.
2. *Merge* — the same script, in a second mode, runs on **every** audit run, after the orchestrator has written `findings.json` at the end of step 4
   and before `grade.mjs`. Its inputs are `census-findings.json`, `census.json`, `scope.json`, `priors-routed.json` and the prior run record
   `reconcile.mjs` was given; every object it writes has the full shape step 4 defines for `findings.json` (`dimensions: ["docs"]`, `cited` the doc,
   `failureScenario` `""`; a prior's outcome copies the prior's own fields). A missing `census-findings.json` (docs did not run) reads as empty. It
   adds each entry as a finding (verification `census-verified`, status and `priorId` from §6.4), writes the outcome of every prior routed `census` or `left-scope` —
   `carried-not-run` included, so `runjson.mjs` finds every routed prior — and places what it adds where the rank rule puts it. It owns those findings
   and no other: the orchestrator writes none of them, a second run over the same state rewrites nothing, and an orchestrator finding on the same doc —
   even at `<doc>:2` — is left alone, never merged with a keyed one. With no entry and no such prior it changes nothing.

One entry per planned doc that is not *verified-current* — state `current` **and** no dead link. Only per-doc drift is a finding:

| Condition (first match) | `file:line` | Claim | Evidence |
|---|---|---|---|
| `unstamped` | `<doc>:1` | `never verified against the code it describes` | `docs-sync: unstamped; sources: <sources>` |
| `untracked` | `<doc>:1` | `planned but carries no docs-sync stamp` | `docs-sync: untracked` |
| `baseline-missing` | `<doc>:1` | `its verified baseline <sha7> is not an ancestor of HEAD` | `docs-sync: baseline-missing` |
| `no-sources` | `<doc>:1` | `tracked but declares no sources` | `docs-sync: no-sources` |
| `stale` | `<doc>:1` | `not verified since <sha7>; its sources changed` | `docs-sync: stale; changed: <up to 5 paths>[ (+k more)]` |
| `current`, dead links | `<doc>:<first dead line>` | `has dead links or anchors` | `docs-sync: <n> dead: <target> (<reason>)[; …up to 3]` |

A doc that is both non-current and has dead links is still one entry; its evidence gains `; <n> dead: <target> (<reason>)[; …up to 3]`.
**Key:** `docs-sync:<doc path>`. The claim may change between runs (unstamped → stale); the key does not.

**Layout violations are information, never findings.** Whatever the checker reports as a layout line (`unaccounted`, `kind-mismatch`, a misplaced or
unplanned doc, …) is not graded: choosing a layout is a decision about the contract, not a defect, and grading it would force a reshape through the back
door. Each violation becomes one *Not covered* bullet — `docs layout (info, not graded): <the checker's line, verbatim>` — at most ten, then
`(+k more)`. Nothing else in the report or the record changes for them. One exception: a `planned-untracked` line is not repeated as an info bullet
when that doc has its `untracked` finding above.

Known limitation: in a shallow clone a stamp whose baseline lies beyond the shallow boundary reads `baseline-missing`. Audit a full clone.

`run.json` findings gain an optional `key` (string), present only on script-filed findings; `runjson.mjs` passes it through and `validateRun` ignores it.
Documented in `docs/subsystems/run-json.md` first.

### 6.4 Reconcile — keyed priors never meet an LLM

`reconcile.mjs` gains two routes, both decided before any existing rule, and reads `$STATE/census.json` (`docs.plan`, `docs.planError`, the paths of
`docs.docs`) beside `scope.json` — so both work on the quick tier, which has no buckets.

**`census`** — every open prior that has a `key`. Nobody is handed it; the merge step (§6.3) settles it by the **first** row that matches:

| # | Prior with a key | Outcome |
|---|---|---|
| 1 | `docs` did not run | `carried-not-run`, reason `dimension not run` — as any prior |
| 2 | the script could not judge: `docs.planError` is set, or the census has no script-made docs section (step 0's approximated census, or `errors.docs`) | `carried-unchanged`, verification `not re-checked — docs-sync unavailable`: still graded, so a broken plan or census cannot raise the score |
| 3 | an entry with the same key was filed this run | `still-open`, keeping the prior's id and `firstSeen`; claim and evidence are this run's |
| 4 | `docs.plan` is set and there is no such entry | `resolved`, verification `docs-sync: verified current` — or `docs-sync: no longer planned` when the doc left the plan, `docs-sync: doc missing` when it is planned but gone from disk |
| 5 | the docs section ran and the repo has no plan file | `resolved`, verification `docs-sync plan removed` |

**`left-scope`** — when `docs` runs and `docs.plan` is set: an open prior with no key whose only dimension is `docs` and whose `file` is a markdown doc
file (the census's `isDocFile`) that is not among `docs.docs`. Outcome: `resolved`, verification `left docs scope (docs-sync plan)`, no auditor, no
skeptic; the merge step writes it. A run without `docs` routes such a prior `carried-not-run`, as today. The test is
"not a planned doc", so it covers what the plan lists as out of scope, what the checker ignores by name (`docs/DESIGN.md`, four open Minors today) and
what it does not account for. A prior with a second dimension, or whose `file` is code (a comment that drifted), follows the existing routes.
*(Author's call — §10.)*

### 6.5 `skills/audit/SKILL.md`

Prose follows the mechanics, nowhere else: the census field table's `docs` row; step 2's `docs` row names the skip reason `no planned docs in <scope>`
for a set `docs.plan` with empty `docs.docs`; step 3 runs the findings script's *file* mode; step 3b's route table gains `census` and `left-scope`;
step 4 ends with the *merge* mode, after `findings.json` and before grading, and says the orchestrator never writes, dedupes or re-words a keyed
finding or a `left-scope` prior; step 6's Minor-table prose excepts keyed rows from "every row `unverified`" (§6.6); step 6 copies the script's
`notCovered` bullets verbatim — the layout info bullets (§6.3) after one of:

- with a plan — `docs scope follows docs/.docs-sync.yml: <n> planned, <m> out-of-scope entries` (`<m>` is the plan's own count, whole plan)
- with `docs.planError` — `docs-sync plan unusable — docs audited without it: <the error line>`

A repo with no plan file gets no bullet: its report does not change.

### 6.6 `render-report.mjs`

The renderer prints fixed labels today, so three of this spec's outcomes would be invisible. It changes in exactly these places, and a run with no
keyed finding and no `left-scope` prior renders exactly as today:

- *Minor findings* — the severity cell reads `Minor (census-verified)` for a finding that has a `key`, `Minor (unverified)` otherwise, as now.
- *Resolved since last audit* — a row whose verification is `left docs scope (docs-sync plan)` or `docs-sync plan removed` appends ` — <that text>` to
  its claim cell. Other rows are unchanged.
- *Still open from last audit* — a keyed `carried-unchanged` row prints its verification text as its Status instead of
  `not re-checked — file unchanged`.

## 7. The auditors' contract — `references/dimensions.md` `## docs`

The changes, as rules; the wording is the builder's, the section's other parts stay as they are:

- **Census fields.** Names `docs.plan` and each entry's `sync` and `syncDeadLinks`, and says both exist only in a repo with a docs-sync plan.
- **What to look for** — two bullets scoped by "with a plan", one added, the rest unchanged:
  - *Staleness*, with a plan: for each entry whose `sync.state` is `stale`, read the doc and `git diff <verified>..HEAD -- <changed>`; report every
    claim the diff made false, at the doc line that makes it. Without a plan the `staleAgainst` rule stands as written.
  - *Dead links*, with a plan: the bullet does not apply — the census script files them (§6.3), and an auditor line for one would count it twice.
    Without a plan it stands as written.
  - *Never report a doc's sync state itself* — "unstamped", "stale" and dead links are already filed by the census script. Report what the doc
    **says** wrong.
- **Sampling.** With a plan — quick tier: read the entries whose state is not `current` or that have dead links; deep tier: read every entry (the list
  is the plan's docs, so this is now reachable). Without a plan: as written.
- The auditor stays read-only; `git diff` is a read.

## 8. What changes for a reader of the report

- This repo's next docs grade depends on `k`, the number of its eight planned docs the checker reports as not current when the audit runs. All eight were
  stamped at `98d6861` (#58) after this spec was drafted, so `k` is what later commits made stale. At today's `loc.docs` of about 6,700 the score is
  `round(1000 / (10 + k / 0.67))`: 100 at k = 0, 87 at k = 1, 63 at k = 4, 46 at k = 8 (the run's own `loc.docs` gives the exact figure). One
  read-and-stamp pass takes it to 100 less whatever the auditor still proves. A drop is the measure becoming honest, not the docs getting worse; the PR's
  *What's new* says so, because Trends will show it.
- The Coverage row for docs shows the planned docs (8 in scope here, not 37), and read share becomes meaningful.
- Findings on specs, plans and `docs/DESIGN.md` appear once under *Resolved since last audit* with the "left docs scope" note, then never again.

## 9. Testing

Behaviour and exact cases; the builder writes the code and may contest a case by saying why.

- **Move.** The relocated `provenance.test.mjs` passes from `skills/docs-sync/tools/` with no assertion changed; `pnpm test` runs it; the CLI still runs
  its `main` when invoked through a symlinked skill directory; no `~/.claude/skills/docs-sync` string remains under `skills/docs-sync/`.
- **Snapshot.** A fixture repo with a plan and nine markdown files — seven planned: `current`, `stale` (two changed sources), `unstamped`,
  `baseline-missing`, `no-sources`, `current` with one dead link and one dead anchor, and one committed with no stamp block (`untracked`); plus one
  out-of-scope and one unaccounted file: every field of §6.1 asserted; a planned doc present only in the working tree has no entry and keeps its
  `planned-untracked` violation line; no plan → `plan: null` with the stamped docs still listed; malformed plan → throws; nothing on disk changes
  (tree hash before = after).
- **Census.** With that fixture: `docs.docs` holds exactly the planned docs with their `sync`; scope files equal that list; `loc.docs` equals the value the
  same tree gives with the plan file removed. Without a plan: the docs section and scope of every existing census fixture are unchanged (the regression
  pin for "audits as today"). Malformed plan, and an import that fails in a repo that has a plan file: no `docs.plan`, `docs.planError` set, no throw,
  output otherwise as without a plan. The same for a snapshot that throws for another reason (plan file present, one tracked markdown file deleted
  from the working tree). An import that fails in a repo with no plan file: byte-identical to today's, no `planError`. `runCensus` returns
  synchronously in all of them.
- **Findings script.** File mode: one case per row of §6.3 with the exact entry and key; a `current` doc with no dead link gives no entry; stale + dead
  links is one entry; layout violations give **no** entry (a fixture with three violations and no drift writes empty `findings`); seven changed sources
  list five and `(+2 more)`; no plan writes empty `findings` and exits 0; a planned doc with no stamp block is `untracked` and gets its row. Merge: entries
  land in `findings.json` with `census-verified` and their key; a second merge over the same state leaves the file byte-identical; an orchestrator
  finding at `<doc>:2` is not merged with the keyed `<doc>:1` entry.
- **Renderer.** The three label changes of §6.6, each with the row it must not touch.
- **Scoped package.** Root plan with docs in `apps/web/` and at the root, census on `apps/web`: scope is the package's planned docs, paths re-based,
  states the same as a root run gives them; a package with no planned doc skips docs with the reason.
- **Layout info** (the script's `notCovered` output). Three violations in the census → the scope bullet, then three bullets with the checker's text
  verbatim, no finding, and C / I / M and the score unchanged; twelve → ten bullets and `(+2 more)`; a `planned-untracked` violation for a doc that has
  its `untracked` finding gives no bullet, one for a doc present only in the working tree gives its bullet; `planError` → that one bullet; no plan
  file → `notCovered` empty.
- **`as-is`.** A plan with `layout: as-is` and kindless docs parses; the same docs under `standard-1` throw for the missing kind; a stray markdown file
  gives no `unaccounted`; a doc declaring `subsystem` outside `docs/subsystems/` gives no `kind-mismatch`; a planned doc missing on disk still gives
  `planned-missing`; `statusOf` and `checkLinks` return the same for the same docs under both layouts; exit 0 with a stray file, 1 with a dead link;
  `layout: foo` gives `layout-drift`; a stamp declaring a kind outside `KINDS` still gives `unknown-kind`; every existing `standard-1` test passes
  unedited. And through the measure — a test carried by whichever of PR 2 and PR 3 merges second: an `as-is` fixture yields the same per-doc findings as
  the `standard-1` one.
- **Scope.** A stale planned doc whose content version the ledger already covers is in *changed*; a `current` one with the same ledger entry is not.
- **Reconcile.** A keyed prior is routed `census` even when its cited file is in *changed*; every row of §6.4's table; id and `firstSeen` survive a
  claim change; an unkeyed prior citing a now-out-of-scope spec file is `resolved` with the note and is not routed to a skeptic; the same prior in a repo
  without a plan routes as today. A prior on `docs/DESIGN.md` (ignored by name, in no plan list) is `left-scope`; a `docs+bugs` prior on a spec file and
  a docs prior on a `.mjs` comment are not. Keyed priors: plan unreadable → `carried-unchanged`, graded, id kept; plan file gone → `resolved` with
  `docs-sync plan removed`. Both routes work with a quick-tier `scope.json` that has no buckets. A run without `docs` and with one keyed prior: the
  merge writes it `carried-not-run` with no `census-findings.json` on disk, and `runjson.mjs` accepts the run. The same run with an unkeyed docs prior
  on a spec file: `carried-not-run`, not `left-scope`. A keyed prior with an approximated census (no script-made docs section) or `errors.docs`:
  `carried-unchanged`, never "plan removed". A keyed prior whose doc is planned but deleted: `resolved` with `docs-sync: doc missing`.
- **Grade.** Eight keyed Minors, `loc.docs` 5,892, nothing else → 42; all resolved → 100 (through `grade.mjs`, nothing new).
- **Prose.** A naive-session read of the changed `SKILL.md` steps and the `## docs` section, then one live `/audit deep docs` on this repo: one
  `census-verified` finding carrying a key per planned doc the checker reports as not current, docs in scope = 8,
  no finding citing `docs/superpowers/` or `docs/PLAN.md` outside *Resolved*.

## 10. Left to the builder, and calls to check

**Left to the builder:** the snapshot function's and the findings script's names and flags; whether `main()` is rebuilt on the snapshot or left alone;
how the docs section shares its git time budget with the checker's git calls; the exact wording of every prose change.

**Decided by the user:** move docs-sync into the plugin; merge before the improve loop; every non-current doc counts; the denominator stays; `/audit`
stays read-only; the checker gets no fixed file path, and ixray's docs are edited instead.

**Relayed from the user's fork of this session** (confirmed by the user at approval, 2026-12-02): the `as-is` layout beside `standard-1` (§5); layout
violations are info only, never graded (§6.3).

**The author's calls:**

1. Three PRs, the move first and pure; the `as-is` layout and the measure each build on the move and not on each other.
2. All script-filed findings are `Minor`, one per doc (not one per condition or per dead link).
3. Keyed findings are filed and merged by script, outside the orchestrator's parse and dedupe, and reconciled by key through a new `census` route, with
   an optional `key` on run.json findings.
4. A docs-only prior on any markdown file that is not a planned doc becomes `resolved` with a "left docs scope" note, rather than a new status. That
   includes `docs/DESIGN.md`, whose four open Minors leave the record.
5. A stale doc can carry two findings: the script's "not verified since…" and an auditor's proven wrong claim at its real severity. They are different
   defects and both count.
6. Stamps without a plan do not switch the merge on.
7. `provenance.mjs` keeps its own entry guard and style; `CLAUDE.md` records the exception.
8. Under `as-is`, the plan ↔ tree membership checks stay on and only placement, kind and `unaccounted` go off.
9. Layout info lines live under *Not covered* (no new report section, no run.json field), capped at ten.
10. A planned doc with no stamp block at all (`untracked`) is graded like an unstamped one. The checker calls it a layout line (`planned-untracked`), but
    it is the least verified a doc can be; leaving it ungraded would make removing a stamp the way to a better score. A planned doc deleted from disk
    (`planned-missing`) is different and stays info: the doc is gone, its keyed prior resolves, and a subsystem left without a doc is the auditor's
    "missing coverage" finding.
11. A broken plan carries the keyed findings graded; a removed plan resolves them and the repo audits as it did before it had one.
12. A scoped package audit uses the repository's plan, filtered to the package (ixray audits `apps/web` this way).
13. The renderer gains three label changes (§6.6) so these outcomes are visible in the markdown report.
