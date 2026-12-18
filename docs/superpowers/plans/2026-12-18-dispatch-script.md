# `dispatch.mjs` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan states behaviour, signatures and exact test cases, never literal code** (user rule). Where it and the spec disagree, the spec wins:
> say so in your report.

**Goal:** a tested `skills/audit/dispatch.mjs` writes every `/audit` dispatch file. A sharded `tests` dispatch carries only its own coverage rows.

**Architecture:** the work splits in two:

- Pure functions build each piece: excerpt, coverage trim, known findings, file list, whole dispatch.
- A thin CLI reads `$STATE`, plans the files, writes the missing ones atomically and reports.

SKILL.md step 3 then tells the orchestrator to run the script instead of writing its own builder.

**Tech Stack:** zero-dependency Node ESM (built-ins only), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-18-dispatch-script-design.md`. Read it whole before Task 1: every rule below points into it.

## Global Constraints

- `skills/audit/` is zero-dependency Node ESM. The CLI guards its main with `isMain(import.meta.url)` and parses flags with `parseCli` (`skills/audit/cli.mjs`).
- `skills/audit/references/dimensions.md` is **not** edited.
- Prose and comments wrap at 160 columns, commit bodies at 72. Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Code and comments cite `docs/subsystems/` or SKILL.md, never `docs/superpowers/`.
- Run only the touched suites (`node --test skills/audit/test/dispatch.test.mjs skills/audit/test/skill-doc.test.mjs`). Never the whole `pnpm test`.

## Review Focus

1. A real `dimensions.md` section in which a placeholder paragraph is missing or reworded. The splice must fail loudly, never silently drop a piece.
   Task 1 pins all eight real sections.
2. A claim holding `|` inside and outside backticks, and evidence holding `|`. Only the claim is escaped, and only outside backtick pairs.
3. A resume after a kill mid-write. A temp file is never mistaken for a dispatch file, and a re-run writes the missing file byte-identical.
4. A `tests` shard whose list holds only test files. Rows arrive by stem pairing; fixture test files pair nothing.
5. A dispatch whose census lacks a mapped field. The field is left out, never written as `null` or `{}`.

---

### Task 1: Pure builders in `skills/audit/dispatch.mjs`

**Files:**
- Create: `skills/audit/dispatch.mjs` (library half; the CLI comes in Task 2)
- Create: `skills/audit/test/dispatch.test.mjs`

**Interfaces — Produces** (all exported, all pure):

- `EXCERPT_FIELDS: Record<dim, string[]>`. Dotted paths, exactly the SKILL.md map table (SKILL.md ~line 465) for the seven auditor dimensions plus
  `db: ["db"]`. `docs` lists `docs.docs`, `docs.plan`, `docs.planError`.
- `censusExcerpt(census, dim) → object`. Only the mapped paths that exist, keeping their nesting, plus top-level `git`. It also carries every
  `errors.<section>` whose section is the first segment of a mapped path.
- `serializeExcerpt(obj) → string`. A fenced `json` block. Every object that is an element of an array goes on one line (`JSON.stringify` of that
  element); everything else is indented by 1.
- `stem(rel) → string`. The basename, cut at its first `.`, lower-cased.
- `trimCoverage(coverage, listPaths, knownFiles) → { rows, kept, total }`. Keeps the spec's three kinds of row, in their original order.
- `TESTS_TRIM_NOTE: string`. The spec's verbatim paragraph (spec **Tests shard trim**) with the spec's line breaks, each line prefixed `> `, exactly as
  the spec shows it.
- `TAGS_PARAGRAPH: (S, D) → string`. SKILL.md's tags paragraph (step 3, *Deep tier, from the ledger*), with its six lines, each prefixed `> `, `<S>`
  and `<D>` filled in.
- `selectKnown(routed, priorFindings, dim, k, m) → finding[]`. The prior findings routed to this dispatch, in `priors-routed.json` order.
  - Routes taken: `route === "auditor"`, `dim` matches, and `shard` is either absent or equal to `k`. When `m === 1`, `shard` 1 also matches.
  - It throws `Error("prior has no finding <id>")` for a routed id missing from `priorFindings`.
- `knownFindingLines(findings) → string`. Takes `selectKnown`'s output and returns one line per finding, joined by `\n`, or `none` for `[]`. Each line
  is `<severity> | <dimensions joined by +> | <file>:<line> | <claim> | <evidence>` (SKILL.md 3b), with the claim escaped and `-` for empty evidence.
- `ledgerFileList(dimScope, k, tier) → string`. The `Tier:` line, `#### Resolved file list (<N> files)`, the shard's paths each followed by two
  spaces and its tag, then SKILL.md's tags paragraph verbatim with `<S>` = `skipped.length` and `<D>` = `deferred.length`.
  - Tags: `changed` → `[changed]`, `dependents` → `[dependents]`, `unread`/`stale` → `[backfill]`, `sample` → `[sample]`.
  - An empty `shards` gives the `Tier:` line plus "the census found no signals".
