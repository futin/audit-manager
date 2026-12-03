# Run and Trends redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the Run page, a finding modal and the Trends page on the boards in `docs/design/mockups/`, on shared components that State also uses.

**Architecture:** Lift the repeated pieces (tile, chips, bars, ledger, toggle, tooltip, location chip) into `client/src/components/` and move State onto them
first, with State's tests as the no-change proof. Add three small server fields. Then replace Run's and Trends' view parts one section at a time; one
FindingRow and one FindingModal serve both pages.

**Tech Stack:** React 18 + Vite (client), Nest (server), shared TS types, Jest + Testing Library (jsdom), `pnpm test`.

**Spec:** `docs/superpowers/specs/2026-12-03-run-trends-design.md` (read it whole before any task; its tables are the copy source).

**How this plan is written (override of the writing-plans template):** tasks give behaviour, file paths, exported names and signatures, and the exact test
cases with their expected values. They contain **no literal code**: write the bodies, the test code and the CSS yourself. Where you think a stated
value or case is wrong, say so in your report rather than silently diverging. The plan's length is a soft budget; the test values are not.

## Global Constraints

- Every view task matches its mock in `docs/design/mockups/` (`Run.dc.html`, `RunFinding.dc.html`, `Trends.dc.html`, `Pickers.dc.html`, `State.dc.html`;
  static renders in `html/`). Where the spec and a mock disagree, the spec wins; the known differences are the RT rows in `00-mock-audit.md`.
