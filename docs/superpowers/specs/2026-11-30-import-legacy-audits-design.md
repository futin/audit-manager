# Import legacy audit reports into run records — design

Status: draft, 2026-11-30 (approach and the scoped-prior question decided by the user). Branch `feat/import-legacy-audits`.

## Intent

The board (phase 1, merged in #2) reads only run records — `audits/<date>[-N]-audit.json`, schema 1 (`docs/subsystems/run-json.md`) — plus the registry. Every
audit written before run records existed is a markdown report only, so the board counts those reports ("K markdown-only reports, no run record") and
charts nothing from them. Today that is 21 reports across four repos: brickwright (2), claude-agents-dashboard (10), ixray (4), lookout (5). None of
the four is registered either, so the board shows none of them.

The user wants both: the four repos on the board now, **and** their history — how grades and open findings moved from August to November — on the
Trends view. A fresh `/audit` would give the first but not the second, so the old reports are converted into run records.

## Goals

- A zero-dependency script that turns each legacy `<date>[-N]-audit.md` into a schema-1 run record beside it, `<date>[-N]-audit.json`, that passes
  `validateRun` and that the board renders with no board change.
- Grades, C / I / M counts, overall grade, dimensions run and skipped, tier, census topline, *Not covered* bullets and every finding the report lists
  (with its status) come across.
- A finding that stays open across several old reports keeps **one id and its first-seen date** along the chain, so Trends' aging list and per-run
  history follow it.
- The repo is registered with the board as part of the same run.
- Re-runnable and safe: dry run by default, never overwrites an existing `.json`.

## Non-goals

- Recovering what the markdown never held: cost, coverage buckets, per-dimension mode, cited-file versions. Those stay empty (see the field table).
- Any board change. The board already tolerates a run with no cost, no mode, no buckets and no commit (all read through `?.` / `?? null`), and the Run
  view shows the `.md` beside the record, which is the original report.
- Rewriting or touching the markdown reports.
- Converting reports written after run records existed — they already have a `.json`.

## Anti-goals

- **A record that claims more than the report said.** Every value comes from the report text; anything not stated is `null`/empty, never inferred
  (no guessing a commit from prose, no recomputing a grade).
- **Silently dropping a finding.** A line inside a findings section that the parser cannot read goes into the record's `unparsed` (the board already
  shows those under *Refuted*, marked `unparsed`) and is counted in the dry-run output.
- **Clobbering a real record.** An existing `.json` sibling is never replaced, whoever wrote it.

## Constraints

- Zero-dependency Node ESM, built-ins only; lives in `skills/audit/` beside the scripts it reuses (`runjson.mjs` `validateRun`, the constants
  `STATUSES` / `SEVERITIES` / `CARRIED_REASONS`, `census.mjs` `DIMENSIONS`, `register.mjs` registry helpers).
- CLI main guard resolves `process.argv[1]` through `fs.realpathSync` before comparing with `import.meta.url` (the skill is reached through a symlink).
- `docs/subsystems/run-json.md` is the schema's source of truth: the one new field (`imported`) is added there first. `skills/audit/references/dimensions.md` is
  not touched.
- Tests run under `npm test` (`node --test`); fixtures are built in tmpdirs via `skills/audit/test/helpers.mjs`.
- The script runs on the host. The board stays read-only toward audited repos.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Deterministic converter script, `import-legacy.mjs` | One parser for three finding layouts to write and test. In return: free to run, identical output every run, provable against real reports, re-runnable. The legacy format is frozen, so the parser never chases a moving target. |
| B | `/audit import` mode: Claude reads each report and writes the JSON, checked by `validateRun` | Copes with prose drift, but costs tokens per report, differs run to run, and nothing proves it read every finding. |
| C | Board parses markdown on the fly | No files written, but two sources of truth forever and it breaks "the board reads only run.json". |

The user picked A.

## Design

### CLI

```
node skills/audit/import-legacy.mjs --repo <path> [--repo <path> …] [--write] [--no-register]
```

- **Dry run by default.** Prints, per report, oldest first: the `.json` it would write (or `skip — <name>.json exists`), the overall grade, the
  dimensions run / skipped, finding counts by status, the `unparsed` count, and any warning (below). Writes nothing and registers nothing.
- `--write` writes each record (atomic: temp file in `audits/`, then rename) and, unless `--no-register`, registers the repo with scope `.` through
  `register.mjs`'s exported helpers — same registry file, same `AM_HOME` override.
