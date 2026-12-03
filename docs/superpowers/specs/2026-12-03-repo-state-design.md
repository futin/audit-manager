# Repo state — one current picture per repo, updated by every run

Date: 2026-12-03. Status: design, awaiting approval. First of three stacked specs: **(1) the state model (this one)**, (2) no-agent check runs, docs
first, (3) the tests-sync stamp in grading.

Mocks: `docs/design/mockups/State.dc.html` (new), `Main.dc.html`, `Run.dc.html`, `Trends.dc.html` (changed), their renders under
`docs/design/mockups/html/`, and the override list in `docs/design/mockups/00-mock-audit.md` (rows tagged **RS**).

## Intent

Today the board treats the newest run as the repo's condition. That is only true after a run of every dimension. `/audit docs` writes a record whose
`overall` is the docs score alone, and the Overview then shows that as the repo's grade with every other dimension blank. So the only way to keep the
board honest is to rerun everything, at 17–26M auditor input tokens a time, and a cheap one-dimension run makes the picture worse instead of better.

The owner wants to improve a repo one section at a time: fix the tests, rerun tests, see the repo's grade move. That needs a **state**: for each
dimension its latest measurement, whichever run made it, and one overall computed over all of them. Runs stop being the picture and become updates to
it. Every run is still listed and still has its own page.

## Goals

- One state per registry entry: the latest measurement of every dimension, an overall over all of them, and which run each number came from.
- A run of any subset of dimensions updates only those dimensions; the rest keep their score.
- The state says how old each measurement is and how much code moved since, without ever changing a score.
- The board opens a repo on its state (new State view) and the Overview lists states, not newest runs.
- Reading the state is cheap: one record, no merging of the whole run history on the normal path.
- The state can always be rebuilt from the run records alone.

## Non-goals

- Check runs (census and checker only, no agents) and the `check` depth: spec 2. This spec reserves the field (`depth`) and the mock shows a check
  row and pill as the place they will land.
- Reading the tests-sync stamp in `/audit`: spec 3.
- Starting a run from the board (a Run button, a config modal, launching through claude-agents-dashboard): a later phase with its own spec. The
  board stays read-only; the cards offer the command to copy.
- Any change to the grading formulas, the bands, `references/dimensions.md`, the coverage ledger or the finding statuses.

## Anti-goals

- A score that changes without a measurement (no decay, no penalty for age).
- A second file that can disagree with the records (`state.json`): rejected by the owner.
- Folding every record on every board request: rejected by the owner.
- A partial run's own `overall` shown anywhere as the repo's grade.

## Constraints

- `skills/audit/` stays zero-dependency Node ESM; the board reaches skill code only through `server/src/skill/skill.ts`, and the modules it imports
  must not reach transcript, ledger, record or census code (`docs/subsystems/board.md`, pinned by a test).
- The board never writes into an audited repo and runs no git there.
- run.json stays schema 1: old records keep validating, and a record without the new block must still work everywhere.
- Records can arrive out of order: two branches each add runs to `audits/` and merge; `import-legacy.mjs` adds old records later.

## Approaches

**A. Derive on every read.** The board folds all of a repo's records each time it serves a row. Nothing new on disk, always consistent. The owner
rejected it: the whole history is merged again for every request, and the skill has to repeat the same fold to print a state in its report.

**B. A separate `audits/state.json`.** One small file the skill rewrites after each run. Cheapest read. Rejected: it is a second source of truth
next to the records, it conflicts on every branch merge, and a deleted or hand-edited record leaves it silently wrong.

**C. A state snapshot inside each record (picked).** Each run.json carries the state as it stands after that run, built from the previous record's
snapshot plus this run. Readers take the newest record's block. Nothing can drift for long, because the block names the records it was built from
and a reader that sees a different set of records on disk rebuilds. History comes for free: the state after any past run is that record's block,
which is what Trends needs.

## What the owner decided