- `assembleDispatch({ repo, tier, dim, k, m, conventions, dimensionsMd, excerpt, fileList, known, codegraph }) → string`. The frame (with
  `Shard <k> of <m>` only when `m > 1`), `### Documented conventions — NOT defects` + conventions, `## Severity rubric`, `## <dim>`, and the three
  splices each placed right after its placeholder paragraph.
  - The CodeGraph line (SKILL.md step 3 piece 6, verbatim, with `<repo>` filled) goes last when `codegraph` is true.
  - The three placeholder paragraphs are the italic paragraphs opening `*The orchestrator inserts the actual JSON excerpt for th` (it reads "these fields"
    or "this field"), `*The orchestrator tells you which tier is active` and `*The orchestrator inserts this dimension's known findings`. Each runs to
    its first line ending in `*`. The splice follows after one blank line, so the file list sits before the template's `- Quick tier` bullet.
  - It throws `Error("template <dim> has no <which> placeholder")` when a placeholder is missing. In the CLI this is a whole-run failure, like a
    missing section: the skill is broken.

- [ ] **Step 1: Write the failing tests**, one `test()` each. Fixtures are inline objects, except where a test uses the real `references/dimensions.md`
  (read it via `import.meta.url`).
  - `censusExcerpt` on a census with `meta.churnTop`, `meta.entryPoints`, `db.deps`, `boundary.beDirs`, `security.x`, `errors.meta`, `git: true`.
    - For `runtime`, it returns exactly `{git, meta:{entryPoints, churnTop}, db:{deps}, boundary:{beDirs}, errors:{meta}}`. `db.dataFiles` is absent
      in the census, so it is absent here, not `null`.
    - For `security`, it returns `{git, security, meta:{entryPoints}, errors:{meta}}`.
    - The census also carries `errors.docs`, which neither dimension maps. Both exact-equality assertions above prove it is left out.
  - `EXCERPT_FIELDS.docs` contains `docs.plan` and `docs.planError`. A docs excerpt of a census that has both carries both. This test replaces the
    `skill-doc.test.mjs` test removed in Task 3.
  - `serializeExcerpt` on `{tests:{coverage:[{path:"a",state:"below"},{path:"b",state:"covered"}]}}`. It starts with "```json" and ends with "```",
    and each coverage row is a single line.
  - `stem`: `test/client/date-picker.test.tsx` → `date-picker`, `skills/audit/scope.mjs` → `scope`, `src/Foo.spec.ts` → `foo`.
  - `trimCoverage` with rows `src/foo.mjs`, `src/listed.mjs`, `src/bar.mjs`, `src/cited.mjs`, `src/other.mjs`, list `[src/listed.mjs,
    test/x/Foo.test.mjs, test/fixtures/bar.test.mjs]` and known files `[src/cited.mjs]`.
    - It keeps `src/foo.mjs`, `src/listed.mjs` and `src/cited.mjs`, in input order.
    - It drops `src/bar.mjs` (paired only by a fixture) and `src/other.mjs`.
    - It returns `kept` 3 and `total` 5.
  - `selectKnown` and `knownFindingLines`, with a prior of 4 findings:
    - A finding `{severity:"Important", dimensions:["tests","bugs"], file:"src/a.mjs", line:12, claim:"a | b `c|d`", evidence:"x | y"}` gives exactly
      ``Important | tests+bugs | src/a.mjs:12 | a \| b `c|d` | x | y``.
    - Empty evidence becomes `-`.
    - `[]` gives `none`, and so does a set of routes with no `auditor` route.
    - A route with `shard: 2` is selected for `k=2` and not `k=1`. A route without `shard` is selected for both `k`. `shard: 1` is selected for
      `k=1, m=1`.
    - It throws on an id missing from the prior.
  - `TESTS_TRIM_NOTE` equals the spec's paragraph line for line, with the `> ` prefixes. `TAGS_PARAGRAPH(2, 1)` equals SKILL.md's six lines with `2` and
    `1` filled in. Assert on the whole strings.
  - `ledgerFileList` for a dimScope with `changed:[a]`, `dependents:[e]`, `unread:[u]`, `stale:[b]`, `sample:[c]`, `skipped:[s1,s2]`,
    `deferred:[d1]`, `shards:[[a,e,u],[b,c]]`:
    - `k=1`: exact lines `a  [changed]`, `e  [dependents]`, `u  [backfill]`, the heading `(3 files)`, and no `b` or `c`.
    - `k=2`: exact lines `b  [backfill]`, `c  [sample]`, the heading `(2 files)`, and no `a`, `e` or `u`.
    - The paragraph contains "2 more files have valid coverage" and "1 more files are deferred".
    - With `shards: []`, the text has "the census found no signals".
  - `assembleDispatch` for each of the 8 real sections:
    - The result contains `## Severity rubric` once, its own `## <dim>` once, and no other `## <dimension>` heading.
    - Each splice follows its placeholder paragraph after one blank line. The file list also comes before the section's `- Quick tier` line.
    - The frame's first lines are exactly `Repo: <repo>`, `Tier: <tier>` and `Dimension: <dim>`. `### Documented conventions — NOT defects` is
      followed by the fixture's conventions text.
    - Piece order by index: frame < conventions heading < `## Severity rubric` < `## <dim>`.
    - The `Shard 2 of 3` frame line appears only when `m > 1`.
    - The CodeGraph line is appended only when `codegraph` is true.
  - `assembleDispatch` on a `dimensionsMd` whose tests section lost its known-findings placeholder throws, and the message names `tests`.