- Colours only from the theme tokens (`shared/theme.css`, `client/src/styles.css`); grade colours through `lib/grades` `gradeClass`. No new hex values.
- No `dangerouslySetInnerHTML`; every finding text and Not-covered bullet goes through `CodeText` (React nodes from `lib/inlineMd`).
- Code comments cite `docs/subsystems/board.md`, never `docs/superpowers/`. Prose and comments wrap at 160 columns.
- Dimension order is always `meta.dimensions` (the skill's order); "8" in copy is `meta.dimensions.length`, never a literal.
- Times: `runTime(runId)` (Task 2) in the browser's local zone; the Jest run pins `TZ=Europe/Berlin` (`package.json` `test:app`), so
  `20261129T101500-f791402` reads `11:15`. The day shown is always the record's `runDay`.
- Minus signs in copy are U+2212 (`−`), arrows U+25B2 / U+25BC (`▲` / `▼`), separators ` · ` (U+00B7 with spaces).
- Commits: `git add <paths>` (never `-A`), conventional subject, body at 72 columns, ending in `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run `pnpm typecheck` and the touched Jest files before each commit; `pnpm test` before Task 13.

## Review Focus

1. **A finding id in the URL that sits in a tab hidden by the filter.** Loading `#/r/cad/run/<run>/f/<id>` must set filter All and that finding's tab and
   open the modal, whatever the filter was. (Task 8 test "route finding resets the filter".)
2. **A run with zero findings but unparsed lines.** The page must still show the list (Refuted tab, unparsed rows), not "No findings in this run.".
   (Task 8 test "unparsed only".)
3. **A day with several runs, one of them the open run.** The day list marks the open one; picking it again must not navigate away or re-fetch. (Task 6
   test "picking the open run closes the list without navigating".)
4. **Compact numbers on a boundary:** `999,950` must not print `1000.0K`. Values that round to 1,000.0K print `1.0M`. (Task 2 test.)
5. **Imported records** (no `cost`, `-nogit` runId, no time): every tile, picker row and hover must drop the time and read `–` for tokens without
   printing `null`, `NaN` or a dangling ` · `. (Task 6 and Task 9 tests "imported record"; Task 6 also puts one in the runs list.)

---

## File map

| Path | Action | Responsibility |
|---|---|---|
| `client/src/components/Tip.tsx` | Create | tooltip wrapper |
| `client/src/components/StatTile.tsx` | Create | tile |
| `client/src/components/GradeChip.tsx` | Create | grade chip |
| `client/src/components/ScoreBar.tsx` | Create | 6 px bar |
| `client/src/components/Severity.tsx` | Create | `SeverityCounts`, `SeverityChip` |
| `client/src/components/copy.ts` | Create | `copyText` routine (clipboard + select fallback) |
| `client/src/components/LocationChip.tsx` | Create | `file:line` chip with copy |
| `client/src/components/Tag.tsx`, `CodeText.tsx`, `Ledger.tsx`, `Segmented.tsx` | Create | as the spec's component table |
| `client/src/components/FindingRow.tsx`, `FindingModal.tsx` | Create | finding list row, modal |
| `client/src/components/components.css` | Create | styles for all of the above |
| `client/src/lib/findings.ts` | Modify | verdict, status forms, filter-aware rows and counts |
| `client/src/lib/format.ts` | Create | `compactNumber`, `runTime`, `dayTime` |
| `client/src/components/DatePicker/{DatePicker.tsx,DatePicker.css,index.ts}` | Modify | `marks`, `dayItems`, `kind: 'item'` |
| `shared/types.ts`, `shared/derive.ts` | Modify | three fields, `inputTokensOf` |
| `server/src/rows/{rows.service.ts,repo-state.ts,trends.ts}` | Modify | serve the three fields |
| `client/src/views/State/{DimensionCard.tsx,StateSummary.tsx,State.css}` | Modify | use shared parts |
| `client/src/views/Run/*` | Modify / Create / Delete | `RunView`, `RepoHeader` modified; `RunHeader.tsx`, `RunTiles.tsx`, `ReportCard.tsx`, `FindingsList.tsx` created; `Facts.tsx`, `ReportCards.tsx`, `Findings.tsx`, `FindingDetail.tsx` deleted |
| `client/src/views/Trends/*` | Modify / Create / Delete | `TrendsView` modified; `TrendTiles.tsx`, `DimensionsTable.tsx`, `OpenBars.tsx` (rewritten), `LongestOpen.tsx` created; `GradeMatrix.tsx`, `AgingList.tsx` deleted |
| `test/client/*`, `test/server/*` | Modify / Create | per task |
| `docs/subsystems/board.md` | Modify | Task 12 |

---

### Task 1: Shared primitives, State moved onto them

Mock: `docs/design/mockups/State.dc.html` (no visible change) and the primitives as drawn in `Run.dc.html` / `Trends.dc.html` (`.st` tile, `.g` chips,
`[data-tip]`, `.seg`, `.loc`, `.sev`).

**Files:**
- Create: `client/src/components/{Tip,StatTile,GradeChip,ScoreBar,Severity,LocationChip,Tag,CodeText,Ledger,Segmented}.tsx`, `copy.ts`, `components.css`
- Modify: `client/src/views/State/DimensionCard.tsx`, `StateSummary.tsx`, `State.css`; `client/src/main.tsx` (import `components.css` once)
- Test: Create `test/client/components.test.tsx`; `test/client/state-view.test.tsx` unchanged

**Interfaces — Produces** (props are the contract; names exactly as here):
- `Tip({ text: string; children: ReactElement | ReactNode; focusable?: boolean })` — renders the trigger and a `role="tooltip"` element with a `useId` id;
  the trigger carries `aria-describedby` = that id. `focusable` (default true for non-interactive triggers) adds `tabIndex=0`. Visible on `:hover` and
  `:focus-within` (CSS), max-width 270 px, dark bubble below.
-
  `StatTile({ value: ReactNode; suffix?: ReactNode; label: string; tip?: string; title?: string; href?: string; newTab?: boolean; warn?: boolean; tone?: 'board' | 'white'; className?: string })`
  — `title` is a native title (State keeps its own; never with `tip`); a `href` makes the label end in ` ›` and the whole tile a link; `tip` dotted-underlines
  the label and wraps the tile in `Tip`.
- `GradeChip({ grade: string | null | undefined; size?: 'sm' | 'md' | 'big'; kept?: boolean; className?: string })` — no grade renders `–` in the empty
  class `gN`.
- `ScoreBar({ score: number | null; grade?: string | null; variant?: 'grade' | 'ledger'; label?: string; className?: string })` — width clamped 0–100;
  `role="img"` with `aria-label` = `label` when given.
- `SeverityCounts({ counts: Counts; size?: 'md' | 'lg' })`, `SeverityChip({ severity: Severity })`.
- `copyText(text: string, target: HTMLElement | null): Promise<boolean>` — `true` when the clipboard took it; on a missing clipboard or a rejected write,
  selects `target`'s contents and resolves `false`.
- `LocationChip({ file: string; line?: number; size?: 'md' | 'lg'; copy?: boolean; version?: string })` — text `file:line` (or `file`), and
  ` @ <version first 7>` when `version` is given; copy button titled "Copy the path", after a failure "Copy failed: the path is selected, press Ctrl+C".
- `Tag({ children; tone?: 'neutral' | 'ink' })`, `CodeText({ text: string; className?: string })`.
- `Ledger({ layout: 'line' | 'cell'; share: number | null; read?: number; inScope?: number; tip?: string; title?: string })` — `title` as StatTile's; `line`:
  "Ledger", bar, `N% read`; `cell`: `<read> of <inScope> files`, `<pct>%`, bar; a null share in either reads "no coverage ledger".
- `Segmented<K extends string>({ label: string; items: { key: K; label: string; count?: number }[]; value: K; onChange(key: K): void })` —
  `role="group"` with `aria-label`, one button per item with `aria-pressed`, the count in a `.n` span.

- [ ] **Step 1: Write the failing tests** in `test/client/components.test.tsx`:
  - Tip: trigger has `aria-describedby` equal to the id of the element with `role="tooltip"` and text "Hello"; a `<span>` trigger gets `tabIndex` 0; a
    `<button>` trigger keeps no added tabIndex.
  - StatTile: value `66.7K`, label "source LOC" → both texts present; with `href="#/x"` the label reads "state after run ›" and the tile is a link to `#/x`;
    with `tip` the label has the dotted class and the tooltip text is in the DOM; with `title="t"` the tile has the native title `t` and no tooltip; `warn` adds
    the warn class.
  - GradeChip: `grade="B"` → text `B` with class `gG` (whatever `gradeClass('B')` returns — assert equality with `gradeClass`); `grade={null}` → `–` and
    `gN`; `kept` adds the outlined class; size `big` adds `big`.
  - ScoreBar: score 140 → fill width `100%`; −5 → `0%`; 62 → `62%`; `variant="ledger"` uses the ink fill class.
  - SeverityCounts `{C:0,I:2,M:5}` → three chips "0 C" (zero class), "2 I", "5 M", titled Critical / Important / Minor.
  - SeverityChip: Critical red class, Important amber class, Minor neither.
  - copyText: clipboard present and resolving → `true`, `writeText` called with the text; `navigator.clipboard` undefined → `false` and
    `window.getSelection().toString()` equals the target's text; `writeText` rejecting → `false` and selected.
  - LocationChip: `file="server/api.ts" line={1983}` → `server/api.ts:1983`; no line → `server/api.ts`; `version="abcdef1234"` → ` @ abcdef1`; copy click
    with no clipboard → the button title becomes "Copy failed: the path is selected, press Ctrl+C".
  - CodeText: "a `x.ts` and **b**" → one `code` element `x.ts` (with the chip class), one `strong` `b`; the text `<img src=x>` renders as text (no `img`).
  - Ledger: `cell` read 120, inScope 300, share 0.4 → "120 of 300 files", "40%"; `line` share 0.85 → "85% read"; share null in both → "no coverage
    ledger".
  - Segmented: three items, value `b` → `b` has `aria-pressed="true"`, others `false`; clicking `c` calls `onChange('c')`; counts render; group has the
    given `aria-label`.
- [ ] **Step 2: Run** `pnpm test:app -- test/client/components.test.tsx` — expect FAIL (modules missing).
- [ ] **Step 3: Implement** the components and `components.css` (measurements from the mocks: tile padding 9/10 px, radius 10; chip sizes `sm` 22×20,
  `md` 28×26, `big` 56×52; bar 6 px; Tip bubble 270 px max). Move the grade-chip look out of `Run.css` / `styles.css` `.gr` only if every caller moves;
  otherwise GradeChip renders the existing `.gr` classes.
- [ ] **Step 4: Move State onto them**: `sv-tile` → `StatTile` (keep the `warn` tile; the `title` texts at `DimensionCard.tsx` go through the `title` prop
  unchanged), StateSummary's `Grade` → `GradeChip size="big"`, `sv-bar`/`sv-b*` → `ScoreBar`, the Open row chips → `SeverityCounts`, the Ledger line →
  `Ledger layout="line"` with its `title`, CommandChip's copy → `copyText` (its titles "Copy the command" / "Copy failed: the command is selected, press Ctrl+C"
  unchanged). Delete the State CSS rules nothing uses any more.
