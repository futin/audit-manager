# Health score: a 0–100 grade that shows progress — design

Status: implemented, 2026-11-30 (scale, formula, overall rule and the Trends mock picked by the user). Branch `docs/health-score-spec`.

Mocks: [`docs/design/mockups/`](../../design/mockups/) — Main, Run and Trends carry this spec's changes. Read
[`00-mock-audit.md`](../../design/mockups/00-mock-audit.md) first; it lists every place a spec overrides a mock.

## Intent

After the legacy import, ixray's Trends page shows overall **F** on all four deep audits, and most dimensions F as well. In the same four runs 188
findings were resolved. The work is invisible because of how a grade is made:

- The ladder has five steps and a floor. F is "anything past 12 points", so 13 points and 130 points are the same letter, and a repo can halve its
  backlog without the letter moving.
- The imported reports were graded with the pre-density rule (`10·C + 3·I + 1·M`), where 13 Minors alone are an F and 89 Minors outweigh two
  Criticals.
- The overall grade is the worst dimension (one letter better when it stands alone), so one bad area keeps the whole repo on F.

The user's words: "You could stay F for 2 months, and user feels like he's not moving at all. And having 89 minor or trivial is not the same as 2
critical ones." They asked for a scale that moves slowly towards A as work lands.

This spec replaces the ladder with a **health score from 0 to 100** per dimension and overall, keeps a letter beside it (now six: A B C D E F), and
shows the per-run flow of findings on the Trends page.

## Goals

- Every dimension that ran has an integer score 0–100; the letter is read off the score. Fixing a Critical raises the score whenever it is 11 or
  more, and fixing an Important whenever it is 19 or more, whatever the Minor term (below those, two neighbouring counts can round to the same integer — e.g. 20 and 21
  Important both score 14).
- The score has no floor: there is no letter-style bottom step where a dimension sits for runs on end; past the points above it keeps moving with
  every few fixes.
- A Critical weighs far more than any realistic pile of Minors; Minors count relative to repo size, as they do today.
- Overall reflects the whole repo, not only its worst dimension, without letting a clean average hide a bad one.
- One rule, in the skill. The markdown report, the run record and the board all show the same score and letter for a run.
- History is comparable: the board shows runs recorded before this change under the same rule.
- Trends shows, per run, how many findings came in and how many were resolved.

## Non-goals

- Coverage % and a new-code vs. old-backlog split (the next spec; the "changed files only" audit run belongs there too).
- The severity rubric and anything in `skills/audit/references/dimensions.md`. What makes a finding Critical, Important or Minor does not change.
- `+` / `−` letters. The number carries the fine movement; the user accepted this when approving the design.
- Rewriting anything in an audited repo: old markdown reports and old run records stay byte-for-byte as they are.

## Anti-goals

- **A good grade over an open Critical.** A repo with one open Critical in a dimension that ran must not read better than C overall (see the cap).
  A Critical carried from a dimension that did not run (`carried-not-run`) is not graded, as today, so it does not hold the overall down.
- **Two rules.** The board must not carry its own copy of the formula; if the skill's rule changes, the board follows without an edit for every
  record that has no score. A record that has scores keeps them: it is shown as recorded, matching its markdown report, whatever the rule is now.
- **A score that reads as a regression signal.** A drop usually means the audit found more, not that the code got worse; the page must not suggest
  otherwise (no red "down" styling on the score itself: score numbers and grade cells take no colour beyond the letter chip). Overview's change
  text keeps phase 1's colours — green `↑`, red `↓`, muted `=` — as the mock draws it: it is the one place that compares two runs.

## Constraints

- `skills/audit/` stays zero-dependency Node ESM; the board reaches it through the existing skill bridge (`server/src/skill/skill.ts`), which
  already loads `runjson.mjs`, `census.mjs` and `register.mjs`.
- Run records stay schema 1: the change is additive, so records written before it keep validating and the board keeps reading them.
- The board never writes into an audited repo.

