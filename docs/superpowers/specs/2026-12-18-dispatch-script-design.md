# `dispatch.mjs` — the skill assembles its own dispatch files — Design

**Status:** draft, 2026-12-18. Branch `fix/trim-tests-dispatch`.

## Why

Deep run bde56b30 (audit at a1b5cfa, PR #242), the first one after the dispatch budget (#241):

- **The orchestrator writes its own dispatch builder on every run.** SKILL.md step 3 says "splice the pieces with a short script", so the orchestrator
  wrote `build-dispatch.mjs` (~200 lines) in its scratchpad, then `build-findings.mjs` for step 4. That is model output it pays for in every later turn,
  and a script no test has ever run. The orchestrator started at 77k context, peaked at 216k over 162 turns and compacted once mid-run (202k output tokens).
- **The tests dispatch carries the whole coverage table into every shard.** Its census excerpt (`tests` whole plus `meta.churnTop`) held one
  `tests.coverage` row per in-scope source file: 2,410 lines (46k chars) of a 63k-char dispatch. All six tests shards got the same table, though each reads
  only its own ~20–37 files. The tests auditors had the four highest peaks of the run: 191–214k.

## Goal

1. A tested `skills/audit/dispatch.mjs` writes every `$STATE/dispatch-*.md` file. Step 3 tells the orchestrator to run it, not to write a builder.
2. A sharded `tests` dispatch carries only the coverage rows its shard needs.

The auditor receives the same text as today, apart from goal 2 and the excerpt's whitespace.

## Behaviour

**CLI.** `node "$CLAUDE_SKILL_DIR/dispatch.mjs" --state "$STATE" [--prior <prior .json>]`. It takes `--prior` from step 3b, the same path given to
`reconcile.mjs`, and runs after `reconcile.mjs`. Flags use `parseCli` and the main is guarded by `isMain` (see CLAUDE.md).

**Inputs.** All inputs are read from `$STATE`:

- `manifest.json`: `repo`, `tier`, `dimensions`.
- `census.json`.
- `scope.json`: per dimension `shards`, the buckets and their counts.
- `priors-routed.json`.
- `conventions.md`: the conventions brief, which the orchestrator still writes. Its shape is the body only: the lines under the heading, with no
  heading. The script writes the `### Documented conventions — NOT defects` heading itself. An empty file is an error: the brief is at least the
  line "none written".
- `lists/<dim>.txt`, or `lists/<dim>-<k>of<m>.txt` per shard: written by the orchestrator only for a dimension the ledger did not shard. That is the
  quick tier, or a deep dimension whose `shards` is null. Each file holds the paths or directories one per line, plus, for a by-directory dimension,
  the enumeration line SKILL.md gives. The script writes the `Tier:` line and the `#### Resolved file list (<N> files)` heading itself, with `<N>` the
  file's non-empty line count. For a by-directory list, the heading reads `#### Resolved directory list (<N> directories)`.
  - `m` is taken from the `-<k>of<m>` filenames. The files must be `k` = 1..`m` with one `m`; anything else is an error for that dimension.
  - A plain `lists/<dim>.txt` gives one plain dispatch file. A `lists/<dim>-<k>of<m>.txt` set gives `m` shard files, with `Shard <k> of <m>` in the
    frame.
  - An empty list file is an error for that dimension.

The skill's own `references/dimensions.md` is read beside the script.

**Output.** One dispatch file per auditor-dispatched dimension, or per shard, with the same names, order and pieces SKILL.md step 3 lists today: frame,
conventions, severity rubric, dimension section, three splices, and the CodeGraph line when `<repo>/.codegraph/` exists.

The script prints to stdout one line per file or skipped dimension, in `manifest.dimensions` order and then in shard `k` order:

- `wrote <path> <bytes>`
- `kept <path> <bytes>`
- `skip <dim> census-filed`

**Census-filed `tests`.** `manifest.dimensions` also holds a dimension the orchestrator files from the census itself, with no auditor (SKILL.md §0 and
step 2). Today that is only `tests` when neither `tests.testFileCount > 0` nor `tests.testDirs` is non-empty. The script applies that same test: such a
`tests` gets no dispatch file and the `skip` line, and needs no list file.

**Existing files.** A dispatch file that already exists is kept and printed as `kept`; only missing files are written. Every file is written to a temp
file in `$STATE` and then renamed, so a killed run never leaves a truncated file that a re-run would keep.

Both sources of a file list are fixed for the run: `scope.json` and the list files. So a missing shard file is rewritten byte-identical to what its
siblings were planned with. This replaces SKILL.md §0's "fewer than `m` files and no shard block → delete them and re-plan" for script-written
dispatches: re-run the script instead.

**Failures.** The script exits 0 when every dispatch file it owes exists afterwards. Otherwise it exits 1, and each failure prints one line to stderr:
`dispatch: <dim>: <cause>`, or `dispatch: <cause>` when no dimension can be written.

| Cause | Scope | Orchestrator's next action |
|---|---|---|
| A missing or unparseable `manifest.json`, `census.json`, `scope.json`, `priors-routed.json` or `conventions.md` (named by path), or an empty `conventions.md` | whole run: nothing is written | fix the earlier step that writes it, re-run |
| An unknown flag, or a `--prior` path that is missing or not JSON | whole run: nothing is written (`parseCli` rejects the flag) | fix the call |
| A list file is needed but absent, empty or mis-numbered | that dimension only: the others are still written | write the list file(s), re-run |
| A deep-tier dimension is missing from `scope.json` | that dimension only | re-run step 2's scope, re-run |
| The dimension's `## <dim>` section, or `## Severity rubric`, is missing from `dimensions.md` | whole run: nothing is written | report: the skill is broken |

**Census excerpt.** The census map table in SKILL.md moves into the script as one exported constant, and the SKILL.md table is replaced by a pointer to it.

- The excerpt keeps the census's nesting, plus the top-level `git` flag and every `errors.<section>` key that covers a mapped field.
- Inside an array, each object is serialised on one line; everything else is indented by 1.

**Tests shard trim.** This applies only to a `tests` dimension the ledger sharded into more than one shard (`scope.json` `shards.length` > 1). For each
shard, `tests.coverage` keeps a row when either:

- its `path` is on the shard's file list, or
- `stem(path)` equals `stem(t)` for some path `t` on the list with `isTestCodeFile(t)` true (`test-paths.mjs`). `isTestCodeFile` excludes fixtures,
  which hold another repo's files.

`stem(p)` takes the basename of `p`, cuts it at its first `.`, and lower-cases it. So `test/client/date-picker.test.tsx` → `date-picker` and
`skills/audit/scope.mjs` → `scope`.

- A test file whose stem matches no row adds nothing. Its source's row, if any, stays in whichever shard lists that source.
- A stem matching rows in several directories keeps them all: one extra row costs less than a missed pair.
- `tests.plan`, including `counts`, stays whole.

The excerpt adds `tests.coverageScope: {"kept": <n>, "total": <n>}`. Right after the closing fence of the JSON block, the script writes this paragraph
verbatim:

> `tests.coverage` above is cut to this shard: it lists your files and the sources your test files pair with by name (`kept` of `total` rows). A source
> file it does not list belongs to another shard's coverage rows, not to a repo without a tests-sync plan: your file list is your scope.

A `tests` dispatch with one shard, a by-directory or quick-tier `tests` dispatch, or a census without `tests.coverage` keeps `tests.coverage` whole.
It gets no `coverageScope` and no paragraph.

`references/dimensions.md` is **not** changed. The note rides in the census-excerpt splice, so the tests section's `templateHash` (`ledger.mjs`
`templateHash`, which hashes the rubric plus the dimension's section) stays the same. The next deep run then does not see every tests ledger entry as
`stale`.

**Known findings.** The script builds the 5-field lines from `priors-routed.json` (route `auditor`, matching `dim` and `shard`) and the prior's
findings. It escapes `|` in the claim outside backtick pairs, puts the evidence in raw (`-` when the evidence is empty), and writes `none` when nothing
is routed to the dispatch. These rules are the ones SKILL.md 3b states today.

Edge cases:

- **An entry without `shard`** (`reconcile.mjs` sets none for a by-directory dimension): it goes to every dispatch of its `dim`. This matches what
  the orchestrator's own builder did.
- **`shard: 1` on a single-shard dimension:** it goes to the plain `dispatch-<dim>.md`.
- **An `auditor` route whose `id` is not in the prior's findings:** whole-run failure, `dispatch: prior has no finding <id>`. Routing and prior
  disagree, so something upstream is wrong.
- **An `auditor` route with no `--prior` given:** whole-run failure, `dispatch: --prior is required: <n> findings routed to auditors`.
- **No `auditor` route at all, with or without `--prior`:** every dispatch gets `none`. On a first audit, `reconcile.mjs` wrote `[]`.

**Deep ledger file list.** The deep ledger file list is unchanged:

- `Tier:`, then the heading, then the paths with their tags, then the tags paragraph verbatim with `<S>`/`<D>` filled in.
- For an empty `shards`, the text "the census found no signals".

## SKILL.md changes

- **Step 3, inputs:**
  - Write `$STATE/conventions.md` (the brief's body, no heading).
  - For every dimension the ledger did not shard, write its `lists/` file(s) in the shapes above.
  - Then run the script after 3b.
- **Step 3, dispatch:** dispatch one Agent call per `wrote`/`kept` path whose `### <dim>` (or `### <dim> · shard <k>/<m>`) block is not yet in
  `findings-raw.md`, as §0 already says for resume.
- **Step 3, removals:** remove the "short script" instruction and the census-excerpt map table. Keep the piece order as documentation of what the
  script writes.
- **Step 3b:** keep the known-findings format sentence, now as what the script writes.
- **§0:**
  - Add `conventions.md` and `lists/` to the state inventory (SKILL.md line 61).
  - Replace "fewer than `m` files and no shard block → delete them and re-plan" with "re-run `dispatch.mjs`: it writes only the missing files".
- **`skill-doc.test.mjs`:** its test "step 3's census excerpt hands the docs auditor docs.plan and docs.planError…" slices the SKILL.md table this
  removes. Move it to `dispatch.test.mjs`, asserting on the exported map constant's `docs` entry and on a written docs dispatch.

## Not in scope

- **Step 4's findings builder** (`build-findings.mjs`): it is the same kind of fix. It is left for a follow-up, once this has run once.
- **Quick-tier sampling:** the file lists stay in-model, because each template's sampling rule needs judgment. They arrive through `lists/<dim>.txt`.
- **Changing the 1M-context window or the orchestrator's model.**

## Tests (`skills/audit/test/dispatch.test.mjs`, fixture `$STATE` in a tmpdir)

- **Two-shard tests dimension.**
  - A coverage row for a listed source file is kept.
  - A row paired by a listed `test/x/Foo.test.mjs` (stem `foo`, row `src/foo.mjs`) is kept.
  - A row paired only by a listed fixture `test/fixtures/bar.test.mjs` is dropped.
  - An unrelated row is dropped.
  - `coverageScope` counts are right, `plan.counts` is whole, and the verbatim paragraph follows the fence.
- **One-shard tests dimension:** `tests.coverage` is whole, with no `coverageScope` and no paragraph.
- **Census-filed tests** (`testFileCount` 0, `testDirs` empty, `tests` in the manifest): no file, the `skip tests census-filed` line, exit 0.
- **By-directory sharded lists:** `lists/fe-be-1of2.txt` and `-2of2.txt` give two shard files with `Shard k of 2` frames.
  - An unsharded known finding appears in both.
  - `lists/fe-be-1of2.txt` alone (mis-numbered) fails that dimension, exit 1, and the others are still written.
- **Failures:**
  - A missing `census.json` → exit 1, nothing written.
  - An `auditor` route without `--prior` → exit 1 with its message.
  - A routed id absent from the prior → exit 1.
- **Resume:**
  - With one of three shard files deleted, a re-run writes only that one, byte-identical to the first run's.
  - Leftover temp files are never printed as `kept`.
- **`docs` excerpt** (moved from `skill-doc.test.mjs`): it carries `docs.plan` and `docs.planError` when the census has them.
- **Excerpt fields per dimension**, checked for at least two dimensions (`runtime` mixed paths, `security` whole section): only the mapped fields plus
  `git`. An `errors.meta` key is carried when a mapped field is from `meta`.
- **Known findings:** a claim with `|` outside and inside backticks, an empty evidence becoming `-`, and a finding routed to shard 2 appearing only in
  shard 2's file. A dispatch with nothing routed gets `none`.
- **Ledger file list:** the tags and the `<S>`/`<D>` paragraph match `scope.json`, and an empty `shards` gives the no-signals line.
- **`lists/<dim>.txt`** is spliced verbatim for a null-shards dimension. If it is missing, that dimension is reported and the others are still written.
- **Existing dispatch file:** it is kept byte-identical and printed as `kept`.
- **`.codegraph/` present:** the CodeGraph line is appended.
- **Structure:** each dispatch contains the rubric and its own `## <dim>` section once, and no other dimension's section.

## Success

- The next deep run's orchestrator writes no dispatch builder.
- A tests shard dispatch on this repo is ~20k chars, down from ~63k.