- [ ] **Step 5: Run** `pnpm test:app -- test/client/components.test.tsx test/client/state-view.test.tsx` — PASS, with `state-view.test.tsx` byte-for-byte
  unchanged (`git diff --exit-code test/client/state-view.test.tsx`). If a selector must change, the assertion stays the same and the edit is noted for
  the PR body.
- [ ] **Step 6: Commit** `refactor(board): shared view components, State moved onto them`.

### Task 2: Finding verdict and status, compact numbers, run time

**Files:**
- Modify: `client/src/lib/findings.ts`; Create: `client/src/lib/format.ts`
- Test: Modify `test/client/findings.test.ts`; Create `test/client/format.test.ts`

**Interfaces — Produces:**
- `type Verdict = 'refuted' | 'census' | 'none' | 'auditor' | 'carried' | 'docs-sync' | 'closed' | 'upheld'`; `verdictOf(f: Pick<Finding, 'status' | 'verification'>): Verdict`.
- `VERDICT: Record<Verdict, { chip: string | null; tile: string; tone: 'red' | 'green' | 'neutral' }>` — chip `✕ refuted`, `census-verified`,
  `not verified`, null, null, null, null, `✓ upheld`; tile per the spec's table (`Docs-sync`, `Closed` for the two new rows).
- `verificationText(f: Finding): string` — the Verification block's text: census → "Measured by the census script, not an LLM claim."; none on a Minor →
  "Not verified — skeptics check Critical and Important findings only."; none otherwise → "Not verified."; every other verdict → the trimmed text.
- `statusShort(f): string`, `statusLong(f): string` — the spec's status table.
- `type DimFilter = string | null` (null = All); `filteredRows(run: Run, tab: Tab, dim: DimFilter): Row[]` (unparsed rows only when `dim` is null);
  `filteredCounts(run, dim): Record<Tab, number>`; `findingDims(run, order: string[]): string[]` (dimensions with ≥ 1 finding, any status, in `order`).
  `tabRows`, `tabCounts`, `initialTab` keep their behaviour (they equal the `dim = null` case).
- `format.ts`: `compactNumber(n: number): string`; `runTime(runId: string): string | null`; `dayTime(day: string, runId: string, today: string): string`
  = `formatDay(day, today)` plus ` <time>` when `runTime` is non-null.

- [ ] **Step 1: Write the failing tests.**
  - `verdictOf`, one case per table row, plus precedence: `{status:'refuted', verification:'skeptic UPHELD. x'}` → `refuted`;
    `'census-verified'` → `census`; `' census-verified '` → `census` (trimmed); `'Census-verified'` → `upheld` (case-sensitive); `undefined`, `''`,
    `'  '`, `'unverified'` → `none`; `'re-checked by its auditor'` → `auditor`; `'not re-checked'` and `'not re-checked — docs-sync unavailable'` →
    `carried`; `'docs-sync: duplicate of F-1'`, `'docs-sync: verified current'`, `'left docs scope (docs-sync plan)'`, `'docs-sync plan removed'` →
    `docs-sync`; `{status:'resolved', verification:'REFUTED: gone'}` → `closed` (never `refuted`); `{status:'resolved', verification:''}` → `none`;
    `{status:'new', verification:'skeptic UPHELD. The claim holds up in the code.'}` → `upheld`.
  - `verificationText`: Minor + `''` → the Minor sentence; Important + `undefined` → "Not verified."; census → the census sentence; upheld → its text
    trimmed.
  - `statusShort` / `statusLong` for all six statuses; `carried-not-run` with `reason: 'auditor at line cap'` → long "still open · auditor at line cap";
    without reason → "still open · dimension not run".
  - On the fixture run (`baseRun()`): `findingDims` with the skill order → `['fe-be', 'runtime', 'tests', 'docs', 'bugs', 'security']`;
    `filteredCounts(run, 'fe-be')` → `{new:1, open:1, resolved:1, refuted:0}`; `filteredRows(run, 'refuted', null)` ends with the unparsed row;
    `filteredRows(run, 'refuted', 'security')` has the one refuted finding and no unparsed row.
  - `compactNumber`: 0 → `0`; 950 → `950`; 999 → `999`; 1000 → `1.0K`; 66683 → `66.7K`; 999949 → `999.9K`; 999950 → `1.0M`; 1000000 → `1.0M`;
    17300000 → `17.3M`.
  - `runTime`: `20261129T101500-f791402` → `11:15`; `20260715T101500-abc1234` → `12:15` (summer time); `20261129T233000-abc1234` → `00:30`;
    `20261129T000001-nogit` → null; `20261129T000012-nogit` → null (imported); `20261129T101500-nogit` → `11:15` (a run outside git keeps its time);
    `garbage` → null; `20261129T1015-abc1234` → null.
  - `dayTime('2026-11-29', '20261129T101500-f791402', '2026-11-30')` → `29 Nov 11:15`; with `…-nogit` → `29 Nov`.
- [ ] **Step 2: Run** `pnpm test:app -- test/client/findings.test.ts test/client/format.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `runTime` parses the UTC stamp with a strict pattern (`^\d{8}T\d{6}-([0-9a-f]{7}|nogit)$`; the imported shape
  `^\d{8}T0000\d{2}-nogit$` and anything else → null) and formats local `HH:MM` (24 h, zero-padded). `compactNumber`: one decimal; a K value that rounds to
  1000.0 moves to M. `statusTag` stays until Task 11 removes its last caller.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(board): finding verdict, status forms and number formats`.

### Task 3: Server — measured, inputTokens, aging finding text

**Files:**
- Modify: `shared/types.ts` (`RunListItem`, `TrendColumn`, `AgingItem`), `shared/derive.ts` (`inputTokensOf`), `server/src/rows/rows.service.ts` (`runs`),
  `server/src/rows/repo-state.ts` (`stateView` measurements use `inputTokensOf`), `server/src/rows/trends.ts` (`columns`, `agingItem`)
- Test: `test/server/trends.test.ts`, `test/server/rows.e2e.test.ts`, `test/server/derive.test.ts`

**Interfaces — Produces:**
- `isNotRequested(reason: string): boolean` in `shared/derive.ts` — trimmed, case-insensitive equality with `'not requested'` (the skill's rule, which
  the client cannot import).
