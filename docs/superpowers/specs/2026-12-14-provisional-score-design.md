# Provisional score — show how much of a score was read, and gate /improve on it

Date: 2026-12-14. Status: draft, awaiting approval. Mocks: `docs/design/mockups/State.dc.html`, `Run.dc.html`, `Settings.dc.html` (renders under `html/`;
canvas version `1797268252-6527`).

## Intent

A dimension card reads **A 94** while the auditors have read only 35% of that dimension's files. The score is a penalty on the findings the auditors
filed (`skills/audit/grade.mjs`): 100 means "nothing found", not "checked and clean". Files nobody read add no penalty, so a high score on a low read share
looks certain while it is not. The user wants the board to be honest about that: a score counts as *firm* only once enough of the dimension has been read
(default 80%, configurable), and below that it is shown as *provisional*.

The same gap exists in `/improve`: `skills/improve/decide.mjs` ends a loop `reached` as soon as `score >= target`, so a loop can claim "reached 100" on a
third of the code. That gets gated too.

Measured on this repo: architecture runs hand auditors 82–142 files and record 16–35 of them as `read` (≥ half their lines, `READ_THRESHOLD` in
`skills/audit/reads.mjs`); its `readShare` sits around 0.32–0.45. The share is low because auditors skim, not because scope is small. So under this design
many scores will honestly read provisional until auditors read more — which is a separate project (see Non-goals).

## Goals

- One rule, everywhere it applies: a measured dimension is **provisional** when its `readShare` (the share of its in-scope files holding `read` coverage,
  already in each run record's `dimensions[dim].buckets.readShare` and the state entry's `readShare`) is below the **firm threshold**; otherwise **firm**.
- The board shows the read share as the dimension's main bar and marks provisional scores, per the mocks.
- The overall score is provisional when any dimension it averages is provisional.
- An `/improve` loop whose score meets its target on a provisional read ends `provisional`, never `reached`.
- The threshold is a board setting (default 80%), and `/improve` takes it as an argument (default 80%).

## Non-goals

- **Raising the auditors' read rate** (smaller shards, unread-first dispatch, a must-read rule for auditors). That is the follow-up project ("approach A"
  below) and needs its own spec, since it changes `skills/audit/references/dimensions.md`.