- [ ] **Step 2: Run them and see them fail**, because the module does not exist: `node --test skills/audit/test/dispatch.test.mjs`.
- [ ] **Step 3: Implement the exports.** Section slicing follows SKILL.md step 3: a section runs from its `## ` heading to the line before the next `## `.
  Reuse `isTestCodeFile` from `test-paths.mjs` and `DIMENSIONS` from `dimensions.mjs`.
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit:** `feat(skill): dispatch.mjs builders for /audit dispatch files`.

### Task 2: The CLI — plan, write, report

**Files:**
- Modify: `skills/audit/dispatch.mjs` (add `main(argv)` and the `isMain` guard)
- Modify: `skills/audit/test/dispatch.test.mjs`

**Interfaces:**

- Consumes: Task 1's exports, `selectKnown` among them, for both the lines and the trim's known files.
- Produces: the CLI `node dispatch.mjs --state <dir> [--prior <json>] [--census-filed <dim>]...`, with stdout lines, stderr lines and exit codes
  exactly as the spec's **Output** and **Failures** sections give. `--census-filed` is `parseCli` `{ type: "string", multiple: true }`.

Behaviour, per the spec:

- **Planning.** For each dimension in `manifest.dimensions`, in order:
  - Skip it with the `skip` line when it is census-filed.
  - Otherwise, a deep dimension whose `scope.json` `dims[dim].shards` is non-null gives `m = shards.length` (at least 1). An empty `[]` gives one
    plain file with the no-signals list.
  - Every other dimension takes its `m` from `lists/` filenames.
  - File names: `dispatch-<dim>.md` when `m === 1`, else `dispatch-<dim>-<k>of<m>.md`.