- `inputTokensOf(run: Run): number | null` — `cost.auditors.inputTotal + cost.skeptics.inputTotal`, null when `cost` is absent or null.
- `RunListItem.measured: { dims: string[]; all: boolean }` — `dims` = the record's measured dimensions in skill order (`RepoStateReader.measuredDims`, the
  list `Measurement` uses); `all` = `skill.state.measuredAll(stateAfter, run)` (false when the state after is null).
- `TrendColumn.inputTokens: number | null`.
- `AgingItem` gains optional `evidence`, `failureScenario`, `verification`, `fix`, `cited` (copied only when present on the finding).

- [ ] **Step 1: Write the failing tests.**
  - derive: `isNotRequested` → true for `'not requested'`, `' Not Requested '`; false for `'no datastore in scope'`, `''`; and it agrees with the skill:
    read `skills/audit/run-schema.mjs` as text, take the `NOT_REQUESTED = "…"` literal, and assert `isNotRequested` of it is true (the bridge does
    not expose the constant, and a text read needs no ESM loader in Jest).
  - derive: `inputTokensOf` of the fixture run → 1200 (auditors 1000 + skeptics 200); `cost: null` → null; no `cost` key → null.
  - trends: a column for the fixture run has `inputTokens` 1200; a column for a run with `cost: null` has null. An aging item for a finding with
    `evidence`, `failureScenario`, `verification`, `fix` and two `cited` entries carries all of them unchanged; a finding without them yields an item
    with none of those keys (`'fix' in item` and `'failureScenario' in item` are false).
  - rows e2e (`GET /api/rows/:id/runs`): two records — `measuredRun('20261127T090000-abc1234', {architecture:80, 'fe-be':70, …every dim})` then
    `measuredRun('20261129T101500-f791402', {docs: 90})` — first item `measured` = `{ dims: <all eight in skill order>, all: true }`, second
    `{ dims: ['docs'], all: false }`. Use dimension names from the skill's `DIMENSIONS`, not literals, for the eight. A third repo whose one record
    scores every dimension but db and skips db with "no datastore in scope" → `{ dims: <the seven>, all: true }` (not-applicable db does not count).
  - repo-state: the existing Measurement `inputTokens` assertions still pass (now through `inputTokensOf`).
