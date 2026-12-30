# Finding counts that say what happened — design

Status: written 2026-12-30, waiting for the user's approval. Two changes to how `/audit` counts: a new finding says whether its code is new or old, and one
stale coverage stamp is one finding. *Decided* marks the user's picks; *my call* marks everything settled while writing.

## Why

The user asked why audits keep finding many issues (sometimes 100+) after spec review, plan review, code review, `/ui-verify` and the backlog reviewer. Five
multi-dimension audits of this repo (12-10, 12-17-2, 12-18, 12-23, 12-26) were traced to answer it. They reported 576 "new" findings:

| Part | Count | What it is |
|---|---|---|
| filed by a script | 226 | mostly one cause filed once per file: on 12-23, one changed tests plan became 212 findings |
| auditor, line older than the prior audit | 248 | code that was already there and was only noticed now |
| auditor, line written since the prior audit | 98 | what the work between two audits brought in |
| auditor, not traceable | 4 | its line could not be looked up at the audited commit |

"Prior audit" here is the report before it. Against the baseline this design uses, the last audit of the finding's own dimension, the same 350 auditor findings are
77 introduced, 271 older and 2 not datable. So about one in seven was something recent work introduced, and the report cannot show it: `new` only means "not in the
prior record".

## Goals

1. Each new auditor finding says whether the cited line was written **since the last audit of its dimension** or is **older**, and the report, the Run page and
   Trends show the two apart.
2. All source files without a current coverage measurement are **one** finding that says how many files it stands for.
3. No model tokens are spent on either: scripts decide both.

## Non-goals

- No audit on pull requests (the user set this aside), and no change to when audits run.
- No change to what auditors look for, their line cap or `references/dimensions.md`.
- No change to the score formula, its weights or the letter bands.
- Old records are not rewritten or split after the fact.
- Docs findings stay one per doc. *My call:* each planned doc has its own stamp, so "one per stamp" is already true there.

## Anti-goal

**A stale stamp must never raise a grade.** If collapsing 212 findings into one turned a tests score of 10 into 28, not measuring would pay. The score is the
same before and after this change for the same census.

## Approaches

**Stale grade.** *Decided: keep the grade as it is.*

| | Trade-off |
|---|---|
| **One finding, score still weighs every file** (picked) | the count is honest and the grade unchanged; a single Minor beside a low score needs a visible "212 files" |
| One finding that weighs as one Minor | simplest; the 12-23 tests score goes 10 → 28 with nothing fixed |
| One Important finding | 10 → 26; same problem, smaller |

**New or older.** *Decided: look up when the cited line was written.*

| | Trade-off |
|---|---|
| **Date the line with git** (picked) | no tokens, same answer every time; dates the line, not the defect: a new change that breaks an old line counts as older |
| Have the auditor judge it | could see a new change breaking old code; costs tokens and varies between runs |
| Compare with the prior record only | what happens today |

*My call on the how:* the picked option was worded as `git blame`. One `git diff` between the two commits answers the same question for every finding at once.
Checked against `git blame -w` on the 350 auditor findings of the five audits, once per finding and dimension: 83 on the new side by both, 270 on the old side by
both, 4 that blame could not look up, no disagreement. It also needs no common history, so a squash-merged audit branch still works.

## Design

### 1. Origin of a new finding

A finding in the run record gets an optional field `origin`: `introduced` or `older`.

- **Who gets one:** findings with status `new` and no `key`. A script-filed finding never has one, and neither does any other status. A finding that is
  `still-open` in the next run therefore drops it; `firstSeen` already says when it was found.
- **Baseline:** the commit of the last run that **measured the finding's dimension**, not the prior report, because many runs cover only one dimension. It is
  `state.dims[dim].commit` of the state before this run, which `runjson.mjs` already works out from the sibling records.
- **Rule:** compare the baseline with the audited work tree, ignoring whitespace-only changes and following renames.
  1. The file is in the comparison: `introduced` when the cited line is inside an added or changed range, else `older`.
  2. The file is not in it but exists at the baseline: `older`.
  3. The file is not in it, does not exist at the baseline and is on disk (untracked): `introduced`.
  4. No line: `introduced` when the whole file is new (added, or rule 3), `older` under rule 2, left out when the file is changed or renamed.