- **Tests trim.** Applies only to ledger-sharded `tests` with `m > 1` and a census `tests.coverage`. The known files are the `file`s of the findings
  `selectKnown` returns for that shard. `coverageScope` goes into the excerpt as `tests.coverageScope`, and `TESTS_TRIM_NOTE` goes right after the fence.
- **Writing.** Write each missing file to `$STATE/.dispatch-<rand>.tmp`, then `fs.renameSync` it into place. Existing files are `kept`.
  `m`-mismatched existing files fail the dimension, and its files stay untouched. A whole-run failure writes nothing.
- **CodeGraph.** `<repo>/.codegraph/` existing (from `manifest.repo`) turns the line on.

- [ ] **Step 1: Write the failing tests.**
  - Fixture: a tmpdir `$STATE` with `manifest.json`, `census.json`, `scope.json`, `priors-routed.json`, `conventions.md` and a prior JSON.
  - Each test runs the CLI with `spawnSync(process.execPath, [CLI, ...])`, as `reconcile.test.mjs` does.
  - Every spec **Tests** case not already covered by Task 1:
    - **Two-shard `tests`:**
      - Shard files are `dispatch-tests-1of2.md` and `-2of2.md`.
      - Shard 1's excerpt `coverageScope` matches its rows, `plan.counts` is whole, and the note follows the fence.
      - A finding routed to shard 1 whose `file` is listed only on shard 2 keeps that row in shard 1.
    - **One-shard `tests`:** whole coverage, no `coverageScope`, no note.
    - **Census-filed:**
      - `--census-filed tests` gives the line `skip tests census-filed`, no tests file, and exit 0.
      - The same fixture (`testFileCount` 0, `testDirs` []) without the flag writes `dispatch-tests.md`.
      - `--census-filed db` with `db` not in the manifest → exit 2, nothing written.
    - **Lists:**
      - `lists/fe-be-1of2.txt` and `lists/fe-be-2of2.txt` give two files whose file-list splice equals each list's bytes and whose frames say
        `Shard k of 2`.
      - An unsharded route appears in both.
      - With only `lists/fe-be-1of2.txt`, `fe-be` fails with a `dispatch: fe-be:` stderr line and exit 1, while the other dimensions are still
        written.
      - A plain `lists/docs.txt` (quick tier) gives `dispatch-docs.md`, whose file-list splice equals the list's bytes.
      - With no list file at all for a quick-tier dimension, it fails with its `dispatch: <dim>:` line and exit 1, and the others are still written.
      - An empty list file fails its dimension the same way.
    - **Docs dispatch:** a census with `docs.plan` and `docs.planError` gives a written `dispatch-docs.md` whose JSON excerpt carries both.
    - **Failures:**
      - No `census.json` → exit 1, stderr names the path, no `dispatch-*` file.
      - An auditor route and no `--prior` → exit 1 with `dispatch: --prior is required: 1 findings routed to auditors`.
      - A routed id not in the prior → exit 1 with `dispatch: prior has no finding <id>`.
      - An unknown flag → exit 2. No `--state` → exit 2.
      - An empty `conventions.md` → exit 1, nothing written.
      - A `scope.json` that is not JSON → exit 1, stderr names the path, nothing written.
      - `--prior` naming a missing file → exit 1, nothing written.
      - A deep-tier manifest dimension absent from `scope.json` `dims` → only that dimension fails, and the others are still written.
      - A skill dir whose `dimensions.md` lacks the `## tests` section → exit 1, nothing written. Run the CLI from a copy of `dispatch.mjs` and its
        imports in a tmp skill dir, or call `main` through an exported seam that takes the `dimensions.md` text. Either is fine; the test must not
        edit the real file.
    - **Resume:**
      - Run once, delete `dispatch-tests-2of2.md` and run again: stdout has `kept …1of2.md` and `wrote …2of2.md`, and the rewritten file equals the
        first run's bytes.
      - A leftover `.dispatch-x.tmp` is ignored and never printed.
      - An existing `dispatch-fe-be-1of3.md` against list files giving `m` = 2 fails `fe-be` with the spec's `m=3`/`m=2` message, and the file is
        unchanged.
    - **Output order and format:** lines follow `manifest.dimensions` then `k`, and each matches `^(wrote|kept) \S+ \d+$` or
      `^skip \S+ census-filed$`.
    - **CodeGraph:** `mkdir <repo>/.codegraph` gives the CodeGraph line in every file.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement `main`.**
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit:** `feat(skill): dispatch.mjs CLI writes missing dispatch files atomically`.

