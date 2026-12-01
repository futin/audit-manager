# Import Legacy Audits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A zero-dependency `skills/audit/import-legacy.mjs` that turns markdown-only audit reports into schema-1 run records the board can chart, with
finding ids and first-seen dates carried along each repo's chain.

**Architecture:** Three modules. `legacy-parse.mjs` reads one report's markdown into a plain parsed shape and does no I/O. `legacy-chain.mjs` turns a
parsed report plus its predecessor into a run record: it handles runIds, matching tiers, ids, firstSeen, carried-not-run findings and warnings, and
does no I/O either. `import-legacy.mjs` is the CLI: discovery, ordering, the out-of-folder prior, skip/rebuild of existing records, atomic writes,
registration and exit codes.

**Tech Stack:** Node ≥ 22 ESM, built-ins only; `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md` (reviewed twice; rulings in `docs/superpowers/reviews/`). Read the spec
before each task: this plan points into it rather than repeating its rules.

**This plan specifies behaviour and exact test cases, never literal code.** That overrides the writing-plans template. Signatures, values and cases
are fixed; the implementer writes the bodies and may disagree with a case by raising it, not by quietly changing it.

## Global Constraints

- Zero-dependency Node ESM, built-ins only. Never add a `dependencies` entry to `package.json`.
- Every CLI resolves `process.argv[1]` through `fs.realpathSync` before comparing with `import.meta.url` (see `skills/audit/register.mjs` for the
  pattern).
- Authored prose (comments, docs) wraps at 160 columns. Commit bodies wrap at 72.
- `skills/audit/references/dimensions.md` is not touched. `docs/subsystems/run-json.md` gains the `imported` field before any code writes it (Task 3 edits the
  doc first).
- Records must pass `validateRun` from `skills/audit/runjson.mjs`. Reuse `STATUSES`, `SEVERITIES` and `CARRIED_REASONS` from there, and `DIMENSIONS`
  from `skills/audit/census.mjs`.
- Run the tests with `pnpm run test:skill`, which is `node --test 'skills/audit/test/*.test.mjs'`.
- Test fixtures are trimmed excerpts of the real reports. Keep the layout exactly: markup, columns, labels and separators. Shorten prose freely, and
  keep each fixture under ~80 lines.

## Review Focus

1. A real report whose layout the fixtures miss. Expect: those lines land in `unparsed` and are counted in the dry run, never silently dropped.
   Task 5's dry run over all 22 real reports is the check.
2. Re-running after a partial `--write`. Expect: the same ids as one uninterrupted run, and no existing `.json` rewritten. Task 4's
   interrupted-run test covers it.
3. A report in the middle of a chain that fails. Expect: earlier reports are written; that report and every later one in the same repo are not; the
   exit code is 1. Task 4 covers it.
4. A finding whose line moved by more than 3 between reports. Expect: it keeps its id through `(was …)` or tier 3 when exactly one candidate
   exists, and gets a fresh id when the candidate is ambiguous. Task 3 covers it.
5. A record that would crash or misrender the board: a `census.loc` object with a null total, a `line: null`. Expect: neither is ever written.
   Task 3 asserts the record shape.

---

### Task 1: Parse a report's header, card, overall, census and Not covered