- **Which checkout:** the one that was audited, `manifest.repo`. `run.repo` names the main checkout even when a linked worktree was audited; that is safe for
  `changedSinceOf`, which compares two commits, and wrong here.
- **Two dimensions** (`["db", "bugs"]`): `older` when the line is old against any of the dimensions' baselines, since an audit then had the chance to see it;
  `introduced` when it is new against every known one; left out when one of them could not be compared and no other says `older`.
- **Left out** (not guessed) when: the dimension was never measured before, rule 4 says so, the file is neither in the comparison nor at the baseline nor on
  disk, there is no git, the baseline is not a commit id or not in this clone, or git fails or times out. A missing origin never blocks the record.

Git safety, because the checkout is untrusted: the calls go through `gitSafe`, the baseline must pass `isCommitId`, and the diff prints a patch, so it passes
`--no-textconv --no-ext-diff`, plus `--ignore-submodules=dirty` and `--submodule=short` so git never works inside a submodule. The new arguments are checked
against every key and hook named in the header of `skills/audit/git.mjs`, and covered in `git-hardening.test.mjs`, before they ship. The output must not depend
on the repo's or the user's diff config: prefixes, colour, context, inter-hunk context, rename detection and its limit, the diff algorithm and the file order
(`diff.orderFile` naming a missing file makes git fail) are fixed on the command line, and `--text` keeps a file marked binary from losing its hunks. Hunks are read by their line counts, so
an added line whose text looks like a file header is not taken for one; quoted paths and pure renames are handled.

### 2. One finding for coverage that is not current

`census-findings.mjs` files one Minor with key **`tests-stamp`** for all plan sources whose coverage state is neither `covered` nor `below`: `stale`, `unmeasured`,
and any state or reason the script does not know, so a newer checker can never raise the score.
*My call:* the reasons are not split into several findings, because the snapshot is one stamp and one measure clears them all. `below` rows stay one finding
per file under `tests-sync:<path>`: each is a real gap in one file.

| Field | Value |
|---|---|
| `file`, `line` | the tests plan, 1: it exists in every case, the snapshot may not. Relative to the audited folder like every `file`: `.tests-sync/plan.json`, or `../../.tests-sync/plan.json` for an audit of `packages/a` |
| `claim` | the count, then each reason with its own count, largest first: `147 source files have no current coverage: tests or runner config changed since 1a2b3c4 (129), changed since it was measured (16), added since (2)` |
| `evidence` | `tests-sync: ` and, joined by `; `, what applies of: `stamp <sha>`, `fresh measure at <sha>` or `no snapshot`; `inputs changed: <first five> (+n more)`; `suites failed: <names>`; `snapshot unreadable — <error>` |
| `fix` | `Run /tests-sync to measure and stamp again.` |
| `cited` | the files it stands for |
| `standsFor` | how many files that is (new optional field) |

The reason phrases, in the order that breaks a tie between equal counts. One file reads `1 source file has no current coverage: …`; a single reason still carries
its count. Without a measured commit, `since <sha>` reads `since the last measure`.

| State and reason | Phrase |
|---|---|
| `stale`, inputs | `tests or runner config changed since <sha>` |
| `stale`, source | `changed since it was measured` |
| `unmeasured`, plan changed | `tests plan changed since <sha>` |
| `unmeasured`, new | `added since`; in a fresh measure `not in the fresh measure` |
| `unmeasured`, suites failed | `a suite failed when it was measured` |
| `unmeasured`, no snapshot | `never measured` |
| `unmeasured`, snapshot unreadable | `the snapshot cannot be read` |
| anything else | `reported <state> by tests-sync` |

**Score.** The Minor weighs `standsFor` files instead of one. `dimensions[dim].M` counts findings, so it is 1; a new optional `dimensions[dim].minorsWeighed`
holds the number the score used for all of the dimension's Minors, written only when it differs from `M`: 73 Minors, one of which stands for 212 files, weigh 284.
The score can then be recomputed from the record alone; `regradeRun`, which scores only records that carry no scores, uses it when it is there. The state entry copies it. `deps-behind` keeps weighing as one Minor. Every carried outcome of it, whatever made the coverage
unavailable (no tests section, a census error, a plan that cannot be read) or left the dimension out, keeps `standsFor` and `cited`, and its weight where the
status is graded; otherwise breaking the plan file would raise the grade.