### Task 3: SKILL.md step 3, §0 and the moved test

**Files:**
- Modify: `skills/audit/SKILL.md`. These are §0's state inventory (~line 61), the §0 resume bullet (~line 101-103), step 3's assembly text
  (~lines 375-416), the excerpt map table (~line 465) and the deep-tier "Write every path…" paragraph (~line 476-492).
- Modify: `skills/audit/test/skill-doc.test.mjs`. Delete the test "step 3's census excerpt hands the docs auditor docs.plan and docs.planError…",
  which Task 1 replaced.

Changes, per the spec's **SKILL.md changes**:

- Step 3's "splice the pieces below with a short script" becomes:
  - Write `$STATE/conventions.md` (the body only) and the `lists/` files (the shapes are in the spec's **Inputs**, restated in SKILL.md).
  - Keep existing ones on resume.
  - Run `node "$CLAUDE_SKILL_DIR/dispatch.mjs" --state "$STATE" [--prior <same path as reconcile.mjs>] [--census-filed tests]`.
  - Dispatch one Agent per `wrote`/`kept` path whose block is not yet in `findings-raw.md`.
  - On exit 1 or 2, read the stderr lines and follow the failure table, which SKILL.md restates in 3–5 lines.
- The piece list (frame … CodeGraph line) stays, reworded as "what the script writes".
- Replace the excerpt map table with one line: the map is `EXCERPT_FIELDS` in `dispatch.mjs`. Add one sentence on the sharded-tests trim.
- Deep tier, from the ledger: the tag/paragraph rules stay as documentation of `ledgerFileList`. The by-directory text gains: write the list file(s) as
  `lists/<dim>.txt` or `lists/<dim>-<k>of<m>.txt`, each holding the whole file-list splice.
- §0: add `conventions.md` and `lists/` to the inventory. Replace "→ delete them and re-plan the dimension" with "→ re-run `dispatch.mjs`; it writes
  only the missing files".
- Step 3b's known-findings format paragraph stays, as the rule the script applies.

- [ ] **Step 1: Make the edits.** Check every other `skill-doc.test.mjs` assertion that slices step 3 still holds:
  `grep -n 'indexOf\|slice' skills/audit/test/skill-doc.test.mjs`, then read each hit's target text.
- [ ] **Step 2: Run** `node --test skills/audit/test/skill-doc.test.mjs skills/audit/test/dispatch.test.mjs`. Expect all to pass.
- [ ] **Step 3: Commit:** `docs(skill): /audit step 3 runs dispatch.mjs`.

### Task 4: Real-data check

**Files:** none committed.

- [ ] **Step 1:** Build a `$STATE` in the scratchpad from the deep run bde56b30's state dir, if it still exists. Find it with
  `ls -d "${AM_HOME:-$HOME/.audit-manager}"/audit-state/*/` (SKILL.md §0's `$STATE` rule; a finished run removes its state, so it may be gone). Otherwise, run `census.mjs` and `scope.mjs` (deep) on this
  worktree to make a fresh one, and write a one-line `conventions.md` and `priors-routed.json` `[]`.
- [ ] **Step 2:** Run the CLI. Record each `tests` shard file's size, and the largest non-tests file's size.
  - Expected: each tests shard is well under its pre-change size (spec target ~20k chars on this repo's data; report the real figure).
  - Expected: every file contains its own section once.
- [ ] **Step 3:** Report the figures in the task report. If a tests shard is still over 30k chars, name what fills it and stop for a decision.