**Files:**
- Create: `skills/audit/legacy-parse.mjs`
- Create: `skills/audit/test/legacy-parse.test.mjs`
- Create: `skills/audit/test/fixture-legacy/` with five trimmed fixtures:
  - `bullets-heading.md`, from claude-agents-dashboard `audits/2026-08-27-audit.md`: a `- **Tier:**` bullet header, `###`-heading 5-field
    findings, a 4-field bold *Refuted* line, a `—` skipped card row and an `Overall: F.` line with "No bump applied".
  - `dot-paragraph.md`, from brickwright `audits/2026-10-31-audit.md`: a `Tier: **deep, scoped to changes**` `·`-separated header paragraph,
    "143 files changed … Census: 1212 files; LOC by language — …" (no total), an Overall paragraph saying "no bump applies", Minor tables, a
    plain-paragraph 5-field line with no heading, `*Failure scenario:*` italic labels,
    a *Still open* table and a *Resolved* table. The bump-true case is the inline one in Step 1, not this fixture.
  - `bold-lines.md`, from ixray `audits/2026-11-27-audit.md`: a `**Tier:**` bold-line header, `**F**` card grades, a `### file:line` heading followed
    by a plain 5-field line, `**Failure scenario:**` / `**Verification:**` labels, and a table row containing `recs\|all`.
  - `bullets-still-open.md`, from lookout `audits/2026-10-15-audit-2.md`: a partial run ("Not requested: …") and the older
    bullet-list *Still open* with `(fe-be, Important)` at the end.
  - `scoped-prior.md`, from ixray `apps/web/audits/2026-09-03-audit.md`: `### 1. <title>` followed by a backtick-wrapped 5-field line, `**—**`
    skipped rows, and *Refuted* entries as bold numbered paragraphs.

**Interfaces:**
- Produces (all exported from `legacy-parse.mjs`; markup, meaning `**`, `*` and backticks, is stripped from every value read):
  - `parseHeader(md: string) => { tier: 'quick'|'deep'|null, census: { files: number|null, loc: { total: number, source: null, docs: null } | null,
    topLanguages: [string, number][] }, priorLink: string|null }`. `priorLink` is the `Prior report:` markdown link target as written (for example
    `../apps/web/audits/2026-09-03-audit.md`), else the bare path, else `null` for "first audit".
  - `parseCard(md: string) => Array<{ dim: string, grade: 'A'|'B'|'C'|'D'|'E'|'F'|null, C: number, I: number, M: number, note: string }> | null`.
    A `—`/`-` grade gives `grade: null` and zero counts. The result is `null` when there is no `## Report card` table.
  - `parseOverall(md: string) => { grade: string|null, bump: boolean }`
  - `parseNotCovered(md: string) => string[]`
  - `sections(md: string) => Map<sectionKey, string[]>`, where sectionKey is one of `critical`, `important`, `minor`, `still-open`, `resolved`,
    `refuted` or `not-covered`, and each value is the section's body lines. Task 2 consumes it.

- [ ] **Step 1: Write the failing tests** in `legacy-parse.test.mjs`, reading the fixtures from `fixture-legacy/`:
  - `bullets-heading.md`:
    - tier `quick`;
    - the card has a `db` row with `grade: null`, and every graded row's C/I/M equals the fixture's card;
    - `parseOverall` → `{ grade: 'F', bump: false }`;
    - `priorLink` is `null`.
  - `dot-paragraph.md`:
    - tier `deep`;
    - `census.files` 1212, not 143, and `census.loc` is `null`;
    - `parseOverall(...).bump` is `false`.
  - `scoped-prior.md`: the `**—**` skipped rows give `grade: null` and zero counts.
  - Card equality: for each of the five fixtures, every row's grade and C/I/M equals the fixture's card (one table-driven test).
  - `topLanguages`: for `bullets-heading.md`, `bold-lines.md`, `dot-paragraph.md` and `bullets-still-open.md`, `census.topLanguages` equals the
    fixture header's language list as `[name, loc]` pairs in header order (empty when the header lists none). `bullets-still-open.md`, whose
    languages are `·`-separated inside a `·`-separated header, gives files 269, `loc.total` 33153 and
    `[['ts', 15173], ['tsx', 8535], ['md', 6120], ['css', 2883]]`.
  - `bold-lines.md`:
    - every card grade is a bare letter (`F`, never `**F**`);
    - `census.files` and `census.loc.total` equal the fixture's figures;
    - `priorLink` equals the link target.
  - Census without a total: a header whose only LOC figure is `ts 63,165 LOC` yields `census.loc === null`. Use an inline string.
  - Bump rules, each an inline Overall paragraph:
    - "No bump applies" → `false`;
    - "…, so the overall grade is bumped one letter" in the second sentence → `true`;
    - first sentence "No bump applies." followed by "On 2026-11-27 the grade was D (tests alone at F, bumped)." → `false`.
  - `parseCard` returns `null` for markdown with no report card.
  - `parseNotCovered` returns the *Not covered* bullets without their leading `- `.