**A known gap whose file then goes stale.** A file can have an open `below` finding when the stamp goes out of date. Today the same key turns into a stale
finding and back, so the gap keeps its id. To keep that, such a prior stays open as `carried-unchanged`, with the verification text
`not re-checked — coverage is not current`. Its file is left out of `cited` and `standsFor`, so no file weighs twice. A prior is a gap when its evidence is the
one a `below` row writes (uncovered ranges, or never loaded); that check lives beside the code that writes the text. When every such file has its own gap
finding, `tests-stamp` is not filed.

**First run on a repo with old per-file stale findings.** `tests-stamp` takes over the id and `firstSeen` of the oldest of them (equal `firstSeen`: the first in
the prior record) and is `still-open`; the rest are `resolved` with the existing text `tests-sync: duplicate of <id>`. That run shows a one-time jump in *resolved* (211 for the 12-23 case). Accepted; no
special case in Trends. A gap that had already turned stale under the old scheme carries the stale evidence, so it folds in too and loses its id once.

**When it clears.** Once every file is measured, `tests-stamp` is `resolved` with `tests-sync: every source file measured`; when it is not filed only because
each remaining file has its own gap finding, the text is `tests-sync: remaining files have their own findings`. Files that turn out below the
threshold are then `new` findings of their own. With the plan gone, the existing `tests-sync plan removed` applies.

**`/tests-sync fix` and `/improve`.**

- The worklist's default mode collects paths from `file` and `cited`. For `tests-stamp` it takes `cited` only, or the plan file would be listed as work and use
  up a `--limit` slot.
- `worklist --findings` does not change: it takes `tests-sync:<path>` keys, and the round does not pass it `tests-stamp`.
- An `/improve` tests round has nothing to write for it. When its audit used the fresh measure, the finding means a failed suite, and the round already skips
  every tests finding then (`suite red at base`). When the audit fell back to the stamp, it can stand beside a green baseline. There it is `skipped`, note
  `a stamp, not a file: the next fresh measure settles it`.

### 3. Where it shows

**The parts of `new`.** Everywhere the total is unchanged and has up to four parts: *introduced*, *in older code*, *filed by a script* (has a `key`) and *not
dated* (no `key`, no `origin`). A part of zero is not named, except introduced. The split shows only when at least one finding of the run has an origin; without one, every
surface renders as it does today.

| Part | Report | Run page | Trends tooltip |
|---|---|---|---|
| introduced | `<n> introduced since the dimension's last audit` | `<n> introduced since the last audit` | `<n> introduced` |
| older | `<n> in older code` | same | same |
| script | `<n> filed by a script` | same | same |
| not dated | `<n> not dated` | same | same |

The report has room for the exact baseline; the board's shorter wording is meant.

**Report.** Under the report card, one line when the split shows: `New: 28 — 1 introduced since the dimension's last audit, 26 in older code, 1 filed by a
script.` Critical and Important entries get an `**Origin:**` line; the Minor table gets an `Origin` column (`introduced`, `older`, `–`). The report
card's `C / I / M` cell reads `0 / 0 / 1 (weighs 212)` when `minorsWeighed` is there.

**Run page.**

```
[ New 28 ] [ Still open 40 ] [ Resolved 5 ] [ Refuted 2 ]
1 introduced since the last audit · 26 in older code · 1 filed by a script

 Minor   Retry loop swallows the abort error
         server/src/x.ts:41   bugs   new · introduced
 Minor   212 source files have no current coverage: …
         .tests-sync/plan.json:1   tests   coverage   212 files   new
```

- The line under the tabs shows on the New tab only, follows the dimension filter, and is absent when the run has no origin or the filtered tab is empty.
- The row tag reads `new · introduced` or `new · older code`; the dialog says `new in this run · introduced since the last audit` or
  `new in this run · in older code`.
- A finding with `standsFor` has a `<n> files` tag, and counts as a coverage row. Its dialog lists the first 20 cited files, then `and <n> more`.
- In the report card, the Found cell's tooltip says `1 Minor finding, weighed as 212` (`73 Minor findings, weighed as 284`) when the two differ.

