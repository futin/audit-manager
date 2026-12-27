# Missing plan notice — design

## Why

`/improve tests` measures coverage and writes tests for under-covered files only when the repo has a tests-sync plan. Without one it still fixes audit findings,
and nothing on the board says coverage was left out. backlog-manager ran a whole loop that way on 2026-12-27 (E 44 → C 72, seven PRs, coverage never
measured), and four of the five registered repos have no tests-sync plan. `/improve docs` has the same gap without a docs-sync plan. The setup is once per repo
and needs a person to confirm the plan, so the board's job is to make the missing step visible and hand over the command.

## Goals

- A repo without a plan shows it on the State view without a click.
- Someone about to start Improve sees what the run will leave out, and can copy the setup command.
- The notice is gone on the next load of the State view (a reload, or the next run record) once the plan file is there; no new polling.

**Non-goals:** starting the setup from the board, checking that a plan is valid, showing coverage numbers, any change to `/improve` or the skills.

**Anti-goal:** blocking a run. Improve without a plan is still useful.

## Approaches

1. **Card line and Run dialog note — picked.** Smallest change; seen both when browsing and when starting a run.
2. **Card line, Improve disabled until the plan exists.** Impossible to miss, but takes away a useful run.
3. **Card line and a "Set up" button that launches the session.** Most convenient, but a new launch type for a step done once per repo.

## Design

### Server

`StateView.state` gains `plans: { tests: boolean | null; docs: boolean | null }`, read on each `GET /api/rows/:id/state`:

| Dimension | File, under the git root | Setup command |
|---|---|---|
| `tests` | `.tests-sync/plan.json` | `/tests-sync` |
| `docs` | `docs/.docs-sync.yml` | `/docs-sync` |

`true`: a regular file is there (`lstat`, as the report check in `rows.service.ts`; a symlink or a folder is not one, and reads as `false`). `false`: nothing is
there (`isAbsent`). `null`: it could not be read for another reason, and the client then says nothing. Both plans live at the git root, while a scoped entry's
`path` is the package folder: the root is `path` minus its trailing `/<scope>` (the rule `entryName` in `register.mjs` uses), and a scoped `path` that does not
end in its scope answers `null`. The check reads the checkout as it stands, as the board already does for `audits/`: a plan on an unmerged branch that is
checked out counts as present, and one merged on GitHub but not pulled yet counts as missing. Only a row with a state has cards, so a repo with no valid run
record shows nothing. The projects tree stays mounted read-only.

### Card

On the `tests` and `docs` cards, when the plan is `false`, one amber line:

- tests: `coverage not measured · no tests-sync plan`
- docs: `docs not tracked · no docs-sync plan`

It sits under the `provisional` line, or in that place when there is none. A card nobody has measured yet shows it too, under `not measured yet`, so the setup
can be done before the first run. A not-applicable card does not. Hover text: `Set up once: run /tests-sync in this repo` (or `/docs-sync`).

### Run dialog

On the Improve tab, when the picked dimension's plan is `false`, the dialog's ordinary amber `Note` (not the red one), with a button that copies only the setup
command:

- tests: "No tests-sync plan in this repo. This run fixes audit findings only: it does not measure coverage or write tests for under-covered files. Set it up
  once, then merge the plan: `/tests-sync`"
- docs: "No docs-sync plan in this repo. This run fixes audit findings only: it does not check the docs against the code they describe. Set it up once, then
  merge the plan: `/docs-sync`"

It follows the picked dimension and never disables Run. The Measure tab does not show it, on purpose: the card already says it, and a Measure promises no fixes.

### Mocks and docs

The `State` and `StateRunModal` boards on the canvas are edited in place, mirrored to `docs/design/mockups/` and re-rendered, with rows in `00-mock-audit.md`.
`CLAUDE.md` says the board reads the registry and each repo's `audits/` folder; it gains the two plan files.

### Tests

- Server, for each plan: present `true`, absent `false`, a folder at the path `false`, unreadable `null`; a scoped entry with the plan at the root and none
  under the package `true`; a plan added after the first answer is `true` in the next one.
- Card: `false` shows the line; `true` and `null` do not; the not-yet-measured card shows it; the not-applicable card does not; other dimensions never do.
- Dialog: the note follows the picked dimension, is absent on Measure, leaves Run enabled, and its button copies exactly `/tests-sync` or `/docs-sync`.
- `/ui-verify` against the two boards as the last step.

## Left to the builder

Where the plan paths and commands live in `shared/`, the markup of the note's copy button (reuse `useCopy`), and the class of the card line.