- [ ] **Step 2: Run** `node --test skills/audit/test/legacy-parse.test.mjs`. Expected: FAIL, because the module does not exist.
- [ ] **Step 3: Implement** the five exports per the spec's *Record fields* table and its markup rule:
  - Read the census only from the text after the `Census:` / `Census topline:` label, up to the next header label.
  - Header labels come in three dressings (a bullet, a bold line, a `·`-separated paragraph); read all three the same way.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(import): parse legacy report header, card and overall`.

### Task 2: Parse a report's findings

**Files:**
- Modify: `skills/audit/legacy-parse.mjs`
- Modify: `skills/audit/test/legacy-parse.test.mjs`

**Interfaces:**
- Consumes: `sections`, `parseHeader`, `parseCard`, `parseOverall`, `parseNotCovered` (Task 1).
- Produces:
  - `parseFindings(md: string) => { rows: Row[], unparsed: string[] }`.
  - `Row` is `{ section, severity, dimensions: string[], file, line?: number, range?: [number, number], was?: { file: string, line: number }, claim,
    evidence, failureScenario, verification, fix?: string, status, reason? }`. `status` comes from the spec's section → status table, and `reason`
    is set only for `carried-not-run`. `line` is omitted for a symbol location. `range` is set only for a `file:a-b` location.
  - `parseReport(md: string) => { error: string } | { header, card, overall, notCovered, rows, unparsed }`, with `error` `'no report card'` when
    `parseCard` returns `null`.

- [ ] **Step 1: Write the failing tests:**
  - `bullets-heading.md`:
    - every `###` 5-field heading becomes a `new` row with its file, line, claim and evidence;
    - each entry's labelled paragraphs fill `failureScenario` and `verification`;
    - the 4-field bold *Refuted* line becomes a `refuted` row with `evidence: ''`.
  - `bold-lines.md`:
    - a `### file:line` heading plus a plain 5-field line yields exactly one row, and the heading is not in `unparsed`;
    - the `recs\|all` row's claim contains `recs|all`, and its other cells are in the right fields.
  - `scoped-prior.md`:
    - the backtick 5-field line under `### 1. <title>` becomes one `new` row;
    - each bold-numbered *Refuted* paragraph lands in `unparsed` verbatim.
  - `dot-paragraph.md`:
    - the plain-paragraph 5-field line with no heading becomes one row with its five fields;
    - the `*Failure scenario:*` italic label fills `failureScenario`;
    - each Minor table row becomes a `new` Minor row; each *Still open* table row a `still-open` row; each *Resolved* row a `resolved` row.
  - `bullets-still-open.md`: each *Still open* bullet becomes a `still-open` row, with dimension and severity read from the `(fe-be, Important)`
    tail, and severity `Minor` when the bullet names none.
  - Inline cases (short markdown strings in the test):
    - Severity:
      - a Minor table with no Severity column → `Minor` rows;
      - `Minor (unverified)` → `Minor`.
    - Dimensions: `fe-be+architecture` → `['fe-be', 'architecture']`.
    - Locations:
      - `file:646-986` → `line: 646, range: [646, 986]`;
      - `file:readTail` → a row with no `line` key (`'line' in row === false`).
    - `(was …)`:
      - `` `x.ts:40` (was `y.ts:10`) `` in a location cell → `file: 'x.ts', line: 40, was: { file: 'y.ts', line: 10 }`;
      - a Status cell `re-checked (was y.md:38)` → status `still-open` and `was: { file: 'y.md', line: 38 }`.
    - Status values:
      - `not re-checked — dimension not run` → `carried-not-run`, reason `dimension not run`;
      - `not re-checked — auditor at line cap` → `carried-not-run`, reason `auditor at line cap`;
      - `not re-checked — file unchanged` → `carried-unchanged`;
      - `re-checked — merged into this run's Minor README.md:48` → `still-open`.
    - Entry paragraphs:
      - one paragraph holding both `**Failure scenario.** A` and `**Verification note (UPHELD).** B` → `failureScenario: 'A'` and a
        `verification` that starts `B` (or holds the label's verdict and then `B`; the builder picks one and the test pins it);
      - an unlabelled paragraph beginning `REFUTED — …` → `verification` set;
      - a `Dimensions: bugs+tests` paragraph under a line naming `bugs` → `dimensions: ['bugs', 'tests']`;
      - a `**Fix:** C` paragraph → `fix: 'C'`.
    - A table body row with one cell too many → `unparsed`.
    - Things that are neither rows nor unparsed: a `None.` line, table headers, separator rows and plain prose inside a findings section.
  - `parseReport` on markdown with no report card → `{ error: 'no report card' }`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `parseFindings` and `parseReport`, following the spec's *Findings* section: line shapes 1–3, context fills, candidate
  lines and the escaped-pipe rule. In the Critical / Important / Minor sections a table's Status column is ignored.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(import): parse legacy report findings`.

### Task 3: Build a run record from a parsed report and its predecessor

**Files:**
- Modify: `docs/subsystems/run-json.md`. Edit the doc first, before any code that writes `imported`:
  - add an `imported` row to the Header table, giving the spec's shape and saying it is absent on records `/audit` writes;
  - add one paragraph on how an imported record differs: `-nogit` runId, null `commit` and `cost`, `{}` `mode`, null `buckets`, no `v` in `cited`,
    `census.loc` null when the report gave no total, and the next `/audit` routing every one of its findings to an auditor.
- Create: `skills/audit/legacy-chain.mjs`
- Create: `skills/audit/test/legacy-chain.test.mjs`

**Interfaces:**
- Consumes: `parseReport`'s result shape (Task 2); `validateRun`, `STATUSES`, `SEVERITIES` and `CARRIED_REASONS` from `runjson.mjs`; `DIMENSIONS`
  from `census.mjs`.
- Produces:
  - `orderKey(name: string) => { date: string, n: number }`, where `n` is the number in either position and `1` when absent.
  - `orderReports(names: string[]) => string[]`: by date, then `n`, then the name as a string.
  - `runIds(orderedNames: string[]) => Map<string, string|null>`: name → `<YYYYMMDD>T0000<NN>-nogit`, where NN is the 0-based position within its
    day. A name past a day's 100th maps to `null`; the CLI treats a `null` runId as that report's failure, `more than 100 reports on <date>`, which
    stops the chain there (earlier reports are still written).
  - `Predecessor = { date: string, reportPath: string, findings: Finding[], aids: Map<string, { range?: [number, number] }> }`.
  - `buildRecord({ parsed, name, date, runId, repo, scope, reportPath, priorReport, predecessor: Predecessor|null, importedAt: string }) =>
    { run, aids, unmatched: number }`. `run` is the schema-1 record. `aids` maps a finding id to its range, for the next hop. `unmatched` counts the
    *Still open* / *Resolved* rows that matched nothing.
  - `warnings(run, parsed, unmatched) => string[]`: the spec's four warnings, one string each, with the dimension named on a card mismatch.

- [ ] **Step 1: Write the failing tests.** Build the parsed inputs inline (plain objects of the Task 2 shape), so these tests do not depend on the
  parser. Cases:
  - Order and runIds:
    - `['2026-10-15-audit-2.md', '2026-10-15-audit.md']` orders plain first, and gets runIds `20261015T000000-nogit` and `20261015T000001-nogit`;
    - `<day>-2-audit.md` and `<day>-audit-3.md` → `…T000000-nogit` and `…T000001-nogit`;
    - 101 names on one day → the first 100 get `…T000000` to `…T000099`, the 101st maps to `null`, and a name on the next day still gets
      `…T000000`.
  - Record shape:
    - `validateRun(run)` returns `[]`;
    - `imported` equals `{ from: name, at: importedAt }`;
    - `commit` is `null`, `serial` is `false`, `mode` is `{}`, `cost` is `null`;
    - `dims.run` follows `DIMENSIONS` order, whatever the card's order;
    - `dims.skipped` carries the note with any `Skipped: ` prefix removed;
    - each `dimensions[dim]` is `{ grade, C, I, M, summary: note, buckets: null }`;
    - `census.loc` is `null` when the parsed census has no total;
    - the input holds a row with a symbol location (no `line`) and the predecessor a carried finding without `line`: in the record neither has a
      `line` key (`'line' in f === false`), and no finding anywhere has `line: null`;
    - `failureScenario` and `verification` are `''` when absent.
  - Matching tiers, each against a predecessor built inline. Three distinct dates throughout: predecessor findings' firstSeen `2026-08-01`, the
    predecessor's date `2026-09-01`, this report's date `2026-10-01`; a matched row's firstSeen must be `2026-08-01`.
    - a *Still open* row at `x.ts:12` takes the id and firstSeen of a predecessor finding at `x.ts:14`;
    - predecessor findings at `x.ts:12` and `x.ts:30` in the same dimension, and a row at `x.ts:20` → fresh id;
    - with only `x.ts:30`, the same row matches it;
    - tier 3 per dimension: predecessor `x.ts:12` (`bugs`) and `x.ts:30` (`tests`), and a `bugs` row at `x.ts:20` → matches `:12`; a `tests` row
      at `x.ts:50` → matches `:30`;
    - a row `x.ts:40` with `was: { file: 'y.ts', line: 10 }` matches a predecessor at `y.ts:11`;
    - a row at `x.ts:100-120` (range) matches a predecessor at `x.ts:110`, while a second open predecessor finding in the same file and dimension
      sits at `x.ts:200` (so tier 3 cannot be what matched);
    - a predecessor at `x.ts:164`, whose aids give range `[164, 180]`, is matched by a row at `x.ts:175`, with a second open predecessor finding
      in the same file and dimension at `x.ts:300`;
    - a predecessor finding with status `resolved` or `refuted` at the row's exact file:line is never matched; and one in a dimension outside this
      report's `dims.run` is never carried (no finding with its id is in the record);
    - across rows: predecessor `b.ts:114` and `b.ts:147` (same dimension), with *Still open* `b.ts:178` listed before *Resolved* `b.ts:114` →
      `:114` takes `:114`'s id and `:178` takes `:147`'s id;
    - a *Refuted* row at the same file:line as an open predecessor finding gets a fresh id;
    - a `new` row is never matched;
    - a predecessor finding is matched at most once.
  - Ids and firstSeen:
    - unmatched ids are `F-<runId>-<n>` with n from 1 in report order;
    - an unmatched `new` row gets this report's date;
    - an unmatched *Still open* row gets the predecessor's date, or this report's date when there is no predecessor;
    - `unmatched` counts only *Still open* / *Resolved* misses.
  - Carried-not-run:
    - a predecessor's open `tests` finding that nothing matched, in a report whose `dims.run` lacks `tests`, appears after the report's own
      findings as `carried-not-run` / `dimension not run`, keeping id, firstSeen, severity, file, line, claim and evidence;
    - feeding that record as the next predecessor into another report without `tests` carries it again;
    - a third report that runs `tests` and does not list it → absent;
    - a predecessor finding with dimensions `['tests', 'bugs']` where `bugs` ran → not carried.
  - Warnings:
    - a card with `tests` M = 3 and two parsed `new` Minor `tests` rows, and `bugs` I = 1 with one parsed `new` Important `bugs` row → exactly one
      mismatch warning, naming `tests`;
    - a `carried-not-run` finding never contributes to the count;
    - non-empty `unparsed` → a warning;
    - `unmatched > 0` → a warning;
    - a header with `tier: null` or `census.files: null` → a warning.
- [ ] **Step 2: Run** `node --test skills/audit/test/legacy-chain.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement**, following the spec's *Record fields*, *Ids and first-seen across the chain* and *Findings a partial run did not look
  at* sections.
  - Matching runs tier 1 over all unmatched rows, then tier 2, then tier 3.
  - Tier 3 counts only the predecessor findings still unmatched at that point.
  - Ties go to the nearest line, then the first row.
  - Record finding order: Critical, Important, Minor, Still open, Resolved, Refuted, then carried.
  - `cited` is `[{ path: file }]`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(import): build run records along a legacy chain`.

### Task 4: The CLI, README and registration

**Files:**
- Create: `skills/audit/import-legacy.mjs`
- Create: `skills/audit/test/import-legacy.test.mjs`
- Modify: `skills/audit/test/helpers.mjs`. Add `makeLegacyRepo(files: Record<string, string>) => string`, which writes each relative path into a
  fresh realpath'd tmpdir and returns its path.
- Modify: `README.md`. Add an "Import older audits" section: the dry run first, then `--write`, and a note that it registers the repo.

**Interfaces:**
- Consumes: `parseReport` (Task 2), `orderReports`, `runIds`, `buildRecord` and `warnings` (Task 3), `validateRun` (`runjson.mjs`), and
  `registryFile`, `readRegistry`, `upsertEntry` and `saveRegistry` (`register.mjs`).
- Produces: `main(argv: string[], env = process.env) => number` (the exit code), run under the realpath main guard. Streams:
  - stdout: each report's line (target or `skip — …`), and that report's warnings indented beneath it, plus `no legacy reports`;
  - stderr: errors (a failed report, a missing repo, usage), the `prior … not found` warning and the registry-failure warning.

- [ ] **Step 1: Write the failing tests.** Each test spawns the CLI with `AM_HOME` set to a tmp home, on repos built with `makeLegacyRepo` from the
  Task 1 fixtures (re-dated where a case needs a chain), or from short hand-written reports where a case needs specific `x.ts` rows. Cases:
  - **Dry run:**
    - two reports produce no `.json` file;
    - no `registry.json` is created;
    - stdout names both `.json` targets;
    - exit 0.
    - A report with one garbled line in its Important section: stdout shows `unparsed` with count 1 on that report's line and an indented warning
      beneath it.
  - **`--write`:**
    - each `.json` exists and passes `validateRun`;
    - the second record's `priorReport` is `audits/<first>.md`;
    - the registry has exactly one entry for the repo, with scope `.`.
    - With `--no-register`, the records are written and no registry entry is made.
  - **Existing `.json`:**
    - a non-imported `.json` placed beside the first report (with a hand-made finding at `x.ts:10`) is byte-identical after `--write`;
    - stdout says `skip — <name>.json exists`;
    - the second report's *Still open* row at `x.ts:11` carries that finding's id.
  - **Interrupted run:**
    - run `--write` on a one-report repo whose findings sit at `x.ts:10-30` and `x.ts:200`, same dimension (so tier 3 cannot match);
    - add a second report whose *Still open* row reads `x.ts:25`;
    - run `--write` again;
    - the second record's row has the first record's id;
    - the first `.json` is byte-identical to before.
  - **Failure stops the chain:**
    - in three reports where the second has no report card, the first is written and the second and third are not;
    - stderr names the second file and `no report card`;
    - exit 1.
    - With two `--repo`s where the first fails, the second is still written.
  - **Out-of-folder prior:**
    - the oldest root report's header links `[pkg/audits/<day>-audit.md](../pkg/audits/<day>-audit.md)`;
    - `pkg/audits/<day>-audit.json` is written with `scope: 'pkg'` and `repo` equal to `<repo>/pkg`;
    - the root report's `priorReport` is `pkg/audits/<day>-audit.md`;
    - its still-open row carries the scoped finding's id and firstSeen;
    - the registry holds only the root.
    - With a link to a missing file, stderr has `prior pkg/audits/<day>-audit.md not found` and the chain starts at the root.
    - A bare `Prior report: pkg/audits/<day>-audit.md` with no link resolves relative to `--repo` the same way.
    - A link resolving outside `--repo`: a tmp tree with `inner/audits/<root>.md` linking `../../elsewhere/audits/<day>-audit.md`, which exists,
      and `--repo <tmp>/inner` → the `not found` warning, no `.json` beside the outside file, and the root record's `priorReport` is `null`.
    - The scoped prior itself names `pkg/audits/<earlier>-audit.md` as its prior → both `.json` files are written with `scope: 'pkg'`, the later
      scoped record's `priorReport` is `audits/<earlier>-audit.md` (relative to its `repo`, `<repo>/pkg`), and one finding keeps its id and
      firstSeen across both hops into the root record.
    - A scoped prior whose `.json` already exists → skipped, loaded as predecessor, file byte-identical.
  - **Edge cases:**
    - a missing `--repo` path → exit 1, with the error naming it;
    - a repo with no `audits/` → stdout `no legacy reports`, exit 0, and registered under `--write`;
    - a chain stopped on its first report → not registered;
    - an unreadable `registry.json` (write `{`) → one warning line, records written, exit 0;
    - an existing `.json` predecessor holding `{` → that report's successor fails, stderr names the `.json`, later reports are not written,
      exit 1;
    - no `--repo` → exit 2; an unknown flag (`--force`) → exit 2;
    - every report already has a `.json` → all skipped, repo registered under `--write`, exit 0.
- [ ] **Step 2: Run** `node --test skills/audit/test/import-legacy.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement `main`** per the spec's *CLI* section and its *A prior outside `<repo>/audits/`* section:
  - **Discovery:** the board's `RECORD_RE` (copy the pattern; the server's copy is TypeScript), with extension `md`.
  - **Atomic write:** a temp file in the same folder, then rename.
  - **Existing `.json` files:**
    - a non-imported `.json` is loaded as the predecessor as-is, with empty aids;
    - an imported `.json` is also loaded from disk as the predecessor's findings; its `.md` is re-parsed (through `buildRecord`, same chain) only
      to recover the aids, keyed by the on-disk ids;
    - in both cases the file on disk is never rewritten.
  - **Dry-run line per report:** the target, overall grade, dims run / skipped, counts by status, the `unparsed` count, then each warning, indented.
    The wording is the builder's; the tests assert only the substrings listed above.
- [ ] **Step 4: Run** `pnpm run test:skill`. Expected: every skill test passes, the existing suites included.
- [ ] **Step 5: Commit** `feat(import): import-legacy CLI, docs and registration`.

### Task 5: Verify against the real reports, on copies

The real repos are main checkouts. Writing `.json` files into them is held for the user (autopilot), so this task runs on copies.

- [ ] **Step 1: Copy** into the scratchpad, keeping relative paths:
  - `audits/*.md` of brickwright, claude-agents-dashboard, ixray and lookout;
  - ixray's `apps/web/audits/2026-09-03-audit.md`.
- [ ] **Step 2: Dry run** across all four copies. Expected:
  - 22 reports listed;
  - no `validateRun` error;
  - exit 0.
  Record each report's `unparsed` count and warnings in the final report. For every warning, open the report line it points at:
  - a layout the parser should read → fix it in Task 2's parser, with a test, and re-run;
  - genuinely free prose → leave it.
- [ ] **Step 3: `--write`** on the copies with `AM_HOME` set to a scratch home. Run the built board against that home and those copies. Check in a
  browser that:
  - Overview shows four rows with grades;
  - Trends for claude-agents-dashboard charts ten runs;
  - the aging list shows `server/lib/scan.ts` first seen in August.
  Build with `pnpm run build`. Start `node dist/server/src/main.js` with `PORT` set to a free port and `AM_HOME` and `AM_PROJECTS_ROOT` set to the
  scratch paths. Record the pid and stop only that pid afterwards.
- [ ] **Step 4: Commit** any parser fixes from Step 2. Each carries its own test, and goes in as its own `fix(import): …` commit.