- Changing any score, grade, letter band or the overall formula. The number stays exactly what `grade.mjs` computes today.
- Main (Overview) and Trends views: no provisional marker in this round. *(My call: they have no mock change; the State card is where the user saw the
  problem. Overview's "worst first" sort stays on score.)*
- The `/audit` markdown report and chat output: unchanged.
- The State › Run modal: no new control; Improve passes the Settings threshold silently.

## Anti-goals

- A number that is a guess. Extrapolating findings to unread files, or capping the letter, would move scores with no code change — rejected.
- Making "read" easier to reach by counting skimmed (`listed`) files — it would hit 80% by loosening the meaning, defeating the point.
- A provisional loop that keeps spending rounds trying to raise read share on its own: the loop stops; the user decides what to do next.

## Constraints

- `skills/` stays zero-dependency Node ESM; nothing under `skills/` imports app code.
- `skills/audit/references/dimensions.md` is untouched (it is the auditors' contract).
- Cross-process formats change only through their docs first: `docs/subsystems/improve-json.md` (loop.json, round.json, outcomes). `run.json` and
  `coverage.json` do not change — the read share is already recorded.
- The board never writes into an audited repo; the threshold lives in the board's own `~/.audit-manager/settings.json`.
- A measurement whose `readShare` is null (a dimension with census unavailable, records from before the ledger, or a ledgered dimension with no in-scope
  files; a quick-tier run still records a share, `skills/audit/record.mjs`) is treated as **provisional** with the reason "no coverage ledger" — unknown is not firm. *(My call.)*

## Approaches considered

| | What | Trade-off | Verdict |
|---|---|---|---|
| **A** | Gate + coverage push: below threshold, the loop keeps going and next rounds hand auditors unread files first, in smaller batches, with a must-read rule | Raises coverage for real; biggest change, more tokens per round, changes the auditors' contract (spec on `dimensions.md`) | **Later**, as its own project |
| **B** | Gate stops as "provisional": board marks scores under threshold; `/improve` ends `provisional` instead of `reached` | Cheap, honest, no auditor change; given today's read rates most loops end provisional — which is the truth | **Picked** |
| **C** | Count `listed` (skimmed) files as scanned | Reaches 80% by redefining "scanned" | Dropped |

The user picked **B now, A later**, and "display + `/improve` gate" over display-only or changing the number. For the look, of three mocked variants
(chip, muted grade, coverage in the score bar) the user picked **coverage in the score bar**.

## Design

### The rule

`isProvisional(readShare, firmPct)`: true when `readShare` is null, or `Math.round(readShare * 1000) < firmPct * 10`. `readShare` is 0–1 with three
decimals, so the compare runs in integer per-mille: a plain `readShare * 100 < firmPct` misfires in floating point (0.29 · 100 is 28.999…, so 0.29 at 29
would read provisional). No rounding to whole percent: 0.799 at 80 is provisional. The overall is provisional when at least one measured dimension of the state is.

One implementation for the board (in `shared/`, used by the client), one for the skill side (in `skills/improve/`, zero-dep) — the two worlds may not
share code. Both are tested against the same table of cases (below).

### Settings

- New board setting `firmReadPct`, allowed values `[60, 70, 80, 90, 100]`, default `80`, in `shared/settings.ts` (`BOARD_SETTING_VALUES` /
  `DEFAULT_BOARD_SETTINGS`); validated by `server/src/settings/settings.service.ts` like the others (a missing or invalid field reads as the default).
  *(Values: my call; no "off" — the point is honesty.)*
- Settings view, Board pane: a row **Score is firm at** with the sub-line "a dimension with fewer files read shows its score *provisional*, and an Improve
  loop cannot end reached" and a chip control reading `80% read` — see `Settings.dc.html`, the row after "Stale after".

### State view — dimension card (`State.dc.html`)

- The score row gains, after the score, a muted `on N% of files`; with a null share it reads `no coverage ledger`. **N, everywhere a read percentage is
  shown** (this card, its hover, the Run Ledger cell, the loop reason), is floored, not rounded: `Math.floor(Math.round(readShare * 1000) / 10)`, so a
  provisional 0.795–0.799 shows `79%`, never `80%` beside `firm at 80% read`.
- The **score bar is replaced by the read-share bar**: solid in the grade's colour for the read share, hatched for the rest, a dark tick at the firm
  threshold (the Settings value, not a fixed 80). Its hover: `N% of T files read; the score counts findings in read files only`, plus
  ` — provisional until 80% are read` when provisional (T = the entry's `inScope`).
- When provisional, a line under the bar: `provisional` (amber ink) `· firm at 80% read`.
- The separate **Ledger row is removed** (the bar now carries it). The `Ledger` component's `line` layout loses its last user; the builder removes it or
  keeps `cell` only.
- Legend (Dimensions header): a new item, a small read-share bar with its tick, "files read · tick: score firm at 80%".
- **Overall** (summary pane): an amber `provisional` pill after `Overall A 92` when any dimension is provisional; the sub-line appends
  ` · K under 80% read`; the pill's hover: `K of M dimensions are under 80% read: their scores, and so this one, count findings in read files only` (`is`, `its score` and
  `counts` when K is 1).

### Run view — report card (`Run.dc.html`)

- Ledger column: the bar gets the threshold tick; when this run's share for the dimension is provisional, `provisional ·` (amber) precedes the `N%`, and
  the hover adds `. Under 80% (Settings), the score counts findings in read files only: provisional`. A row with no ledger reads
  `provisional · no coverage ledger` (null is provisional, as everywhere).
- The "overall · this run" summary tile: `provisional` (amber, small) after the number when any dimension **this run measured** is provisional (null share
  included); its hover (the existing cap/average tip, with this sentence appended after a space) names them: `Provisional: ` + up to two clauses joined by `; ` + `.` — `<names> is|are under 80% read` for the dimensions with a
  share, `<names> has|have no coverage ledger` for those without (names joined `a, b and c`; `is`/`has` for one name). Examples:
  `Provisional: fe-be and docs are under 80% read.`, `Provisional: docs is under 80% read; db has no coverage ledger.` *(My call: the run's own shares are in the run record, so this stays
  client-only; `RunDetail.stateAfter` carries no shares and is null when the run measured every dimension.)*
- The Score column's bar is unchanged on Run.

### /improve gate

- **Argument.** `/improve <dim> [to <target>] [max <N>] [read <pct>]`: `read` an integer 1–100, default 80. `loop.json` records it as `target.readPct`
  (*checked* when present: integer 1–100; absent reads as 80; Improve only).
- **Board launch.** `composeCommand` (`shared/launch.ts`) takes the threshold as an argument and appends `read <pct>` to an Improve command. The server
  reads it from its own settings at launch time (`launches.service.ts`), so the launch body and `validateLaunchBody` do not change; the State › Run modal's
  copy chip passes the client's loaded `firmReadPct`, so a copied command carries the same value. *(My call.)*
- **Into the round.** The driver's `/improve-round` prompt (`loop.mjs`) gains the words `read <pct>` (from `target.readPct`, 80 when absent);
  `improve-round`'s SKILL.md arguments table gains the `read` row and passes it to `decide.mjs` as a new flag `--read-pct <n>` (integer 1–100, refused
  otherwise; absent → 80, so a session from an older skill keeps working).
- **Decision** (`decide.mjs`, step 2): when `score >= target` and the newest record's `dimensions[dim].buckets.readShare` is firm → `stop: "reached"` as
  today. When `score >= target` and it is provisional → `stop: "provisional"`, `open: []`, with `readShare` in the output. Everything else (stalled,
  continue) is unchanged. A provisional stop fixes nothing, like `reached`.
- **Round and loop.** `round.json` `stop` accepts `"provisional"`; the loop ends with outcome **`provisional`** and a reason like
  `round 2 met the target at 94, but only 35% of architecture's files are read (firm at 80%)`; with a null share,
  `round 2 met the target at 94, but architecture has no coverage ledger (firm at 80%)`. The driver's existing check that a `reached` stop is
  borne out by the record extends both ways: a `provisional` needs score ≥ target **and** share below `readPct`, and a `reached` now also needs the share at
  or above `readPct` — a session that writes `reached` on a provisional read fails the loop, nothing pushed (that is the hole this closes). The final
  audit-only session may end `provisional` where it may end `reached` today. `skills/improve/stop.mjs` maps a `provisional` stop before its
  `fixCommits === 0 → stalled` branch, and the final session's `provisional` replaces the pending outcome as `reached` does.
- **Board run box.** Outcome `provisional` maps to a new `BoxState` `provisional` (`shared/types.ts`, `shared/run-box.ts` `ENDED`): head
  `Reached 94 · provisional` (`Reached · provisional` for a null score), amber tone (needs the user's attention, like `needs-human`). It joins
  `LIST_STATES` (`RunBox.tsx`), so its PRs show as one `<k> PRs` button as `reached` does, and otherwise behaves as `reached` does once ended.
- A loop keeps the `readPct` it was launched with, while the board draws the current Settings value: after a Settings change a `Reached 94 · provisional`
  box can sit on a card that reads firm, or the reverse. Accepted: the box reports the loop as it ran.
- `improve-round`'s SKILL.md table of stops gains the `provisional` row; `/improve`'s SKILL.md documents `read <pct>`.

### Docs

- `docs/subsystems/improve-json.md`: `target.readPct`, round.json `stop` value `provisional`, loop outcome `provisional`.
- `docs/design/mockups/00-mock-audit.md`: spec tag **PS** with rows for the differences below and the header's canvas version — already added on this
  branch with the spec; the builder keeps them in step with this table.
- No other doc; the rule's reason lives in a code comment beside `isProvisional`.

### Mock vs spec (rows for `00-mock-audit.md`)

| Mock | Where | Mock draws | Spec says |
|---|---|---|---|
| State, Run | threshold tick, "80%" texts | fixed 80 | the Settings `firmReadPct` |
| State | sample data | security 35%, bugs 46% to show the provisional state | live `readShare` |
| State | read-share bar with a null share | not drawn | empty track, no tick, `no coverage ledger` beside the score; provisional |
| Main, Trends | overall / scores | no provisional marker | unchanged in this round |
| Run | Ledger cell with no ledger | muted `no coverage ledger` | `provisional ·` (amber) before `no coverage ledger` |
| StateRunModal | Improve copy chip | `/improve <dim> to <t> max <n>` | `… max <n> read <firmReadPct>` |
| State | run box on a provisional dimension | green `Reached 100` | amber `Reached 100 · provisional` (state `provisional`) |

## Test cases (behaviour)

Rule table, shared by both implementations: `(0.35, 80) → provisional`, `(0.8, 80) → firm`, `(0.799, 80) → provisional`, `(1, 100) → firm`,
`(0.999, 100) → provisional`, `(null, 80) → provisional`, `(0, 60) → provisional`, `(0.29, 29) → firm`, `(0.57, 57) → firm`, `(0.58, 58) → firm`.
Display table: `0.35 → 35`, `0.799 → 79`, `0.29 → 29`, `0.57 → 57`, `1 → 100`.

- `decide`: `--read-pct` absent → 80; `--read-pct 0`, `101`, `x` refused. Score 94, target 90, share 0.35, readPct 80 → `stop: "provisional"`, `open: []`; same with share 0.86 → `"reached"`; score 85, target 90,
  share 0.35 → `stop: null` with the open findings (gate does not touch continuing rounds); no buckets (null share) at score ≥ target → `"provisional"`.
- loop driver: a round.json `provisional` the record does not bear out (share actually ≥ readPct, or score < target) fails the loop with nothing pushed;
  so does a `reached` whose record share is below readPct;
  loop.json without `target.readPct` (older loops, resumed) reads as 80. *(My call: resumed old loops get the gate too.)*
- `/improve` arg parsing: `read 0`, `read 101`, `read x`, `read` with no value and a repeated `read` refused; absent → 80; the driver's round prompt
  carries `read <pct>`, and `read 80` for a loop.json without `readPct`.
- launch command: `composeCommand` with threshold 70 builds `… max 3 read 70` for Improve and leaves a Measure command unchanged; the server passes its
  settings value, the modal chip the client's.
- settings: invalid `firmReadPct` reads as 80; each allowed value round-trips.
- State card: share 0.35 at 80 → `on 35% of files`, solid 35% / hatched 65%, tick at 80%, `provisional · firm at 80% read`; share 0.86 → no provisional
  line; share 0.797 at 80 → `on 79% of files`, provisional; null → `no coverage ledger`, provisional; Settings 60 moves the tick and flips 0.7 to firm.
- Overall: one provisional dimension → pill and ` · 1 under 80% read`; none → no pill.
- Run report card: provisional row shows `provisional ·`; a null-share row reads `provisional · no coverage ledger`; the tile shows `provisional` when a
  dimension this run measured is, and its hover names it; a run whose measured dimensions are all firm shows no marker.
- Run box: outcome `provisional` → state `provisional`, head `Reached 94 · provisional` (`Reached · provisional` with a null score), amber, PRs as one
  `<k> PRs` button.
- Run tile hover: one null-share and one provisional dimension → `Provisional: docs is under 80% read; db has no coverage ledger.`
- Last plan task: `/ui-verify` against the three mocks.

## Left to the builder

- Where exactly `isProvisional` lives in `shared/` and in `skills/improve/`, and how the client gets `firmReadPct` to the State and Run views (same path
  as `staleDays`).
- Whether `Ledger`'s `line` layout is deleted or kept unused (prefer deleted).
- The exact hatch rendering, as long as read and unread are told apart by more than hue.