- [ ] **Step 2: Run** `pnpm test:app -- test/server/trends.test.ts test/server/rows.e2e.test.ts test/server/derive.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `runs()` builds one `RepoStateReader` for the row and asks it per record (no second fold per item).
- [ ] **Step 4: Run** — PASS; `pnpm typecheck` passes (client fixtures that build `RunListItem` / `TrendColumn` get the new fields:
  `test/client/run-view.test.tsx` `runsList`, `test/client/trends-view.test.tsx` `col`).
- [ ] **Step 5: Commit** `feat(api): run list measured dims, trend input tokens, aging finding text`.

### Task 4: DatePicker — marks and day items

Mock: `docs/design/mockups/Pickers.dc.html` (single mode: dots, the day list beside the calendar; range mode: dots).

**Files:**
- Modify: `client/src/components/DatePicker/DatePicker.tsx`, `DatePicker.css`, `index.ts` (export the new types)
- Test: `test/client/date-picker.test.tsx` (add a `describe('marks and day items')`; every existing case stays)

**Interfaces — Produces:**
- `DatePickerChange` gains `{ kind: 'item'; key: string }`.
- `DayItems = { heading: string; rows: { key: string; cells: ReactNode; current: boolean }[] }`.
- Props: `marks?: (day: string) => number`; `dayItems?: (day: string) => DayItems | null` (single mode only); `note?: string` (single-mode footer,
  default "Picks on click").

- [ ] **Step 1: Write the failing tests** (November 2026, today 30):
  - marks 0 → no `.dp-dot` in the 12 Nov cell; 1 → one; 3 → three; 5 → three.
  - range mode with `marks` draws the dots too; picking a range still emits `kind: 'range'` as before.
  - single mode, `dayItems` null for 27 Nov → click emits `{kind:'day', day:'2026-11-27'}` and the popover closes.
  - `dayItems` for 29 Nov returns heading "Runs on 29 Nov · 3 runs" and three rows (`k1`, `k2` current, `k3`) → click shows a list with that heading, three
    row buttons, `k2` marked current (`aria-current="true"`), the popover stays open, `onChange` not called; clicking `k3` emits `{kind:'item', key:'k3'}`
    and closes.
  - with the list open, Escape closes with no `onChange`; a mousedown outside closes with no `onChange`.
  - Enter on a several-item day cell opens the list (keyboard parity with click).
  - the value's day cell carries the outlined class.
  - opening with value 29 Nov (whose `dayItems` is non-null) shows the 29 Nov list at once, `k2` current; opening with value 27 Nov shows no list.
  - footer note: "Picks on click" by default; `note="x"` → "x".
- [ ] **Step 2: Run** `pnpm test:app -- test/client/date-picker.test.tsx` — FAIL. **Step 3: Implement.** The list sits beside the grid (below it under
  700 px), rows are buttons, focus moves to the current row (else the first) when it opens.
- [ ] **Step 4: Run** — PASS (old cases included). **Step 5: Commit** `feat(board): date picker day dots and per-day item list`.

### Task 5: FindingRow and FindingModal

Mock: `docs/design/mockups/RunFinding.dc.html` (modal) and the rows in `Run.dc.html` / `Trends.dc.html`.

**Files:**
- Create: `client/src/components/FindingRow.tsx`, `FindingModal.tsx` (styles into `components.css`)
- Test: Create `test/client/finding-modal.test.tsx`

**Interfaces — Consumes:** Task 1 primitives; Task 2 `verdictOf`, `VERDICT`, `verificationText`, `statusShort`, `statusLong`, `Row`.
**Produces:**
- `FindingRow({ row: Row; today: string; lead?: ReactNode; onOpen(): void })` — a `<button>`; finding: SeverityChip, claim (CodeText; the id when no
  claim), meta line (LocationChip `md` without copy when a file, dimension Tags, status Tag = `statusShort`, verdict chip when `VERDICT[v].chip`,
  "first seen <formatDay>" when `firstSeen`, `›`), titled "Open the finding"; unparsed: Tag `unparsed` and the mono text.
- `FindingModal({ rows: Row[]; index: number; today: string; onIndex(i: number): void; onClose(): void })` — returns focus to the element focused before
  it opened.

- [ ] **Step 1: Write the failing tests** (rows built from `baseRun()` findings; `today` 2026-11-30):
  - Row for F-…-1 (Important, upheld): text has the claim, `server/lib/management.ts:1099`, `fe-be`, `new`, `✓ upheld`, `first seen 29 Nov`; a finding
    without `firstSeen` has no "first seen".
  - Row for F-…-4 (refuted): `✕ refuted`; row for F-…-2 (Minor, `''`): `not verified`; a `re-checked by its auditor` finding and a resolved finding with text
    (`closed`): no verdict chip.
  - Unparsed row: `unparsed` tag, the line text.
  - Modal on index 0 of 3: `role="dialog"`, `aria-modal="true"`, labelled by the claim; "1 of 3"; prev disabled, next enabled; focus is inside the dialog.
  - → calls `onIndex(1)`; ← at index 0 does nothing; → at index 2 of 3 does nothing; Escape → `onClose`; click on the scrim → `onClose`; click inside
    the panel → no close; close button → `onClose`.
  - Tiles (labels as the mock): `severity` `Important`, `skeptic verdict` `Upheld`, `first seen` `29 Nov` (`–` for a finding without one), `in this run` `new`.
    Blocks: Evidence, Failure scenario (amber), Verification (green, the trimmed text), Fix, Cited files (`server/lib/management.ts @ abc1234` for a cited entry
    with `v: 'abc1234def'`); a finding without `fix` has no Fix heading. Footer shows the id.
  - A Minor `''` finding: Verification block text "Not verified — skeptics check Critical and Important findings only.", neutral tone.
  - Unparsed form: Tag `unparsed`, the line, "An auditor line the skill could not read as a finding.", no tiles.
  - Opening from a focused button then closing returns focus to that button.
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS). Arrow keys are handled on the dialog, not `window`, and ignored when the event target is an input,
  textarea or contenteditable.
- [ ] **Step 5: Commit** `feat(board): finding row and finding modal`.

### Task 6: Run header, ‹ ›, run picker, summary tiles

Mock: `docs/design/mockups/Run.dc.html` (header, tiles), `Pickers.dc.html` (single mode).

**Files:**
- Create: `client/src/views/Run/RunHeader.tsx` (‹ › and `RunPicker`), `RunTiles.tsx`
- Modify: `client/src/views/Run/RunView.tsx`, `RepoHeader.tsx` (no line under the path on Run), `Run.css`; Delete: `Facts.tsx`
- Test: `test/client/run-view.test.tsx` — replace `describe('RunView header')`, `('RunView facts')`, `('RunView run picker')`; keep `states` and `row refresh`,
  and keep "opens the latest run when the route names none" and "renders a record with only the required fields" (`strippedRun`) wherever they sit;
  the latter's markup assertions become: chip `30 Nov 2026 · 10:00`, Overall `–`, Mode `–` / `mode`, Source LOC `–`, Input tokens `–` (here), and fe-be
  "no coverage ledger" with an empty GradeChip (Task 7)

**Interfaces — Consumes:** Tasks 1, 2, 4; `RunListItem.measured` (Task 3).

- [ ] **Step 1: Write the failing tests.** Fixtures: `runsList` items gain `measured` and `overall.score`; three runs A = `20261127T090000-a0a0a0a`, C1 =
  `20261130T080000-c0ffee1`, C2 = `20261130T101500-c0ffee2` (days 27, 30, 30 Nov); the ‹ › and picker cases load C1. **Imported record in the list:** a variant
  list A, I, C1, C2 with I = `20261130T000001-nogit` (runDay 30 Nov) makes ‹ on C1 link to I with Tip "Older run · 30 Nov" (no time), 30 Nov draw three
  dots and list three rows (`11:15`, `09:00`, then I with no time), the First run hint stay `27 Nov 10:00`; with the detail fixture's
  `prior: { runId: I, runDay: '2026-11-30' }` the Prior run tile on C1 reads `30 Nov` alone.
  - Chip: `detailOf(baseRun())` with runDay 2026-11-30 → `30 Nov 2026 · 11:15 · deep · f791402`; an imported runId (`20261130T000001-nogit`, no tier, no
    commit) → `30 Nov 2026`.
  - ‹ on C1 links to A, its Tip "Older run · 27 Nov 10:00"; › links to C2, Tip "Newer run · 30 Nov 11:15"; on A ‹ is disabled with Tip "This is
    the first run"; on C2 › disabled, "This is the latest run".
  - Picker: 30 Nov cell has two dots, 27 Nov one, 28 Nov none and disabled; clicking 27 Nov goes to `#/r/cad/run/<A>`; clicking 30 Nov opens "Runs on 30 Nov ·
    2 runs" with rows newest first (`11:15`, then `09:00`), C1 current; picking C2 goes to `#/r/cad/run/<C2>`; **picking the open run closes the list
    without navigating** (hash unchanged).
  - Row "what it measured": `measured.all` → `all 8 dims`; `['docs']` → `docs`; `['docs','tests']` → `docs · tests`; three dims → `3 of 8 dims`.
  - Presets: exactly Latest run (hint `30 Nov 11:15`) and First run (hint `27 Nov 10:00`); no Previous run.
  - Overall tile: `measuredRun` with fe-be 62, runtime 88, docs 90, security 95, `overall {grade:'B', score:77, heldBy:'fe-be'}` → value `77`, Tip "Capped
    by fe-be: 62 + 15. The average of the 4 measured dimensions is 84."; no `heldBy` → "Average of 4 dimensions."; one scored → "Average of 1 dimension.";
    `regraded: {printed: 'C'}` and capped → "The report printed C; this older run is shown under the current rule." first, then the capped sentence;
    `regraded: {printed: null}` → "The report printed no letter; this older run is shown under the current rule."; score null → `–` and no Tip.
  - **Duplicate run ids:** a runs list holding C1 twice (A, C1, C1, C2): ‹ on C1 still links to A and › to C2; 30 Nov has two dots, not three, and its
    list two rows; Latest run's hint stays `30 Nov 11:15`. The view reduces the list to the first entry per id once, before anything reads it.
  - Picker footer note: "one dot per run that day · a day with one run opens on click · outlined day = the run that is open"; opening the picker on
    C1 shows the 30 Nov list with C1 checked.
  - State after tile: drawn with `A 91` and link to `#/r/cad` when `stateAfter` = `{grade:'A', score:91}` (the run's own overall is B, so the tile must
    read the state); Tip and label as the spec's tile table; absent when null.
  - Mode tile: `deep` / `incremental`; Tip "Tier deep. Incremental: changed files, their importers and a ~15% re-check." plus "docs ran full — no ledger."
    for a `fullDims` entry with that reason, "docs ran full." without. Tier deep with every dimension full: Tip "Tier deep. Full: every file in scope."; tier `quick`
    (`modeOf` gives no label) → value `quick`, label `mode`, Tip "Tier quick.". Imported record (tier null, `mode: {}`): value `–`, label `mode`, no Tip; tier
    null with a mode label → the Tip without the "Tier" sentence.
  - Source LOC: `66.7K`, Tip "66,683 lines of source · 189,949 lines in total"; source null → `189.9K` label `total LOC` no Tip; no `loc` → `–`.
  - Dimensions: `4` with suffix ` of 8`.
  - Input tokens: `1.2K`, Tip "9 agents: auditors + skeptics"; `cost: null` → `–` and no Tip (**imported record**: no `null`, `NaN`, or trailing ` · `
    anywhere in the summary — assert on the region's text).
  - Prior run: `27 Nov` + ` 10:00`, link to that run; none → `–` with Tip "This is the repo's first run record."
  - Report tile: label and Tip as the spec's tile table, link to `/api/rows/cad/runs/<id>/report`, `target="_blank"`; absent when `hasReport` false.
  - The big GradeChip before the tiles shows `run.overall.grade` (`B`) with `gradeClass('B')`.
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS). The summary is `section aria-label="Run summary"` (the existing `loaded()` helper keeps working).
- [ ] **Step 5: Commit** `feat(board): Run header, run picker and summary tiles`.