- Approach C, after rejecting A and B.
- Two depths per dimension, audit and check; the state records which one last touched a dimension. (Only audit exists until spec 2.)
- Staleness is shown as age and files changed. The score never moves without a measurement.
- Three specs, state first.
- The State view's layout (canvas rounds of 3 Dec): a card per dimension in a four-column grid, the newest five runs under them, no findings table
  (the cards link to the Run page's list), a crossed-out slot for a dimension that does not apply, the label "caps overall at N", the scope size
  and the ledger's read share on each card, severity chips as `0 C`, `0 I`, `3 M`.
- The Overview's layout: states by repo, an amber ring on stale dimension cells, a "Stale dimensions" KPI.

Everything below that is not in this list is my call, and is marked **(call)** where it is more than a detail.

## The state block

`run.json` gains an optional top-level `state`. A record written by this version always has it.

| Field | Meaning |
|---|---|
| `state.basis` | Run ids of every record folded into this state, oldest first, this run last. |
| `state.overall` | `{ grade, score, heldBy }` from `grade.mjs` `overallOf` over every measured dimension's score. Null grade and score when none is measured. |
| `state.dims[dim]` | One entry per dimension that was ever measured or that recon skipped. A dimension nobody has requested yet is absent. |

A measured entry:

| Field | Meaning |
|---|---|
| `status` | `measured` |
| `depth` | `audit`. Spec 2 adds `check`. |
| `score`, `grade`, `C`, `I`, `M` | Copied from the measuring run's `dimensions[dim]`. |
| `runId`, `commit`, `tier` | The measuring run's. The entry stores no date: the measuring run's day is the first eight digits of `runId` (imported ids too) **(call)**. |
| `inScope`, `readShare` | The measuring run's `buckets.inScope` and `buckets.readShare`; null when that run had no buckets. |
| `changedSince` | Files in the dimension's scope that differ between `commit` and the commit of the run that wrote this block. 0 for a dimension this run measured. Null when it cannot be known. |

A skipped entry is `{ status: "not-applicable", reason, runId }`, `reason` being the census reason from `dims.skipped`.

### How a run updates the state

`applyRun(previous, run)` — pure, in a new `skills/audit/state.mjs`:

1. Start from the previous state's `dims`, or none.
2. Every dimension in `run.dims.run` whose `dimensions[dim].score` is a number replaces its entry with a measured one from this run. A dimension
   that ran but has no score (grade null, a card note instead) leaves the previous entry alone: it measured nothing **(call)**.
3. Every `run.dims.skipped` entry whose reason is not exactly `not requested` replaces its entry with a not-applicable one, even over an earlier
   measurement: recon's latest word is that there is nothing to audit **(call)**. An imported record (`imported: true`) is the exception: its
   skip reasons are free text copied from the old report card and cannot tell "not requested" from "nothing to audit", so its skips never
   change the state **(call)**.
4. A `not requested` dimension is untouched.
5. `overall` is recomputed over all measured entries. `basis` is the previous basis plus this run id.

`changedSince` is not part of the pure step. `runjson.mjs` computes it for each measured dimension this run did not measure: the files of that
dimension's census scope that `git diff --name-only <entry commit> <run commit>` lists. It is null when the repo has no git, either commit is null
or unknown to git, or the census has no scope list for the dimension.

### Which state a reader uses

`stateOf(records)` — same module, used by the skill and the board:

- Order the records by run id (the id starts with the run's timestamp, and imported ids sort the same way).
- Regrade first: a record the skill never scored (imports, records from before the health score) is scored in memory with `grade.mjs`, exactly as
  the board does today. That logic moves from `server/src/records/regrade.ts` into `state.mjs` as `regradeRun(run)`, and the server's regrade
  becomes a call to it **(call)**, so the skill and the board see the same scores and a repo of imports plus one new run keeps the imported
  dimensions. A dimension whose counts are missing still has no score after regrading and falls under rule 2.
- If the newest record has a `state` whose `basis` is exactly the set of run ids present, that block is the state. This is the normal path: one
  record read, nothing merged.
- Otherwise fold: `applyRun` over every record in order, from nothing. This covers repos whose records predate this spec, a record imported or
  merged in from another branch, and a deleted record. In a fold `changedSince` is null for every dimension the newest record did not measure,
  because the board cannot run git.

The skill writes a new record's block as `applyRun(stateOf(records already in audits/), this run)`, so the first run after this ships folds once
and every later run reads one block. A retry that rewrites the same report path leaves its own earlier file out of `records`.

The fold and the stored block must agree: for any list of records, folding all of them equals the newest record's block except for `changedSince`.
The plan pins this with a test.

`state.mjs` exports `validateState(run)`, which checks the block when it is present (shapes, known dimension keys, `basis` ending in the record's
own `runId`). `run-schema.mjs` stays a leaf with no imports; every reader that calls `validateRun` (the server's record reader, `runjson.mjs`'s
sibling scan) also calls `validateState` **(call)**. A record whose block fails is unreadable like any other malformed record **(call)**; the
writer validates before it writes, so this only catches hand edits.

Worked example (the mock's numbers): scores 80, 71, 97, 84, 92, 83, 100 across seven measured dimensions, db not applicable. Mean 86.7 rounds to
87; the weakest is fe-be at 71, so the cap is 86; `overall` is `{ grade: "B", score: 86, heldBy: "fe-be" }`.

## The skill

- `skills/audit/state.mjs`: `applyRun`, `stateOf`, `regradeRun` and `validateState`. It imports only `grade.mjs`, `dimensions.mjs` and
  `run-schema.mjs`.
- `runjson.mjs` builds the block as above. It finds the other records in the folder of its `--out` path. A sibling file that fails `validateRun`
  or `validateState` is ignored, as the board ignores it.
- `render-report.mjs` prints a **State after this run** section when the record has a block **(call)**: one line with the state's overall and what
  caps it, then a table of every state dimension with grade, score and the date and tier of the run that measured it. The existing report card and
  its `Overall:` line stay as they are and keep describing this run's dimensions only. On a run that measured every applicable dimension the two
  overalls are equal and the section says so in one line instead of repeating the table.
- `run.overall` keeps its meaning (this run's dimensions). Nothing reads it as the repo's grade any more.
- `SKILL.md` needs no new step: step 6 already calls `runjson.mjs` and `render-report.mjs`. Its wording about the overall gets one sentence
  pointing at the state.

## The board

### Server

- `skill.ts` re-exports `state.mjs`. The record reader keeps regrading old records, now through the skill's `regradeRun`; the fold regrades the
  same way, so both agree.
- `overallOf` returns `{ overallScore, overall, heldBy? }`; the block stores it as `{ score, grade, heldBy }`. The "average 87" the State view
  shows is not stored: the server computes the rounded mean of the measured scores **(call)**.
- Each row gets its state once per read of that repo's records, through `stateOf`.
- `GET rows` — `RowSummary` describes the state instead of the newest run:
  - overall: the state's (grade, score, heldBy);
  - per dimension: grade, score, the measuring run's day, depth, `changedSince`, and whether it is not applicable — the Overview cell's hover
    (`Main.dc.html` legend: date, depth, files changed since) draws these **(call)**;
  - open counts: the newest record's open findings, as today;
  - last measured: the newest record's day, its mode label as the board words it today, and the dimensions it measured when it did not measure
    every applicable one;
  - versus prior: the state's overall score minus the overall of the state before the newest record (the previous record's block, or the fold
    without the newest record). This replaces `priorGrade` / `priorScore`, which compared two runs.
- `GET rows/:id/state` — what the State view draws: the overall with its mean and the dimension that caps it; the basis size with its first and last
  day; per dimension the entry above plus the measuring run's day and the dimension's open C / I / M; and the newest five records as measurements
  (day, run id, mode label, measured dimensions, cost, the state's overall after that run and its change from the one before). Cost is drawn as
  the mock draws it: `cost.auditors.inputTotal + cost.skeptics.inputTotal` as "17.3M input"; "–" when `cost` is null (imported records)
  **(call)**.
- A dimension's open C / I / M on a card are counted from the **newest record's** findings with an open status, by dimension **(call)**. The
  newest record holds every open finding, including carried ones from dimensions it did not measure, so the chips match the Run page's list. A
  finding that names several dimensions counts on every card it names, as `grade.mjs` counts it, while the summary's total counts it once
  (`shared/derive.ts` `openCounts`), so the cards may add up to more than the summary **(call)**. The `C`, `I`, `M` stored in the block are the
  graded counts that produced the score and are not drawn.
- `GET rows/:id/trends` — each column's overall is the state's overall after that run, and each cell is the state's entry for that dimension at
  that point. This reverses today's rule that a carry never reaches outside the range (`server/src/rows/trends.ts`, `docs/subsystems/board.md`):
  the state remembers a measurement from any earlier run, which is what the owner asked for. A not-applicable entry is its own cell kind in
  `TrendColumn.grades`, drawn as the grid's empty cell with the reason on hover **(call)**.
- A row with no valid record stays `no-run-record` and has no state.

### Client

Layouts come from the mocks; where a mock and this text differ, `00-mock-audit.md` lists it.

- **State view** (`State.dc.html`), route `#/r/<row>`, which is where the Overview rows and the side rail's repo links now lead. `#/r/<row>` used
  to open the newest run; that view stays at `#/r/<row>/run/<run>` and the Run tab opens the newest one.
  - Summary: overall chip and score; "capped by fe-be (71 + 15) · average 87", or "average of N dimensions" when nothing caps it; the newest
    record's day and what it measured; how many runs the state is built from and their first and last day; the oldest measurement, in amber when
    stale; the open C · I · M total.
  - One card per dimension, in the skill's dimension order. Measured: name, grade chip, score, a score bar in the grade's colour, the depth pill
    and the measuring run's day, a tile with the age ("21 days", "since measured"; "today" on the day itself), a tile with "34 of 212" files
    changed, the Ledger row (bar and "88% read"), the Open row with three chips linking to the newest run's Run page (unfiltered: the Run page
    has status tabs, no dimension filter, and this spec adds none **(call)**), and the command chip
    (`/audit <dim>`), which copies the command.
  - Flags: "stale · N d" in amber, with an amber ring on the grade chip and an amber age tile, when the age is over the Stale after setting;
    otherwise "caps overall at N" on the dimension named by `heldBy`. One flag per card, stale first, as the mock draws it.
  - Null values: `changedSince` null reads "–" over "files changed"; `inScope` null drops the "of N"; `readShare` null reads "no coverage ledger"
    in the Ledger row, the Run page's existing wording.
  - Not applicable: the dashed, crossed-out slot with "not measured" and the reason, no command.
  - Requested by nobody yet (absent from the state): a dashed slot without the cross, "not measured yet", and the command chip **(call)**. The mock
    has no such card.
  - Measurements: the newest five records, each row linking to its Run page, and "All runs ›" to Trends.
- **Overview** (`Main.dc.html`): the grid lists states. A dimension cell older than Stale after gets the amber ring; a row shows "N stale" or "all
  stale" where it used to show one "stale" pill for the newest run. The "Stale dimensions" KPI counts measured dimensions over the threshold across
  all repos. The `worst` sort orders by the state's overall.
- **Run view** (`Run.dc.html`): the State / Run / Trends tabs. Under the overall fact, a run that did not measure every state dimension adds one
  line, "state after this run: B 86", linking to State **(call)**.
- **Trends** (`Trends.dc.html`): the overall row is the state's; the legend says so.
- **Side rail**: each repo's chip is its state's overall grade.
- The Stale after setting keeps its values and default; its meaning becomes per dimension.

## Left to the builder

- Type and component names, file layout under `client/src/views/State/`, and how the summary types are split.
- The command for a scoped registry entry: read SKILL.md's invocation grammar and include the scope if one is needed.
- Whether the server caches a row's state between requests beyond what the record reader already does.

## Docs that change

`docs/subsystems/run-json.md` (the `state` block), `docs/subsystems/audit-skill.md` (the pipeline table and the state module),
`docs/subsystems/board.md` (the state on rows, the new endpoint and view), `docs/overview.md` if its doc map or flow names the run as the picture,
and `docs/design/mockups/00-mock-audit.md`. Re-baseline with `/docs-sync` at the end.

## Plan notes

The implementation plan specifies behaviour and exact test cases, not code. Every task that draws a view cites its mock file under
`docs/design/mockups/`, and the last task is `/ui-verify` against those mocks. The plan ends with the tests-sync stamp commit the repo's CLAUDE.md
requires.