## Approaches

1. **Counts beside the letter** (`F 0 · 3 · 12`). Mocked first. Rejected by the user: the letter is still a wall, and three numbers are hard to read
   as "better or worse".
2. **More letters only** (A–F with E, each with ±, 18 steps). Simple, but any letter scale has a lowest step, and a bad dimension sits on it for
   several runs.
3. **Score 0–100 with a letter derived from it** — picked. The number never bottoms out, the letter stays for a glance.

Where the rule lives: in `skills/audit/grade.mjs`, used by the board through the skill bridge — picked over a board-only derivation in
`shared/derive.ts`, because a board-only score would disagree with the letter the report prints for every future run.

## The rule

Counted findings are unchanged: per dimension, status `new`, `still-open` and `carried-unchanged`; a finding with two dimensions counts in each.

**Dimension score**

    penalty = 10·Critical + 3·Important + Minors per 10 KLOC
    score   = round(100 / (1 + penalty / 10))     computed as 1000 / (10 + penalty), half rounds up (62.5 → 63)

- "Minors per 10 KLOC" is `Minor × 10000 / loc`, with the same denominator as today: census `loc.source`, and `loc.docs` for `docs`.
- No denominator (missing or 0): the Minor term is 0 and the dimension's note says `severity only: no denominator`, as today.
- A dimension that ran and found nothing scores 100.
- The constants — the weights `10` and `3`, the `10` in the divisor, the cap's `15` and the band edges below — are named exports, like
  `DENSITY_THRESHOLDS` today, which they replace.

**Letter**

| A | B | C | D | E | F |
|---|---|---|---|---|---|
| 90–100 | 75–89 | 60–74 | 45–59 | 30–44 | 0–29 |

**Overall**

    overall = min( round(mean of the scores of the dimensions that ran), lowest of those scores + 15 )

One dimension ran: its own score. Nothing ran: no score, no letter. The one-letter bump is gone. The cap decided the result only when lowest + 15 is
strictly below the rounded mean; then the run records which dimension held it (the lowest; on a tie, the first in dimension order).

**Anchor values** (these are the test cases; `loc` 100,000 unless stated, Minors 0 unless stated)

| Open in the dimension | penalty | score | letter |
|---|---|---|---|
| nothing | 0 | 100 | A |
| 10 Minors | 1 | 91 | A |
| 12 Minors | 1.2 | 89 | B |
| 1 Important | 3 | 77 | B |
| 2 Important | 6 | 63 | C |
| 3 Important | 9 | 53 | D |
| 1 Critical | 10 | 50 | D |
| 4 Important | 12 | 45 | D |
| 1 Critical + 1 Important | 13 | 43 | E |
| 5 Important | 15 | 40 | E |
| 2 Critical | 20 | 33 | E |
| 3 Critical | 30 | 25 | F |
| 10 Critical | 100 | 9 | F |
| 89 Minors, `loc` 80,000 | 11.125 | 47 | D |
| 2 Critical, `loc` 80,000 | 20 | 33 | E |
| 5 Minors, no `loc` | 0 | 100 | A, note `severity only: no denominator` |

The last-but-two pair is the user's own example: 89 Minors (47) now read better than 2 Criticals (33).

Overall cases:

| Dimension scores | mean | cap | overall |
|---|---|---|---|
| 100, 100, 100, 100, 100, 100, 100, 50 | 94 | 65 | 65 C, held by the 50 |
| 49, 91, 52, 52, 52, 79, 37, 99 (ixray 27 Nov) | 64 | 52 | 52 D, held by the 37 |
| 77, 63 | 70 | 78 | 70 C, not capped |
| 100, 70 | 85 | 85 | 85 B, not capped (equal is not capped) |
| 40 (single dimension) | 40 | — | 40 E |

The first row is the anti-goal: seven clean dimensions and one open Critical cannot read better than C.

## What changes in the skill