- Reports considered: `<repo>/audits/` entries matching the board's `RECORD_RE` with extension `md` (`<day>[-N]-audit[-N].md`, i.e. the plain name,
  the same-day `-audit-2` and the merged-in `-2-audit`). **Order key:** date, then N — the number in either position, absent = 1 — then the filename
  as a string (so `<day>-2-audit.md` and `<day>-audit-2.md` on one day still get a fixed order).
- A report whose `.json` sibling already exists is skipped, but **its record is still loaded** as the chain's predecessor for the next report (ids
  carry forward from a real record too). A skipped record that carries `imported` also has its `.md` re-parsed for the matching aids that are not
  record fields (line ranges, `(was …)`), so an interrupted run that is re-run gives the same ids as one uninterrupted run.
- **A failure stops that repo's chain.** A report fails when it cannot be read, has no report card, its record fails `validateRun`, or its existing
  `.json` predecessor is unreadable. Then that report and every later report of the same repo are not converted, since their ids would chain from the
  wrong predecessor and an existing `.json` is never replaced. Earlier reports are written as usual, and the other `--repo`s carry on. The error
  names the file and the cause.
- Exit codes: `0` when every report converted or was skipped; `1` when any repo's chain stopped on a failure; `2` on usage errors (no `--repo`, an
  unknown flag).
- Edge cases, one line each:
  - A `--repo` that does not exist → error for that repo, exit 1, others carry on.
  - No `audits/` folder, or no matching `.md` in it → `no legacy reports` and nothing written. Exit 0. Registered with `--write` anyway, since the
    user named the repo.
  - Every report skipped because its `.json` exists → nothing written; registered with `--write`.
  - A chain stopped on its first report → the repo is **not** registered: it would show as a row with no record.
  - The registry cannot be read, or the save fails → one warning line, as `register.mjs`'s `main` does (`skills/audit/register.mjs:110,123`). The
    records stay written and the exit code is unchanged.

### Record fields

Unknowns follow one rule: the field is present with an empty value of its own type (`null`, `[]`, `{}`), never absent and never guessed. There are
two exceptions, both to match how the board reads records: a finding's `line` is omitted, not `null`, when the location has no line number, and
`census.loc` is `null`, not an object, when the total is unknown (see the table).