### Task 7: Run report card

Mock: `docs/design/mockups/Run.dc.html` (Report card table).

**Files:** Create `client/src/views/Run/ReportCard.tsx`; Delete `ReportCards.tsx` (its `Grade` callers are gone after Tasks 1 and 6); Modify `RunView.tsx`,
`Run.css`. Test: `test/client/run-view.test.tsx` — replace `describe('RunView report cards')`.

**Interfaces — Produces:** `ReportCard({ run: Run; repoState: StateSummary | null; meta: Meta; rowId: string; today: string; onFound(dim: string): void })`.

- [ ] **Step 1: Write the failing tests** (fixture run: ran fe-be, runtime, docs, security; skipped db "no datastore in scope"):
  - Eight rows, in `meta.dimensions` order, in a `role="table"`.
  - fe-be (ran, `mode.fe-be.mode` `delta`, buckets changed 10, dependents 5, sample 15, inScope 300, readShare 0.4 as in the fixture): `incremental` pill;
    Changed `10`, Importers `5`, Re-check `15`; Ledger `120 of 300 files`, `40%`; Tip "The auditors have read 120 of the 300 files in this dimension's scope so
    far (40%), counting every run"; Found chips from `C/I/M`.
  - A ran dimension with `mode.full`: `full` pill; Changed `all`, Importers `–`, Re-check `–`.
  - Quick tier (`tier:'quick'`, `mode.fe-be` = `{mode:'full', reason:'quick tier'}` as the skill writes it, buckets all 0, `dispatched` null): pill
    `quick`, not `full`; the three columns `–` (not `all`). A deep run with `{mode:'full', reason:'census unavailable for fe-be'}` → `full`.
  - No `buckets` or `readShare` null: Ledger "no coverage ledger".
  - Missing or malformed `C`/`I`/`M` prints `–`, never "undefined".
  - db (skipped): dimmed, "no datastore in scope" under its name, Score `–`, Mode `skipped`, no Ledger or Found.
  - architecture (not in run), with `repoState.dims.architecture` measured B 80 on 2026-11-12 → dimmed `B 80`, "on State · measured 12 Nov" linking to
    `#/r/cad`, Mode `not in run`; tests (not in run, `repoState.dims.tests` null) → nothing under the name, no chip.
  - **Not requested:** `dims.skipped` gains `{dim:'bugs', reason:'not requested'}` → bugs draws as not in run (Mode `not in run`, no "not requested"
    text), while db stays skipped.
  - A ran dimension with no finding in the run (runtime, after removing its findings): zero chips, no Found button (no `onFound` on click).
  - Column headers carry the four spec texts as native `title`s (not Tips).
  - Clicking fe-be's Found (titled "Show this dimension's findings below") calls `onFound('fe-be')`; the not-in-run test uses `isNotRequested` from
    `shared/derive` (Task 3).
- [ ] **Step 2–4:** run, implement, run. **Step 5: Commit** `feat(board): Run report card table`.

### Task 8: Run findings list, filter, modal and URL

Mock: `docs/design/mockups/Run.dc.html` (findings list), `RunFinding.dc.html` (modal).

**Files:** Create `client/src/views/Run/FindingsList.tsx`; Delete `Findings.tsx` (`FindingDetail.tsx` stays until Task 11: `Trends/AgingList.tsx`
imports its `sevClass`); Modify `RunView.tsx` (wires `onFound`, scrolls the
list into view), `Run.css`. Test: `test/client/run-view.test.tsx` — replace `describe('RunView findings')`, `('… in the URL')`, `('… across shell
re-renders')`, `('RunView not covered')`.