- **`grade.mjs`** computes the rule above. `grades.json` gains, per dimension, `score`; and `overallScore` plus, when the cap applied, the name of
  the dimension that held it as `heldBy`; `bump` is no longer written. `grade` and `overall` keep their names and now may be `E`. The ladder
  functions it replaces (`severityGrade`, `densityGrade`, `overallGrade`'s bump) go; `legacy-chain.mjs` and `runjson.mjs` import only
  `countSeverities`, which stays, and `render-report.mjs` has its own `LADDER`, used only by the bump sentence, which goes with it. The header
  comment of `grade.mjs`, `docs/PLAN.md` where it describes the ladder, and `docs/subsystems/run-json.md`'s `overall` / `grade` rows are brought in line.
- **`runjson.mjs` / `docs/subsystems/run-json.md`**, additive within schema 1: `dimensions[dim].score` (integer), `overall.score` (integer or null) and
  `overall.heldBy` (dimension name, only when the cap applied). `overall.bump` stays in the shape and is `false` on every record written from now
  on. `validateRun` (which checks no letters today, so `E` needs no change) accepts records with and without the new fields, and rejects a
  `score` that is not an integer 0–100; `overall.score` may also be null.
- **`render-report.mjs`**: the report card's grade cell reads `B 77`; the overall line reads `**Overall: D 52.**` and, when capped, says so in
  plain words. Capped: `**Overall: D 52.** The average is 64; the overall is held to 15 points above the weakest dimension, bugs (37).`
  The bump sentence goes.
- **`SKILL.md` §5** is rewritten to state this rule, the anchor examples and "never grade by hand". Any other place in `SKILL.md` that names the
  five-letter ladder, the bump or "there is no E" is brought in line.
- **Legacy import** (`legacy-parse.mjs`, `legacy-chain.mjs`) keeps recording the letter the old report printed. It reads only reports that have no
  run record, so it never meets a new-format report.

## What changes on the board

**One source for scores.** The server loads `grade.mjs` through the skill bridge. For every run it serves, each dimension and the overall carry
`score` and `grade`:

- A record is shown as recorded when the `score` key is present on `overall` (null allowed, for a run where nothing ran) and on every dimension
  that ran. A record with any of those keys missing is regraded whole.
- In a regrade, a dimension in `dims.run` with no recorded `C` / `I` / `M` gets no score and no letter (shown as `–`) and is left out of the mean
  and the cap.
- A record that has none (anything imported, anything written before this change) is **regraded** by the server from its recorded `C` / `I` / `M`
  and census `loc`, with the skill's functions. The denominator is `loc.source` (`loc.docs` for `docs`) when it is a number above 0. Only an
  imported record (one with `imported`, see `docs/subsystems/run-json.md`) falls back to `loc.total`, because that is all an imported record has; any other
  record without the field gets no denominator, so its Minor term is 0, as the rule says. `loc.total` counts every line, so an imported record's
  Minor term comes out low — a little for code dimensions, about four times low for `docs`, whose own count is a fraction of the repo — accepted,
  and the reason the response marks them. Regraded dimensions carry no note.
- A regraded run is marked as such in the API response and carries the letter its record stored (`printed`), so the page can say what the report
  shows.

**Trends** (mock: `docs/design/mockups/Trends.dc.html`):

- *Grades across runs*: each cell is the letter chip with the score beside it; the pane's subtitle reads `health score 0–100 · A 90+ · B 75+ · C 60+ · D 45+ · E 30+ · F below 30 · outlined = not run that time, last score
  carried`. A carried cell keeps its
  outlined chip and shows the carried score in muted ink. Under the table, when any column is regraded: one muted line saying how many runs were
  regraded with the current rule and that their reports print the older letter: `3 of 5 runs regraded with the current rule · their markdown
  reports still print the older letter`; for one run, `1 of 5 runs regraded with the current rule · its markdown report still prints the older
  letter`.
- *Open findings per run*: under each bar's date, that run's `+N` (findings with status `new`) and `−N` (status `resolved`). In the pane header,
  right-aligned, the totals for the columns shown: found (sum of `+`), resolved (sum of `−`), open now (the newest bar's total). The legend's
  last item explains the pair; the old "newest run: +new · −resolved · refuted" line is removed (the refuted count leaves Trends; it stays on Run,
  and `TrendsResponse.newest` goes if nothing else reads it), and the chart's text summary for screen readers
  gains the two numbers per run.
- `+` is drawn in the Critical red and `−` in the green already used for good grades; the score itself has no up/down colour.

**Run** (mock: `docs/design/mockups/Run.dc.html`):

- The overall fact reads `Overall B 78` beside the big letter chip. The line under it is, in this order of precedence: `regraded — report printed F`
  for a regraded run (with the letter its record stored; when the record stored no letter, the line is left out); `held by fe-be (63)` when the cap decided the overall; otherwise nothing. A regraded run
  that is also capped shows the regraded line and puts the held-by text in the chip's tooltip. The "one-letter bump applied" text is gone: no run
  shown under this rule has a bump.
- Each dimension card shows the letter chip, the score in bold, then the name. A skipped dimension keeps its dash and has no score.

**Other views** (mock: `docs/design/mockups/Main.dc.html` for Overview; the side rail is in every board):

- *Overview*: the big overall chip gets its score beside it; per-dimension chips stay letter-only. The change text compares scores
  (`↑ E 44 → D 52`, `↓ C 65 → E 44`, `= D 52`), so movement inside one letter shows. Sort "worst first" orders by overall score, lowest first, rows
  without a score last; ties as today. When a side has no score the change text shows `–` for it, as today. `gradeIndex` / `GRADE_ORDER` go once
  nothing calls them.
- *Side rail*: letter only, as today.
- *E* gets its own chip colour between D and F (mock: D's amber tint with F's red ink), defined once beside the other chip classes in `client/src/styles.css`, on the theme's tokens so it holds in every theme, and the
  four copies of the letter-to-class map (`client/src/components/SideRail.tsx`, `client/src/views/Overview/GradeGrid.tsx`,
  `client/src/views/Run/ReportCards.tsx`, `client/src/views/Trends/GradeMatrix.tsx`) collapse into one shared place.

## Tests

Skill (`node --test`): every row of the two anchor tables, exactly; the band edges (29/30, 44/45, 59/60, 74/75, 89/90); `docs` using `loc.docs`;
a multi-dimension finding counting in each; `carried-not-run` not counted; `validateRun` on a record with scores, without scores, with `E`, and with a
bad score; the rendered report card and both overall sentences (capped and not).

Board (Jest): a record with scores is served as recorded and unmarked; a record without is regraded, marked, and carries `printed`; a record with `overall.score: null` and nothing run is not regraded; a
ran dimension with no recorded counts comes out with no score and stays out of the mean; the three
denominator fallbacks (`loc.source` / `loc.docs`; `loc.total` on an imported record; none on a native record without `loc.source`); Trends columns
carry per-run new and resolved counts, and the header's found = the sum of the `+` counts, resolved = the sum of the `−` counts, open now = the
newest shown bar's total (the three need not reconcile: the range may start mid-history and carried findings stay open); Overview's change text and worst-first sort on
scores; the Run overall fact in its four states (plain, capped, regraded, regraded and capped) and a dimension card with and without a score.

Check against real data, as the plan's last step before `/ui-verify`: ixray's four imported runs must come out overall E, C, E, D (42, 65, 44, 52),
and no run of ixray, lookout or claude-agents-dashboard may fail to load.

## Left to the builder

- Function names and file split inside `grade.mjs`; where the shared letter-to-class map lives.
- The exact field names for "regraded" and "printed" in the API types.
- Whether totals are computed on the server or the client.

## After merge

The plugin holds the skill: push, then `pnpm run plugin:sync`, or `/audit` keeps grading with the old ladder. The next spec (coverage % and the
new-code split) builds on this one's score.