Header values and report-card cells are read **after stripping emphasis and code markup** (`**`, `*`, `` ` ``): `Tier: **deep**` (brickwright),
`**F**` grades (every ixray card), `**—**` (the scoped prior's skipped rows). Header labels themselves come in three dressings — `- **Tier:**`,
`**Tier:**`, and `Tier:` inside one `·`-separated paragraph — and all three are read the same way.

| Field | From |
|---|---|
| `schema` | `1` |
| `imported` | **New.** `{ from: "<md filename>", at: "<ISO timestamp of the import>" }`. Absent on records `/audit` writes. Added to `run-json.md` first. |
| `runId` | `<YYYYMMDD>T0000<NN>-nogit`, `NN` = the report's 0-based position among that day's reports in the order key above, two digits (`…T000000-nogit` for the day's first, `…T000001-nogit` for its second). Unique per repo, sorts in report order, matches the documented `-nogit` shape. A day with more than 100 reports is a failure for that report. |
| `repo` | the `--repo` path, realpath'd; for an out-of-folder prior, the folder holding its `audits/` (realpath'd), as a scoped `/audit` records it (`scope.mjs` runs from the package root) |
| `scope` | `.`; for an out-of-folder prior, that folder's path relative to `--repo` (`apps/web`) |
| `commit` | `null` |
| `date` | the filename's date |
| `tier` | `quick` / `deep` when the header's tier value starts with that word, else `null` |
| `serial` | `false` |
| `mode` | `{}` |
| `dims.run` | report-card rows with an `A`–`F` grade, in the fixed `DIMENSIONS` order |
| `dims.skipped` | report-card rows whose grade is `—`/`-`, `{ dim, reason }` with the row's note (`Skipped: ` prefix stripped) as the reason |
| `priorReport` | the chain predecessor's `.md` path relative to `repo` (`audits/<name>`; for the root report whose predecessor is an out-of-folder prior, `apps/web/audits/2026-09-03-audit.md`), `null` for the first |
| `reportPath` | `audits/<name>.md`, relative to the record's own `repo` |
| `overall` | `{ grade, bump }`: grade from the `Overall: X` line. `bump` is read from the **first sentence in that paragraph that mentions a bump**, ignoring any sentence that names another date (cad 2026-11-29 "On 2026-11-27 … bumped" is about an earlier run): true when it says the grade bumps / is bumped (brickwright 2026-10-24's second sentence "is bumped one letter"), false when it says no bump applies, or when no sentence mentions a bump *(builder check, review 1; my call)* |
| `census` | `{ files, loc, topLanguages, deadCode: null, stamps: [] }`, read **only from the text after the `Census:` / `Census topline:` label** up to the next header label (elsewhere "143 files changed" is not the census). `files` from "N files". `loc` is `{ total, source: null, docs: null }` when a total is known, and `null` otherwise: `total` comes only from an "N LOC" figure **not preceded by a language name**. In 8 of 21 headers the only "N LOC" belongs to one language (`ts 63,165 LOC`, `TypeScript 88,776 LOC`), and that is never recorded as the total. `loc: null` because the board's Run view prints `loc.total` whenever `loc` is an object (`client/src/views/Run/Facts.tsx:10-12`) and shows `–` for `null`. `topLanguages` are the `lang N` pairs as listed (up to five), with language names as written (`ts`, `TypeScript`, `MJS` all occur). `files` is `null` and `topLanguages` is `[]` when not stated *(builder check, review 1; my call)* |
| `notCovered` | the *Not covered* section's bullets, without `- ` |
| `unparsed` | see Findings |
| `cost` | `null` |
| `dimensions[dim]` | `{ grade, C, I, M, summary, buckets: null }` from the report card row: `C / I / M` parsed from that column, `summary` = the Note column. No `note` field. |
| `findings` | see Findings |

Counts and grades come from the report card as written, never recomputed from the parsed findings: the report is the record of what that run graded.

### Findings

Section → status:

| Section | Status |
|---|---|
| Critical / Important / Minor findings | `new` |
| Still open from last audit | from its Status column, matched on the cell's **leading** words: `re-checked` (incl. `re-checked — merged into this run's …`) → `still-open`; `not re-checked — file unchanged` → `carried-unchanged`; `not re-checked — dimension not run` / `— auditor at line cap` → `carried-not-run` with that `reason`; anything else or no Status column → `still-open` |
| Resolved since last audit | `resolved` |
| Refuted | `refuted` |

In the Critical / Important / Minor sections a table's Status column means verification (`unverified`), not lifecycle, and is ignored. A *Still open*
row marked "merged into this run's …" is kept as its own `still-open` finding beside the `new` one it was merged into — that is what the report lists.

Line shapes, read as SKILL.md §3b reads a markdown prior (the importer is the same reading, extended to the Resolved and Refuted sections):

1. The 5-field line `Severity | dims | file:line | claim | evidence`: as a `### ` heading (August), as a plain paragraph line, or as a plain line under
   a `### file:line` or `### <n>. <title>` heading (ixray; the scoped prior). Bold- or backtick-wrapped lines (`**…**`, `` `…` ``) are unwrapped first.
   A **4-field** line (no evidence; cad 2026-08-27 *Refuted*) parses with `evidence` `""`.
   The entry's text up to the next entry supplies `failureScenario` (`Failure scenario` label), `verification` (`Verification`, `Verification (UPHELD)`,
   `Verification note (…)`, `Refutation` labels, or unlabelled text beginning `UPHELD` / `REFUTED`) and `fix` (`Fix` label). A label is bold or italic
   and ends in `.` or `:`. Several labels may share one paragraph (cad 2026-10-15): each runs up to the next label. An entry's `Dimensions:` paragraph
   (`bugs+architecture+tests`) replaces the line's dimension field, and so does the `counts toward a, b, c` list in a merged entry's `Also reported by`
   paragraph (ixray 2026-11-17, 2026-11-27) when every name in it is a known dimension.
2. A table row: columns located by header name — Severity, Dimension, Location / file:line, Claim, Evidence, Status — so order and extra columns do not
   matter. `evidence` from an Evidence column when there is one, else `""`. Cells are split on unescaped `|` only: `\|` is a literal pipe inside a
   cell (`recs\|all`, ixray 2026-11-27) and is kept as `|`. A body row whose cell count differs from its header's goes to `unparsed`.
3. The bullet list of older reports' *Still open*: `file:line`, claim and dimension from the bullet, wherever in the bullet they sit (lookout writes
   `(fe-be, Important)` at the end); severity when the bullet names one, else `Minor`.