**Interfaces — Consumes:** Tasks 2 (`filteredRows`, `filteredCounts`, `findingDims`, `initialTab`), 5 (`FindingRow`, `FindingModal`).
**Produces:** `FindingsList({ run: Run; rowId: string; findingId?: string; today: string; dims: string[]; filter: string | null; onFilter(d: string | null): void })`
— plus `found: number`. RunView owns `filter` (so the report card's Found can set it) and `found`, a counter each Found click bumps along with
setting the filter; RunView resets `filter` to null when the run id changes. FindingsList owns the tab and is keyed on the run id as today. A filter
button calls `onFilter` and the tab stays; a change of `found` moves the tab to the first non-empty one under the filter when the current tab is empty
there. A route `findingId` calls `onFilter(null)`.

- [ ] **Step 1: Write the failing tests** (fixture run):
  - Start: filter "All dimensions" pressed; tabs New 3 / Still open 3 / Resolved 2 / Refuted 2 (refuted + unparsed); New pressed; no dialog.
  - Filter buttons: All, fe-be, runtime, tests, docs, bugs, security (skill order, only dims with findings); fe-be → counts New 1 / Still open 1 /
    Resolved 1 / Refuted 0, tab stays New.
  - Under fe-be, the Refuted tab reads "No findings for fe-be in this tab."; under All an empty tab reads "No findings in this tab."; a run with no
    findings and no unparsed lines reads "No findings in this run." and has no tabs.
  - **Unparsed only** (findings `[]`, one unparsed line): tabs shown, Refuted 1 and selected, the unparsed row listed.
  - Report card Found on docs (with tab Resolved, empty for docs) → filter docs, tab moves to New. Filter button docs with tab Resolved → tab stays
    Resolved, "No findings for docs in this tab."
  - With filter fe-be, ‹ to another run → filter All on the new run.
  - Clicking the second New row opens the modal on it ("2 of 3") and writes `#/r/cad/run/<runId>/f/<id>` with `replaceState` (history length unchanged);
    → writes the third id; Escape closes and writes `#/r/cad/run/<runId>`; at route with no run id, the written href pins the loaded run id.
  - The modal walks the list as filtered: under fe-be / Still open it says "1 of 1".
  - Route `findingId` of the refuted finding (with the shell's filter at docs before a hashchange) → **route finding resets the filter**: filter All, tab
    Refuted, modal open on it. An id not in the run → nothing opens, start state.
  - Re-render with the same `findingId` our own write produced keeps the modal and tab (today's `written` ref rule); a `hashchange` to another finding id
    of the same run opens that one.
  - Under All, the unparsed row opens the modal in its plain form and is part of the walk (Refuted: "2 of 2").
  - Claims render text, not HTML (a claim `<img src=x onerror=…>` creates no `img`).
  - Not covered: `details` "Not covered (2)" collapsed, bullets through CodeText (`code` element present); absent when `notCovered` is missing or empty.
- [ ] **Step 2–4:** run, implement, run. **Step 5: Commit** `feat(board): Run findings list with dimension filter and finding modal`.

### Task 9: Trends header dots and summary tiles

Mock: `docs/design/mockups/Trends.dc.html` (header, tiles), `Pickers.dc.html` (range mode dots).

**Files:** Create `client/src/views/Trends/TrendTiles.tsx`; Modify `TrendsView.tsx`, `Trends.css`. Test: `test/client/trends-view.test.tsx` — new
`describe('TrendsView tiles')`; the `range` and `subtitle` blocks stay.

**Interfaces — Produces:** `TrendTiles({ columns: TrendColumn[]; aging: AgingItem[]; rowId: string; today: string; dims: string[] })`; the summary region
is `aria-label="Trends summary"`.

- [ ] **Step 1: Write the failing tests.** Columns (runIds in full, used by Tasks 9–11): `r1` = `20261112T090000-1111111`
  (12 Nov, overallScore 70, added 4, resolved 0, inputTokens 1000, open C1 I2 M3), `r2` = `20261129T081900-2222222` (29 Nov, overallScore 74, added 3,
  resolved 1, inputTokens null, open C0 I1 M3), `r3` = `20261129T171900-3333333` (29 Nov, overallScore 82, added 0, resolved 3, open C0 I1 M4,
  inputTokens 2500). Unless a case says otherwise, every grade cell of every column is `{grade:'B', score:80, carried:false}` (override `col()`'s null
  scores). Aging oldest first seen 2026-11-20.
  - The big GradeChip before the tiles shows the last column's `overall` (set r3's to `A`, r1 and r2 `B`) with `gradeClass('A')`.
  - State now `82`, "state now ›" → `#/r/cad`, Tip "The repo's state after the newest run in range, 29 Nov 18:19."
  - Change `▲ 12`, label "since 12 Nov", Tip "70 after the first scored run in range (12 Nov) → 82 now."; a fall shows `▼ N`; equal `= 0`; last
    column null → `–`, label "since 12 Nov", no Tip; one column → `–`. r1's overall null → `▲ 8`, label "since 29 Nov", Tip "74 after the first
    scored run in range (29 Nov) → 82 now."
  - Runs `3 runs`, "over 2 days", Tip "2 runs on 29 Nov." then "<a> measured every dimension, <b> only some." (set r2's docs `carried` →
    `2 measured every dimension, 1 only some.`); with r3's security cell `{grade:null, score:null, carried:false}` (never requested) as well →
    `1 measured every dimension, 2 only some.`; one column → `1 run`, "over 1 day", no "runs on" clause.
  - No columns: "No runs in this range." and no summary region.
  - Found `+7`; Resolved `−4` (U+2212); Open now `5`, Tip "0 Critical · 1 Important · 4 Minor".
  - Oldest open `10 days` (today 30 Nov), Tip "docs · a.ts:3 · first seen 20 Nov"; no aging → `–`, no Tip; first seen
    29 Nov → `1 day`; first seen 30 Nov → `0 days`.
  - Input tokens `3.5K`, Tip "Auditors + skeptics, 2 of 3 runs in range; 1 carry no cost."; all non-null → "Auditors + skeptics, all 3 runs in range.";
    all null → `–` (**imported record**: no `NaN`).
  - Range picker: 29 Nov has two dots (from the runs list).
- [ ] **Step 2–4:** run, implement, run. **Step 5: Commit** `feat(board): Trends summary tiles`.

### Task 10: Trends dimensions table (Lines / Scores) and legend

Mock: `docs/design/mockups/Trends.dc.html` (Dimensions across runs, both modes, legend).

**Files:** Create `client/src/views/Trends/DimensionsTable.tsx`; Delete `GradeMatrix.tsx`; Modify `TrendsView.tsx`, `Trends.css`. Test:
`test/client/trends-view.test.tsx` — replace `describe('TrendsView matrix')` and `('TrendsView scores and run flow')` matrix cases; `loaded()` waits for
region "Dimensions across runs". Cases outside those blocks that read the old matrix get new assertions: 'a carried null grade is a dash, not an
empty chip' (Scores cell `–` with the outlined class), 'draws with one column' (one Scores column per row), 'says No runs in this range. and keeps the
picker' and "shows the server's message when the trends read answers 400" (no "Dimensions across runs" region), and 'refetches trends and runs when a
re-audit adds a run…' (click Scores first; the overall row has 3 score cells, then 4 after the refetch, with Scores still pressed since the view does
not remount).

**Interfaces — Produces:** `DimensionsTable({ columns: TrendColumn[]; dims: string[]; bands: Meta['bands']; today: string })`.

- [ ] **Step 1: Write the failing tests** (three columns as Task 9; cells: architecture 70 / 70 carried / 85; runtime 75 carried in all three; db
  `{grade:null, score:null, carried:false}` in r1 and r2, notApplicable "no datastore" in r3; security `{grade:null, score:null, carried:false}` in all
  three; fe-be, tests, docs, bugs `{grade:'B', score:80, carried:false}` in all three):
  - Lines is pressed by default; muted line "3 runs in range · oldest left · hover a point or a tile for its run".
  - overall row first with "the state after each run"; then the eight dims in order.
  - architecture: Now = r3's GradeChip + `85`; Change `▲ 15` "from 70"; "measured by 2 of 3 runs"; Low – high `70–85`; Last measured `29 Nov 18:19`; sparkline
    has 2 filled and 1 hollow point, each with a Tip such as `12 Nov 10:00 · C 70` (grade from the cell), the carried one ending " · not measured by this run,
    score kept".
  - db: "no datastore" under the name, Now `–`, Change `–`, no points.
  - security: "never measured", Last measured "never measured", Change `–`.
  - overall: Last measured "every run".
  - runtime scored only by carried cells (75 carried in every column): "measured by 0 of 3 runs", Low – high `–`, Last measured "before this range",
    Change `= 0` "from 75", three hollow points.
  - One column: each scored row has a single point and no line; Change `–`.
  - Scores: clicking Scores shows one cell per column per row; the 29 Nov group header shows `09:19` and `18:19` under the day, 12 Nov shows no time; a
    carried cell has the outlined class; db's r3 cell is empty with Tip "no datastore"; a null score cell reads `–`. Switching back to Lines restores the
    sparkline. Re-rendering the view starts in Lines again (not remembered).
  - Legend per mode: Lines — "measured by that run, coloured by grade", "not measured, the state kept its score", "scale 40–100", no band chips; Scores — band
    chips from `bandLegend(BANDS)` and "not measured, score kept", no scale; regraded line absent when no column is regraded; with r2 regraded → "1 of 3 runs
    regraded with the current rule · its markdown report still prints the older letter"; two regraded → "2 of 3 … · their markdown reports still print the older
    letter".
  - A score of 30 is drawn at the 40 line (assert the point's y equals the 40 point's y).
- [ ] **Step 2–4:** run, implement, run. **Step 5: Commit** `feat(board): Trends dimensions table with lines and scores`.

### Task 11: Trends open bars and longest open

Mock: `docs/design/mockups/Trends.dc.html` (Open findings after each run, Open the longest), `RunFinding.dc.html` (modal over Trends).

**Files:** Rewrite `client/src/views/Trends/OpenBars.tsx`; Create `LongestOpen.tsx`; Delete `AgingList.tsx` and `Run/FindingDetail.tsx` (its last importer);
Modify `TrendsView.tsx`, `Trends.css`, `client/src/lib/findings.ts` (delete `statusTag` once unused) and `test/client/findings.test.ts` (its `statusTag` block
goes). Test: `test/client/trends-view.test.tsx` — replace the bars and aging cases.

**Interfaces — Consumes:** Task 5 (`FindingRow`, `FindingModal`), Task 3 (`AgingItem` text fields). An `AgingItem` becomes a `Row` (`kind: 'finding'`)
for both components.

- [ ] **Step 1: Write the failing tests:**
  - Region "Open findings per run" with heading "Open findings after each run" and the note "under each bar: +new −resolved in that run"; three bars, totals
    above (`6`, `4`, `5`), day labels with times only on 29 Nov (`09:19`, `18:19`), `+4 −0` style lines; the bar Tip "29 Nov 18:19 · 5 open: 0 Critical, 1
    Important, 4 Minor · +0 new, −3 resolved"; `role="img"` summary label still present.
  - Heights relative to the range max (the 6-total bar is 100 %).
  - Section "Open the longest": link "All 5 open ›" → `#/r/cad/run/20261129T171900-3333333`; rows in API order with age chips `10 days open`, `1 day open`;
    clicking a row opens the dialog ("1 of 2"), → steps to the second, Escape closes; the hash is unchanged throughout. Empty aging → "None.".
  - The modal shows the AgingItem's evidence and fix when present (Task 3 fields); a row shows its verdict chip as on Run.
- [ ] **Step 2–4:** run, implement, run. **Step 5: Commit** `feat(board): Trends open bars and longest-open modal`.

### Task 12: Narrow widths and docs

Mocks: all four; at ≤ 700 px per the spec's O8.

**Files:** Modify `client/src/views/Run/Run.css`, `Trends/Trends.css`, `components/components.css`; `docs/subsystems/board.md` (§ The client: Run and
Trends paragraphs rewritten, a shared-components paragraph, the three API fields in § Rows, runs and trends / Interfaces);
`docs/design/mockups/00-mock-audit.md` only if the build had to differ from an RT row (then the row is corrected in the same commit).

- [ ] **Step 1:** CSS at `@media (max-width: 700px)`: report card hides Changed / Importers / Re-check and the line under each name, scrolls sideways if
  still too wide; Scores table scrolls; sparkline width fluid; modal full-width with no side margin; the picker's day list goes under the grid.
- [ ] **Step 2:** board.md rewritten for the new views; run `node skills/docs-sync/tools/provenance.mjs` only if docs-sync asks (the stamp is updated by
  `/docs-sync`, not by hand).
- [ ] **Step 3:** `pnpm typecheck && pnpm test` — all green. **Step 4: Commit** `docs(board): Run and Trends redesign in board.md; narrow widths`.

### Task 13: `/ui-verify`

- [ ] Run `/ui-verify` against `docs/design/mockups/` — Run, RunFinding, Trends, Pickers, and State (no-change proof) — at desktop width and at 375 px,
  with fixture data that exercises: several runs on one day, an imported record, a capped overall, a skipped and a not-in-run dimension, findings in every
  tab, an unparsed line, a carried and a not-applicable cell, and a regraded run. Fix every defect it reports on this branch (one commit per fix,
  `fix(board): …`), and re-run until it reports none or only spec-sanctioned differences (RT rows).

## After the plan (not tasks)

Take `main` (`git fetch origin && git merge origin/main`), then make the last commit `node skills/tests-sync/tools/tests-sync.mjs measure --stamp`. The PR
body comes from `.github/pull_request_template.md` with `## What's new` and `## Verification`, listing any `state-view.test.tsx` selector edit (Task 1).
