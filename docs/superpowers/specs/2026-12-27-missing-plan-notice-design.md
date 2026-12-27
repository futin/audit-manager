# Missing plan notice — design

## Why

`/improve tests` measures coverage and writes tests for under-covered files only when the repo has a tests-sync plan. Without one it still fixes audit findings,
and nothing on the board says coverage was left out. backlog-manager ran a whole loop that way on 2026-12-27 (E 44 → C 72, seven PRs, coverage never
measured), and four of the five registered repos have no plan. `/improve docs` has the same gap without a docs-sync plan. The setup is once per repo and needs a
person to confirm the plan, so the board's job is to make the missing step visible and hand over the command.

## Goals

- A repo without a plan shows it on the State view without a click.
- Someone about to start Improve sees what the run will leave out, and can copy the setup command.
- The notice goes away by itself once the plan file is there.

**Non-goals:** starting the setup from the board, checking that a plan is valid, showing coverage numbers, any change to `/improve` or the skills.

**Anti-goal:** blocking a run. Improve without a plan is still useful.

## Approaches

1. **Card line and Run dialog note — picked.** Smallest change; seen both when browsing and when starting a run.
2. **Card line, Improve disabled until the plan exists.** Impossible to miss, but takes away a useful run.
3. **Card line and a "Set up" button that launches the session.** Most convenient, but a new launch type for a step done once per repo.

## Design

### Server

`StateView.state` gains `plans: { tests: boolean | null; docs: boolean | null }`, read on each `GET /api/rows/:id/state`:

| Dimension | File, under the registry entry's `path` | Setup command |
|---|---|---|
| `tests` | `.tests-sync/plan.json` | `/tests-sync` |
| `docs` | `docs/.docs-sync.yml` | `/docs-sync` |

`true`: a file is there. `false`: nothing is there (`isAbsent`). `null`: it could not be read for another reason, and the client then says nothing. A scoped entry
checks the same `path`, since both plans live at the git root. The check reads the checkout as it stands, as the board already does for `audits/`: a plan on an
unmerged branch that is checked out counts as present. The projects tree stays mounted read-only.

### Card

On the `tests` and `docs` cards, when the plan is `false`, one amber line:

- tests: `coverage not measured · no tests-sync plan`
- docs: `docs not tracked · no docs-sync plan`

It sits under the `provisional` line, or in that place when there is none. A card nobody has measured yet shows it too, since the first run is the one it matters
for. A not-applicable card does not. Hover text: `Set up once: run /tests-sync in this repo` (or `/docs-sync`).

### Run dialog

On the Improve tab, when the picked dimension's plan is `false`, a neutral `Note` with a copy button for the command:

- tests: "No tests-sync plan in this repo. This run fixes audit findings only: it does not measure coverage or write tests for under-covered files. Set it up once,
  then merge the plan: `/tests-sync`"
- docs: "No docs-sync plan in this repo. This run fixes audit findings only: it does not check the docs against the code they describe. Set it up once, then merge
  the plan: `/docs-sync`"

It follows the picked dimension and never disables Run. The Measure tab does not show it.

### Mocks and docs

The `State` and `StateRunModal` boards on the canvas are edited in place, mirrored to `docs/design/mockups/` and re-rendered, with rows in `00-mock-audit.md`.
`CLAUDE.md` says the board reads the registry and each repo's `audits/` folder; it gains the two plan files.

### Tests

- Server: present, absent, unreadable, and a scoped entry, for each plan.
- Card: `false` shows the line; `true` and `null` do not; the not-yet-measured card shows it; the not-applicable card does not; other dimensions never do.
- Dialog: the note follows the picked dimension, is absent on Measure, leaves Run enabled, and copies the exact command.
- `/ui-verify` against the two boards as the last step.

## Left to the builder

Where the plan paths and commands live in `shared/`, the markup of the note's copy button (reuse `useCopy`), and the class of the card line.