**State page.** The dimension card's Open row adds `weighs 212` in muted text when the entry has `minorsWeighed`, so a low score beside one Minor explains
itself.

**Trends.** Under each bar `+28 −5` becomes `+1 +27 −5`: introduced, all other new ones (muted), resolved. The caption reads
`+introduced +other new −resolved`; the tooltip's `+28 new` becomes `+28 new (1 introduced, 26 in older code, 1 filed by a script)`. A run with no origin on any finding (every record from before this change) keeps `+28 −5`
and is never shown as "0 introduced". The `found` tile keeps the total. The server adds the four parts to each column, null in that case. "Longest open" rows
carry `standsFor` too.

### 4. Record contract

`docs/subsystems/run-json.md` gets `origin`, `standsFor`, `minorsWeighed`, the `tests-stamp` key and the new settle texts **before** the code. All three fields
are optional, so the schema stays 1 and old records stay valid. `validateRun` checks them when present: `origin` is one of the two words and only on a `new`
finding without a key; `standsFor` and `minorsWeighed` are whole numbers of at least 1. New settle texts keep the `tests-sync` or `not re-checked` prefix,
which the board reads to name the source. Every reader that takes a dimension from a key (`dimOfKey`) learns `tests-stamp`; today an unknown key means docs.

## What the user will notice

On the first tests audit after this lands, open Minors drop sharply (212 → 1 on a repo like 12-23) while the score does not move. That is the counting change,
not work done; the release note says so.

## Mocks and docs

- Boards edited in place on the canvas, then mirrored to `docs/design/mockups/` and re-rendered: `Run`, `RunFinding`, `State`, `Trends`. `00-mock-audit.md` gets
  rows tagged `finding-counts` for anything the boards do not draw (old records without a split, not-dated findings).
- `docs/subsystems/run-json.md` as above; `skills/audit/SKILL.md` (the script-filed findings and the `census` route), `skills/tests-sync/SKILL.md` (the
  default worklist) and the tests section of `skills/improve/references/specialists.md`.

## Tests

- **Origin:** line in an added range; line outside it; whitespace-only change; renamed file, with and without edits; new tracked file; untracked file;
  uncommitted edit; path with a space and one git quotes; an added line starting `++ `; two dimensions with baselines that disagree; no baseline; baseline not a
  commit id; baseline missing from the clone; no line; same commit audited twice (everything `older`); a scoped audit of a subfolder; an audit run in a linked
  worktree; a cited file that is nowhere; a file marked binary; hostile `diff.*` config (a missing order file included) and textconv, which must run nothing and change no answer.
- **Grouping:** every reason alone, an unknown state, and the three-reason mix from 12-11; fresh measure with a failed suite; only `below` rows (no `tests-stamp`); a gap prior
  going stale and coming back with the same id; every stale file holding a gap prior; old per-file priors folding into one; clearing; plan removed; plan
  unreadable; tests dimension not run; `file` in a scoped audit.
- **Score:** for the same census, the dimension and overall scores equal those of the per-file findings, for the 12-23 and 12-11 shapes, the gap-prior case, an
  unknown state, and a finding carried over an unreadable plan and over a census error. This test guards the anti-goal.
- **Record, report and readers:** validation of each new field; the report line, column and cell; an old record rendering as today; `regradeRun` with and
  without `minorsWeighed`; the default worklist lists the cited files and not the plan.
- **Board:** row tags, dialog, the count line under a dimension filter, the 20-file cut, Trends with and without a split, a run with all four parts, the State
  row. Then `/ui-verify` against the four boards.

## Known limits

- It dates the line, not the defect. Documentation drift and a new caller misusing an old function read as `older`.
- An auditor may cite a function's first line when the fault is a new line further down; that reads as `older` too.
- Code moved to another file or re-wrapped reads as `introduced`, although the defect may be old. So the number is a good guide, not an exact count.
- The comparison reads the work tree when the record is built. An edit made while the audit runs can shift a cited line.

## Left to the builder

Module and function names, where the diff reader lives (it must be importable without the record builder), exact styling within the existing tokens, and how
the claim's count is settled between the script's *file* and *merge* steps, given that only *merge* knows the priors.
