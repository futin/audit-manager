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
- `conventions.md`: the conventions brief, which the orchestrator still writes.
- `lists/<dim>.txt`: written by the orchestrator only for a dimension the ledger did not shard. That is the quick tier, or a deep dimension whose
  `shards` is null. Its text is spliced as the file list verbatim, including the directory shards and their enumeration line.

The skill's own `references/dimensions.md` is read beside the script.

**Output.** One dispatch file per dimension, or per shard, with the same names, order and pieces SKILL.md step 3 lists today: frame, conventions,
severity rubric, dimension section, three splices, and the CodeGraph line when `<repo>/.codegraph/` exists. The script prints one line per file:
`<path> <bytes>`.

**Existing files.** A dispatch file that already exists is kept and printed as `kept`. On resume, the saved files are the shard plan (SKILL.md §0), so
a re-run must never rewrite them.

**Missing inputs.**

- A missing input file or a failed run of the script exits non-zero with the missing path.
- A dimension needing a `lists/<dim>.txt` that is absent is reported by name, and no file for that dimension is written. The files for the other
  dimensions are still written.

**Census excerpt.** The census map table in SKILL.md moves into the script as one exported constant, and the SKILL.md table is replaced by a pointer to it.

- The excerpt keeps the census's nesting, plus the top-level `git` flag and every `errors.<section>` key that covers a mapped field.
- Inside an array, each object is serialised on one line; everything else is indented by 1.

**Tests shard trim.** In a `tests` dispatch with more than one shard, `tests.coverage` keeps a row when either:

- its `path` is on the shard's file list, or
- its file stem equals the stem of a test file on the list. The stem is the basename minus every extension and minus a `.test` / `.spec` part, and
  `isTestFile` from `test-paths.mjs` decides what a test file is.

The excerpt then adds `tests.coverageScope: {"kept": <n>, "total": <n>}`. `tests.plan`, including `counts`, stays whole.

A single-shard or unsharded `tests` dispatch is unchanged.

`references/dimensions.md` gets one sentence in the tests section's *Census fields you receive*: with `tests.coverageScope` present,
`tests.coverage` lists only your shard's files and their pairs. A file it does not list but `tests.plan` covers is another shard's file, not an unplanned
one.

**Known findings.** The script builds the 5-field lines from `priors-routed.json` (route `auditor`, matching `dim` and `shard`) and the prior's
findings. It escapes `|` in the claim outside backtick pairs, puts the evidence in raw (`-` when the evidence is empty), and writes `none` when nothing
is routed to the dispatch. These rules are the ones SKILL.md 3b states today.

**Deep ledger file list.** The deep ledger file list is unchanged:

- `Tier:`, then the heading, then the paths with their tags, then the tags paragraph verbatim with `<S>`/`<D>` filled in.
- For an empty `shards`, the text "the census found no signals".

## SKILL.md changes

- **Step 3:** run the script after 3b, then dispatch one Agent call per printed path. Remove the "short script" instruction and the census-excerpt map
  table. Keep the piece order as documentation of what the script writes.
- **Step 3b:** keep the known-findings format sentence, now as what the script writes.
- **Resume, §0:** the script keeps existing files, so re-running it is safe.

## Not in scope

- **Step 4's findings builder** (`build-findings.mjs`): it is the same kind of fix. It is left for a follow-up, once this has run once.
- **Quick-tier sampling:** the file lists stay in-model, because each template's sampling rule needs judgment. They arrive through `lists/<dim>.txt`.
- **Changing the 1M-context window or the orchestrator's model.**

## Tests (`skills/audit/test/dispatch.test.mjs`, fixture `$STATE` in a tmpdir)

- **Two-shard tests dimension.** A coverage row for a listed source file is kept, a row paired by a listed `*.test.mjs` is kept, and an unrelated row is
  dropped. `coverageScope` counts are right, and `plan.counts` is whole.
- **One-shard tests dimension:** `tests.coverage` is whole and there is no `coverageScope`.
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