Context that may fill a field the row lacks *(builder check; my call — each is stated by the report's structure, not guessed)*:

- **Severity from the section** when the row has none: the *Minor findings* section → `Minor` (ixray 2026-11-17's Minor table has no Severity column,
  ~37 rows), *Critical* → `Critical`, *Important* → `Important`. Never in *Still open* / *Resolved* / *Refuted*, which mix severities — there the
  §3b default applies (bullet: `Minor`; table/line with no severity: `unparsed`).
- **Line ranges**: `file:646-986` → `line` 646 (the range start), and the full range kept for matching.
- **Symbol locations**: `file:readTail` → `file` kept, `line` **omitted** (the board's `where()` tests `line === undefined`, so `null` would show as
  `file:null`; `client/src/views/Run/FindingDetail.tsx:6`, `client/src/views/Trends/AgingList.tsx:18`). Such a row matches only on match tier 3, or on
  tier 1 through its `(was …)`.
- **`(was file:line)`** in the location cell, the claim, the Status cell (`re-checked (was …)`, cad 2026-11-27 and 2026-11-29), or a bullet's
  `; was …` suffix → stripped from where it sits (a Status cell is then read without it) and kept as the finding's
  previous location, for matching only (not a record field).

Normalisation, all as §3b: `severity` with any suffix dropped (`Minor (unverified)` → `Minor`); `file` without backticks; `dimensions` split on `+`;
`cited` `[{ path: file }]` with no `v`. `failureScenario` and `verification` are `""` when the report gives none — the same as `runjson.mjs`
`runFinding` writes.

**Candidate lines.** Inside the seven findings sections, these are candidates:
- a table body row;
- a list bullet;
- a `### ` heading;
- a line holding three or more ` | ` separators;
- a paragraph that opens with a bold, numbered lead (`**1. …**`, as in the scoped prior's *Refuted*).

A candidate that does not yield a finding by the shapes above goes to `unparsed` verbatim, so no finding-shaped entry vanishes. A row is also not a
finding when its dimension or file cannot be read, or its severity can be neither read nor filled as above. Two cases are not candidates and never
go to `unparsed`: a `### file:line` or `### <n>. <title>` heading followed by a 5-field line, because that line is the entry; and the entry's own
labelled paragraphs. Everything else is not a candidate either: prose, `None.`, table headers and separator rows.

### Ids and first-seen across the chain

Each repo's reports are processed oldest first; each record's predecessor is the previous report's record (imported now, or an existing `.json`).

Only *Still open* and *Resolved* rows are matched: by definition they are the predecessor's findings. *Refuted* rows are this run's own new lines
that the skeptic rejected, and `new` rows are new — neither is matched *(builder check; my call)*.

A row is **matched** to an **open** predecessor finding (status `new`, `still-open`, `carried-unchanged` or `carried-not-run`), trying these in order
and taking the first that hits *(builder check; my call)*. Strict ±3 alone left ~49 of the chain's *Still open* rows unmatched, because the legacy
authors moved rows to the current line — including the oldest open finding (cad `scan.ts` 164 → 175 → 198 → 206 → 198 → 197).

1. Its `(was file:line)` names the predecessor finding (same file, line within ±3). This is SKILL.md §4's second clause and may name a different file.
2. Same file and the lines are within ±3, or the two line ranges overlap. This is SKILL.md §4's first clause, widened to ranges.
3. Same file and a shared dimension, and the predecessor has **exactly one** unmatched open finding in that file and dimension. This rule is sound
   only because a *Still open* / *Resolved* row is a predecessor finding by definition. It never applies to a `new` row.

**Each tier runs over all still-unmatched rows (*Still open* and *Resolved* together) before the next tier starts.** Rule 3's "exactly one" counts
the predecessor's findings that are still unmatched after tiers 1 and 2. Example: 2026-10-24 has two architecture findings in lookout's
`bootstrap.ts`, at `:114` and `:147`. In 2026-10-31, `:114` comes back as a *Resolved* row and `:178` as a *Still open* row, listed first. With
per-row tiers, `:178` would reach tier 3 while both predecessor findings are still unmatched, and match neither. With tiers across rows, the
*Resolved* `:114` matches in tier 2 first, which leaves `:147` as the one candidate for `:178` in tier 3. Ties within a tier
go to the nearest line, then to the first row in report order. Each predecessor finding is matched at most once.

- A matched finding takes the predecessor's `id` and `firstSeen`.
- An unmatched finding gets `F-<runId>-<n>`, with n counting from 1 in report order. Its `firstSeen` is:
  - this report's date for a `new` or `refuted` finding;
  - the predecessor's date for an unmatched *Still open* / *Resolved* row (it was open then, by definition), or this report's date when there is no
    predecessor.
- A match is never made by position. Unmatched *Still open* / *Resolved* rows are counted per report in the dry-run output.

### Findings a partial run did not look at

Some legacy runs covered only some dimensions: lookout 2026-10-15-audit-2 ran fe-be and bugs only, and 2026-10-20 ran bugs and security only. Their
reports do not mention the predecessor's open findings in the other dimensions, so a plain import would make those findings vanish (lookout's open
count would go 18 → 12 → 4 → 27).

**My call:** the importer does what `/audit`'s `reconcile.mjs` does. Every open predecessor finding that this report's rows did not match, and whose
dimensions are all outside `dims.run`, is written into this record as `carried-not-run` with reason `dimension not run`. It keeps its id, firstSeen,
severity, file, line, claim and evidence. Because the carried finding is in the record, the next hop sees it as open too, so the carry extends as far
back as the chain needs. This derives from the chain's own records and not from the report's prose, so it is no guess. Carried findings come after
the report's own findings and are not counted on the card: the card counts only `new`, `still-open` and `carried-unchanged`.

An unmatched open predecessor finding with at least one dimension **inside** `dims.run` is not carried: that dimension ran, and the report did not
list the finding as still open. The run therefore dropped it, and the record follows the report.

### Effect on the next `/audit`

Once a `.json` sits beside the newest report, SKILL.md §3b reads it as the prior instead of the markdown. Its findings carry no `v`, so
`reconcile.mjs` routes every one of them to its auditor — the same thing that happens with a markdown prior today. No skill change; one sentence in
`run-json.md` under `imported` says so.

### Warnings (dry run and write)

Printed per report, never fatal:

- the report card's C / I / M totals per dimension differ from the parsed `new` + `still-open` + `carried-unchanged` findings for that dimension
  (run-json's own counting rule; `carried-not-run` is excluded). A mismatch is a sign the parser missed or misread lines; the card's numbers are
  still the ones recorded;
- *Still open* / *Resolved* rows that matched no predecessor finding;
- `unparsed` is non-empty;
- the header names no tier / census figures.

### Docs

- `docs/subsystems/run-json.md`: the `imported` field, and a sentence on how an imported record differs (empty cost, mode, buckets, versions; `-nogit` runId).
- `README.md`: a short "Import older audits" section — the command, dry run first, then `--write`.

## Acceptance

- Unit tests with fixtures copied from real reports, one per layout: an August `###`-heading report (claude-agents-dashboard 2026-08-27), a plain-line
  report (ixray), a table report (lookout), plus one with the bullet-list *Still open* section and one with a `—` skipped row. Exact cases:
  - each fixture's record passes `validateRun`; `dims.run`, `dims.skipped`, `overall.grade` and every dimension's grade and `C/I/M` equal the card;
  - a `Minor (unverified)` row yields severity `Minor`; a `fe-be+architecture` row yields `["fe-be", "architecture"]`;
  - a *Still open* row at `x.ts:12` matches a predecessor finding at `x.ts:14` (same id, same firstSeen); with two predecessor findings in `x.ts`
    and that dimension, a row at `x.ts:20` matches neither one at `x.ts:12` nor one at `x.ts:30`; with exactly one, at `x.ts:30`, it matches;
  - a row `x.ts:40 (was y.ts:10)` matches a predecessor at `y.ts:11`; a row at `x.ts:100-120` matches a predecessor at `x.ts:110`;
  - a *Refuted* row at the same file:line as an open predecessor finding gets a fresh id;
  - a predecessor's open `tests` finding is carried as `carried-not-run` / `dimension not run` into a report whose `dims.run` lacks `tests`, and
    again into the report after it; it is dropped once a report runs `tests` without listing it;
  - a Minor table with no Severity column yields `Minor` rows; a 4-field line yields evidence `""`; `file:646-986` yields line 646; `file:readTail`
    yields a finding with no `line` key;
  - `bump` is true for "is bumped one letter" in the paragraph's second sentence (brickwright 2026-10-24), false for "no bump applies", and false
    when the only "bumped" sits in a sentence naming another date (cad 2026-11-29);
  - a census `ts 63,165 LOC` with no other LOC figure yields `census.loc` `null`; "143 files changed … Census: 1212 files" yields `files` 1212;
  - `Tier: **deep**` yields tier `deep`; a card cell `**F**` yields grade `F`;
  - tier order across rows: a predecessor holding `b.ts:114` and `b.ts:147` (same dimension), with a *Still open* row `b.ts:178` listed before a
    *Resolved* row `b.ts:114`: the `:114` row takes the `:114` finding's id, and `:178` takes the `:147` finding's id;
  - a *Still open* row `x.md:191` whose Status reads `re-checked (was y.md:38)` matches a predecessor at `y.md:38` and has status `still-open`;
  - a table row whose claim holds `recs\|all` keeps `recs|all` in its claim and reads its Status column correctly; a row with one cell too many
    lands in `unparsed`;
  - a backtick-wrapped 5-field line under `### 1. <title>`, a paragraph holding both `**Failure scenario.**` and `**Verification note (UPHELD).**`,
    and an unlabelled `REFUTED — …` paragraph each parse into the right fields; a `**1. `x.ts:1` — "claim" (architecture).**` *Refuted* entry that
    fits no shape lands in `unparsed`;
  - a chain whose second of three reports has no report card: the first is written, the second and third are not, the exit code is 1;
  - re-running after an interrupted `--write` (first record written, its `.md` holds `x.ts:10-30`, the second report's row reads `x.ts:25`) yields the
    same ids as one uninterrupted run;
  - two same-day reports `<day>-2-audit.md` and `<day>-audit-3.md` get runIds `…T000000-nogit` and `…T000001-nogit`;
  - a `--repo` with no `audits/` prints `no legacy reports`, exit 0;
  - Status `not re-checked — dimension not run` → `carried-not-run` with reason `dimension not run`;
  - `2026-10-15-audit.md` → runId `20261015T000000-nogit`, `2026-10-15-audit-2.md` → `20261015T000001-nogit`, and the second's predecessor is the
    first;
  - an existing `.json` is not overwritten, and its finding ids carry into the next imported report;
  - dry run writes no file and leaves the registry untouched; `--write` registers the repo, `--no-register` does not;
  - a garbled findings row lands in `unparsed`, verbatim.
- Run against the four real repos in dry run: all 22 reports (21 under `audits/` plus ixray's scoped prior) convert with no `validateRun` error. Card-vs-parsed mismatches and `unparsed` lines are
  listed for the user before `--write` is run.
- After `--write`, the board's Overview shows all four repos with grades and Trends charts their history (checked in the browser).

## A prior outside `<repo>/audits/` (user's decision, 2026-11-30)

ixray's `audits/2026-11-06-audit.md` names `apps/web/audits/2026-09-03-audit.md` as its prior. That scoped report sits outside the folder the script
scans, and 31 of the November report's `re-checked` *Still open* rows come from it. The user picked: **use it as the chain's predecessor, and give it
no board row of its own.**

- When the chain's **oldest** report has a header `Prior report:` naming a `<date>[-N]-audit.md` that exists elsewhere in the repo, the importer
  converts that report too. It writes the record beside that report, as `apps/web/audits/2026-09-03-audit.json`, with `scope` set to the folder's
  path relative to the repo (`apps/web`). For `repo`, `reportPath` and the root report's `priorReport`, see the field table.
- The prior is found from the header's markdown link target, resolved relative to the report's own folder:
  `[apps/web/audits/2026-09-03-audit.md](../apps/web/audits/2026-09-03-audit.md)` in `audits/` resolves to `<repo>/apps/web/audits/…`. When the
  header has no link, the bare path is resolved relative to `--repo`. A resolved path outside `--repo`, or one with no file, gives the warning
  `prior <path> not found`. The chain then starts at the oldest root report, as if no prior were named.
- That record is the predecessor of the oldest root report, so ids and firstSeen carry across the scope boundary, and that report's `priorReport`
  names it.
- The scoped folder is **not registered**. Only `--repo` itself is registered, with scope `.`. A one-run row frozen in September would only clutter
  the board.
- The prior's own header `Prior report:` is followed the same way, so a chain of out-of-folder priors resolves. The same skip-if-`.json`-exists and
  dry-run rules apply.
- Acceptance adds a case: a fixture repo whose oldest root report names `pkg/audits/<day>-audit.md` gets that report converted with `scope: "pkg"`,
  the root report's still-open row inherits the scoped finding's id and firstSeen, and the registry gains only the root.

## Left to the builder

Regexes and module layout (including whether the §3b reading is factored into a helper shared with nothing else yet), output formatting, and the
exact wording of warnings.
