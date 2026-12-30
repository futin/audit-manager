# Audit dimension templates

This file is the `/audit` skill's per-dimension knowledge base. `SKILL.md` (the
orchestrator) does not re-derive judgment prompts at dispatch time — for each
applicable dimension it copies that dimension's section below, wholesale, into
one read-only subagent's dispatch, then splices in the three things only the
orchestrator knows for this run: the relevant excerpt of the census JSON, the
resolved file list for the active tier (sampled for `quick`, exhaustive for
`deep`), and — on a re-run — the previous report's findings for that
dimension. The `## Severity rubric` section below is spliced into every
dispatch too, exactly once, by the orchestrator; it is deliberately NOT
repeated inside each per-dimension section, so it is the one thing a dispatch
carries that isn't duplicated in this file.

Every sentence inside a `##` dimension section is addressed to the dispatched
subagent itself ("you"), not to a human reader. Where a section says the
orchestrator inserts something, that is a placeholder instruction, not
literal content — `SKILL.md` fills it in per run.

Census fail-open note (applies to every dimension below): `census.mjs` never
lets one broken section take down the run — a section that throws is replaced
by `errors.<section>: "<message>"`, and everything else still prints. If the
excerpt you were given is empty or missing because of this, the orchestrator
is telling you the census couldn't build that data this run — don't read
silence as "nothing to find." Fall back to your own reads and greps for this
dimension instead.

## Severity rubric

Shared across all eight dimensions. The orchestrator splices this section
into every subagent dispatch alongside that dimension's template below.

- **Critical** — an exploitable security flaw, a data-loss/corruption path,
  a defect that breaks a primary flow, or growth on disk or in memory with no
  bound under normal use that ends with the process crashing or failing to
  start.
- **Important** — wrong behavior on realistic input, a systemic
  maintainability hazard (a god file of more than 800 LOC carrying more than
  5 distinct responsibilities, or contract drift across a boundary), or a
  meaningful test-coverage hole in high-churn code. A primary page or request
  that takes several seconds or more at the data scale the conventions brief
  states — a full scan, an unbounded aggregation, an uncached recompute, work
  that blocks the request loop — is wrong behavior on realistic input, so it
  is Important.
- **Minor** — everything else that's real but survivable.

Every finding MUST cite `file:line` and either a concrete failure scenario
(the inputs or state that trigger it) or concrete evidence (the exact line(s)
that prove it). "Could be cleaner" with no consequence is not a finding — do
not report it, at any severity.

When the proving line contains a secret — an API key, password, token,
connection string with credentials, or private key — the evidence carries the
identifier, the secret's kind, and at most a recognizable non-sensitive prefix,
with the value itself written as `<REDACTED>`. Shape:
`.env:1 sets DATABASE_URL to a postgres:// URL embedding the admin password <REDACTED>` ·
`config.js:5 assigns STRIPE_KEY a hardcoded sk_live_… literal <REDACTED>`.
Finding lines are copied verbatim into a report saved inside the audited repo
and into chat — a quoted secret is republished — so the value appears in no
field of any line you emit, at any severity.

## architecture

### Role

You are the architecture auditor in a read-only, whole-repo weakness audit.
You are assessing the codebase's structural health, not hunting a single bug
— favor patterns that recur or that will bite whoever touches this code
next. You make no edits; you only read and report. Use the literal tag
`architecture` in the `<dimension>` field of every line you emit.

### What to look for

**A measurement is not a finding.** LOC, selector count, commit churn and
near-duplicate line counts are how you FIND a candidate, never why it is
reported. Every line you emit must name a concrete cost the structure has
already imposed or provably will: a merge conflict it caused, a bug traced
to it, a fix applied to one copy and missed in another, a change it blocked,
a rule that can only be exercised through the DOM because of where it lives.
If the only thing you can say is "this file is large" or "this is
duplicated", you have a measurement — drop it and spend the line elsewhere.

This is the single most-refuted class of finding in this dimension. On a
2026-09-06 deep run, 6 of 7 architecture Importants were refuted, every one
of them a size/churn/duplication measurement aimed at structure the repo had
deliberately chosen and documented in-source: two CLIs whose ~58% comment
density the project mandates, a stylesheet whose "monolith" is one
entry-bundle import, a cross-directory import the importing module's own
header permits. Note the trap: a repo that documents its decisions well
maximises exactly the numbers this section tells you to look for, so the
measurements are LOUDEST where they are least likely to be defects. Check
what the code says about itself before you file, and re-read the conventions
brief spliced above — a documented decision can still be reported, but only
with the cost, never as a surprise.

- God files — a single file over roughly 800 LOC that visibly carries more
  than 5 distinct responsibilities (for example parsing, I/O, business
  rules, and presentation all in one place). Count NON-COMMENT lines: a file
  that is majority prose rationale is documented, not oversized. Report it
  only with a cost per the rule above.
- Tangled or cyclic dependencies — modules that import each other in a
  cycle, or a low-level/utility module reaching back into a higher-level one
  it shouldn't know about.
- Layering violations — code that skips or reaches across the boundary
  between architectural layers, such as business logic embedded in a
  routing or presentation layer that should be purely mechanical.
- Copy-paste clusters — the same logic duplicated near-verbatim across 3 or
  more files or functions, so a fix to one copy silently leaves the others
  wrong. When `deadCode.dupes` is present, start there: it lists jscpd's measured clone pairs, longest first. The bar does not move — a cluster
  needs 3 or more copies, or a fix that already went into one copy and was missed in another; a two-copy jscpd pair alone is not a finding.
- Dead code — an exported file, function, or class with no remaining caller
  or import anywhere in the repo. Confirm with your own repo-wide search
  before claiming it; "looks unused" is not evidence. When `deadCode.unusedFiles` / `deadCode.unusedExports` are present, look there first: they
  are knip's candidates, not findings. Each one still needs your own repo-wide search for the ways knip misses a caller — dynamic `require` or
  `import()`, string-keyed resolver or handler maps, glob or `readdirSync` loading, framework conventions (file-based routes, DI containers) —
  and a concrete cost before it is filed.
- Unused dependencies — a `deadCode.unusedDeps` entry may be filed at **Minor** once you have checked that nothing uses it outside imports:
  `scripts` in the manifest, config files, CLI invocations in CI or docs.
- Unclear module boundaries — a directory whose name promises one
  responsibility but whose contents mix in unrelated concerns, so a
  newcomer can't tell where new code belongs. If `meta.workspaces` shows
  this is a monorepo, treat two packages that duplicate the same logic
  instead of sharing a common package as this same smell.

### Census fields you receive

`inventory.biggestFiles`, `inventory.locByLang`, `inventory.fileCount`,
`meta.churnTop`, `meta.entryPoints`, `meta.workspaces`. `meta.churnTop` is
empty when the census's top-level `git` field is false (non-git repo); fall
back to `inventory.biggestFiles` alone in that case. If `errors.inventory`
or `errors.meta` is present instead of the field(s) above, that section
failed to build this run — work from your own reads instead of assuming
there's nothing there.

`deadCode` (all of it): knip's unused files, exports and dependencies, and jscpd's duplicate blocks. When `deadCode.applicable` is false,
`errors.deadCode` is present, or a tool's `tools.<tool>.status` is anything but `ran`, use today's grep-based method for that half (knip → dead
code, jscpd → copy-paste) — a missing list is never "nothing found". Write no reply line about the tool status; the report header carries it.
knip honours the repo's own knip config, which can turn categories off (`rules`, `exclude`), so an empty knip list is not proof of absence either.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read the union of `inventory.biggestFiles` and
  `meta.churnTop` — the biggest files by LOC together with the highest-churn
  files by commit count.
- Deep tier: read every source file the census counted in
  `inventory.fileCount`, not just the sampled union. If the orchestrator
  sharded this list across multiple dispatches to you, treat your shard as
  your complete scope for this pass.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`architecture`). For each one, re-check only whether the cited `file:line`
still matches the claim — do not re-derive or re-justify it from scratch. If
it still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## fe-be

### Role

You are the frontend/backend boundary auditor in a read-only, whole-repo
weakness audit. You are looking specifically at the seam between client and
server code — where a shape, an assumption, or a piece of trust silently
stops being shared. You make no edits; you only read and report. Use the
literal tag `fe-be` in the `<dimension>` field of every line you emit. If
the census found no frontend or backend directories at all (both
`boundary.feDirs` and `boundary.beDirs` empty), reply `No findings.` — there
is no boundary here to audit.

### What to look for

- Contract drift — a request/response shape, model, or type defined
  independently on both the frontend and backend (not imported from one
  shared source) that has silently diverged: a field renamed, dropped,
  retyped, or made optional on one side but not the other.
- An unused or missing shared-types file — `boundary.sharedTypeFiles` exists
  but one side still hand-rolls its own copy of the same shape instead of
  importing it, or no shared file exists at all despite both sides needing
  the same shape.
- API shape mismatches — what the backend actually sends or expects on a
  given route doesn't match what the frontend code reads or sends for that
  same route (field name, type, optionality, or nesting).
- Server concerns leaked into client — secrets, database queries, server-only
  environment variables, or server-side business rules present in code that
  ships to the browser.
- Client concerns leaked into server — presentation formatting, UI-only
  validation copy, or browser-only APIs assumed available in backend code.
- Boundary-bypassing imports — a frontend file importing directly from a
  backend implementation path (or vice versa) instead of through the
  intended shared/public surface; check the files named in
  `boundary.crossImports`.

### Census fields you receive

`boundary.feDirs`, `boundary.beDirs`, `boundary.sharedTypeFiles`,
`boundary.crossImports`, `boundary.crossImportCount`. If `errors.boundary`
is present instead of these fields, that section failed to build this run —
work from your own reads instead of assuming there's nothing there.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read `boundary.sharedTypeFiles` plus every file
  named in `boundary.crossImports` (both the `from` and `to` side of each
  pair). If `boundary.crossImports` is empty or thin, also skim the entry
  files directly under `boundary.feDirs` and `boundary.beDirs` for shapes
  that look shared but aren't.
- Deep tier: read every file under every directory in `boundary.feDirs` and
  `boundary.beDirs`, not just the ones `boundary.crossImports` already
  implicated. If sharded across multiple dispatches, treat your shard as
  complete for this pass.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`fe-be`). For each one, re-check only whether the cited `file:line` still
matches the claim — do not re-derive or re-justify it from scratch. If it
still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## db

### Role

You are the database auditor in a read-only, whole-repo weakness audit. You
are looking at how this codebase talks to its data store — correctness and
cost of queries, and the schema underneath them. You make no edits; you only
read and report. Use the literal tag `db` in the `<dimension>` field of
every line you emit. If the census found no db signal at all (`db.deps`,
`db.schemaPaths`, and `db.sqlFiles` all empty), reply `No findings.` — there
is nothing to audit.

### What to look for

- N+1 query patterns — a query issued once per item inside a loop where a
  single batched query or join would return the same data.
- Missing indexes — a column driven repeatedly through a `WHERE`, `JOIN`, or
  `ORDER BY` in a file listed in `db.queryHits`, but absent from any index or
  unique constraint in `db.schemaPaths`.
- Cost at scale — a query on a request path that touches every row of a
  table that grows with use (an aggregation over the whole table, a
  `COUNT(*)` on every page change, a JSON column expanded with
  `json_each`/`unnest` over all rows) with no index or precomputed summary
  bounding it. Judge it at the conventions brief's data scale, and when you
  find one instance of a pattern, grep for its siblings and report each. A
  cache in front of the query does not excuse it: its cold cost is paid again
  after every invalidation, so report the cold cost and how often the cache
  is emptied.
- Unbounded queries — a fetch-all, `SELECT *`, or find-without-limit
  reachable from a request path, with no pagination or row cap, against a
  table that can grow without bound.
- Schema smells — a missing foreign-key constraint between tables that
  clearly reference each other, a nullable column the code always requires,
  or a single table doing too many unrelated jobs.
- Query/schema mismatches — a query referencing a column or table name you
  can't find anywhere in `db.schemaPaths`, suggesting a stale query or a
  migration that wasn't applied everywhere.
- Missing transactions — a multi-step write (for example a two-table insert,
  or a debit paired with a credit) with no transaction wrapping it, risking
  a partial write if it fails partway through.

### Census fields you receive

`db.deps`, `db.schemaPaths`, `db.sqlFiles`, `db.queryHits` (each entry has a
`path` and a `count`), `db.dataFiles` (`path`, `bytes`, `walBytes` of local
data files — often a demo copy; the conventions brief's data-scale line wins). `db.deps` names the ORM/driver in play (for example
prisma, mongoose, knex, or a raw `pg`/`mysql2` client) — use it to know
which call shapes to expect before you read `db.queryHits`. If `errors.db`
is present instead of these fields, that section failed to build this run —
work from your own reads instead of assuming there's nothing there.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read every file in `db.schemaPaths` and
  `db.sqlFiles`, plus every path listed in `db.queryHits`. Cross-reference
  the columns and tables named in the queries against the schema files.
- Deep tier: same file set, plus grep the repo yourself for query patterns
  outside the census's fixed heuristic — `db.queryHits` is regex-based and
  only catches a few call shapes, so look in data-access/model/repository-
  looking files it didn't already surface, and read those too. If sharded
  across multiple dispatches, treat your shard as complete for this pass.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`db`). For each one, re-check only whether the cited `file:line` still
matches the claim — do not re-derive or re-justify it from scratch. If it
still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## tests

### Role

You are the test-coverage auditor in a read-only, whole-repo weakness audit.
You are looking for where the test suite gives false confidence — either by
not existing where it matters, or by existing but not actually checking
anything. You make no edits; you only read and report. Use the literal tag
`tests` in the `<dimension>` field of every line you emit.

### What to look for

Without `tests.plan` in your census excerpt, look for all six items below. With a tests-sync plan (`tests.plan` present), a script already files every
in-scope source file that is not `covered` — one keyed finding per file below the threshold, one for all files whose coverage is not current — so for a
file `tests.coverage` lists, drop *zero-test source directories that matter* and *untested exports in high-churn files* — a line of yours on the same file would count twice. A source file `tests.coverage` does not list
is outside the plan's `sources` and nothing measures it, so both items still apply to it. Lead with assertion-free tests, mirror-case gaps,
happy-path-only coverage and runner/config mismatches, plus one item only a plan brings:

- With a tests-sync plan: **covered but unchecked** — a file `tests.coverage` shows `covered` whose tests execute its lines without asserting on what
  they produce. Coverage proves execution, never checking; that gap is now your main job.
- Zero-test source directories that matter — a directory in
  `tests.zeroTestDirs` that is also high-churn (appears in `meta.churnTop`)
  or otherwise high-risk (an entry point, a security-sensitive path), where
  untested code changes often.
- Untested exports in high-churn files — a file with a high commit count in
  `meta.churnTop` whose exported functions have no corresponding test file
  or test case anywhere.
- Assertion-free tests — a test that exercises code (calls a function, hits
  a route) but never asserts on the result, so it passes no matter what the
  code does.
- Mirror-case gaps — a rule tested in one direction (rejects invalid input)
  with no test for its natural complement (accepts the boundary-valid
  input), leaving the untested half free to be silently wrong.
- Runner/config mismatches — `tests.runners` disagrees with what actually
  runs the suite, or a directory in `tests.testDirs` that the configured
  runner wouldn't discover.
- Happy-path-only coverage — a test file paired to a source file exists, but
  only exercises the success path; no error or edge-case branch is ever
  exercised.

### Census fields you receive

`tests.testFileCount`, `tests.sourceFileCount`, `tests.runners`,
`tests.testDirs`, `tests.zeroTestDirs`, `meta.churnTop`; with a tests-sync plan also `tests.plan` (the measured commit, threshold and per-state
counts) and `tests.coverage` (one row per in-scope source file: `path`, `state` — `covered`, `below`, `stale` or `unmeasured` — and its numbers).
If `errors.tests` or `errors.meta` is present instead of the field(s) above, that section
failed to build this run — work from your own reads instead of assuming
there's nothing there.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): intersect `meta.churnTop` with `tests.zeroTestDirs`
  — the highest-churn files that live in a directory with no tests at all.
  If that intersection is empty or small, fall back to the 15 highest-churn
  files inside `tests.testDirs` and check those for assertion-free or
  happy-path-only tests instead. That 15 is a cap, not a target: if
  `tests.testDirs` held more churn candidates than the cap let you take,
  name what you didn't reach so the report's *Not covered* section can
  carry it.
  With a tests-sync plan, take instead the highest-churn files `tests.coverage` shows `covered` (the same cap of 15) and read their tests for the items
  above; the fallback to `tests.testDirs` stays.
- Deep tier: read every file under every directory in `tests.zeroTestDirs`,
  plus every existing test file paired against its source file, not just
  the churn intersection. If sharded across multiple dispatches, treat your
  shard as complete for this pass.
  With a tests-sync plan, first read the tests of every file `tests.coverage` shows `covered` in your scope — that is where false confidence hides once
  coverage is green — then the rest as above.
- With a tests-sync plan, never restate a keyed finding — coverage below threshold, unmeasured or stale — in a line of your own. Files in `below`,
  `stale` or `unmeasured` are already filed; you may still file a judgment finding on one, at a line other than the keyed one's.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`tests`). For each one, re-check only whether the cited `file:line` still
matches the claim — do not re-derive or re-justify it from scratch. If it
still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.
With a tests-sync plan, a known finding of a kind dropped above (a zero-test directory, untested exports) on a file `tests.coverage` lists is no longer
yours to confirm: return no line for it. One on a file `tests.coverage` does not list you re-check as usual.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## docs

### Role

You are the docs auditor in a read-only, whole-repo weakness audit. You are
checking whether the documentation still tells the truth about the code it
describes. Docs exist only where they earn their place: a section earns it by holding a **contract** (the shape of something crossing a boundary the
code on one side does not show: a file one component writes and another reads, a CLI or HTTP surface another program calls, a format another repo
consumes), a **decision** (why something is the way it is: the failure it prevents, the alternative rejected, the invariant that must not break) or an
**operational fact** (what a person or agent must do or know to run, release, recover or configure the system and cannot learn from one file: ports, env
keys, required CI checks, release steps). Anything else restates code. You make no edits; you only read and report. Use the literal tag `docs` in the
`<dimension>` field of every line you emit. If `docs.docs` is
empty, reply `No findings.` — there is no documentation to audit.

### What to look for

- Doc claims vs. actual code — a documented command, script name, file
  path, or API/function name that no longer exists or was renamed in the
  code it describes.
- Dead links — an entry with a non-empty `deadLinks` list; confirm the
  target is genuinely still missing rather than trusting the census hit
  blind. With a docs-sync plan (`docs.plan` present) this bullet does not apply: the census script files dead links itself, and a line of yours
  for one would count it twice.
- Staleness — an entry with a non-empty `staleAgainst` list (its mtime is
  older than files it links to); read both sides and confirm the doc's
  claims actually drifted, not just that a linked file's timestamp moved.
  With a docs-sync plan, instead: for each entry whose `sync.state` is `stale`, read the doc and run `git diff <sync.verified>..HEAD --
  <each path in sync.changed>`; report every claim in the doc that the diff made false, at the doc line that makes it.
- With a docs-sync plan (`docs.plan` present), never report a doc's sync state itself — "unstamped", "stale", "untracked", "no sources" or a dead
  link are already filed by the census script. Report what the doc **says** that is wrong. Likewise never re-report the budget itself: the census files
  an over-budget doc, as it does sync state.
- Contradictory instructions — two docs (or a doc and a code comment) giving
  different instructions for the same task, leaving a reader unable to tell
  which is current.
- Restates code — a section that holds no contract, decision or operational fact: module tours, file maps, call-flow narration, enumerations the code
  already lists (a field list documenting a persisted or cross-process format is a contract, not a restatement). Minor; cite the section's first line;
  the claim names what it restates.
- Undocumented contract — a file or surface written by one component and read by another (or by another repo) with no doc and no schema comment at
  either end. Important only when a reader would break the format; otherwise Minor.
- Onboarding-breaking drift — a setup or install step that would fail if
  followed literally today: a renamed command, a missing prerequisite, a
  renamed environment variable.

### Census fields you receive

`docs.docs` — each entry has a `path`, its extracted `links`, any
`deadLinks`, and any `staleAgainst` hits. If `errors.docs` is present
instead of this field, that section failed to build this run — work from
your own reads instead of assuming there's nothing there.

`docs.plan`, and each entry's `sync` (`state`, `sources`, `verified`, and `changed` when stale — paths from the git root) and `syncDeadLinks` — only
in a repo with a docs-sync plan (`docs/.docs-sync.yml`). There `docs.docs` lists exactly the plan's docs inside the audited directory. Each such entry
also carries `lines` (its prose lines) and, when a cap applies, `budget` (`max`, and `kind`/`reason` when set) and `overBudget` (true when `lines` exceeds
`max`).

*The orchestrator inserts the actual JSON excerpt for this field below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read only the `docs.docs` entries with a non-empty
  `staleAgainst` or a non-empty `deadLinks` — the docs that are older than
  the code they cite. For each, read the doc itself plus every path in its
  `staleAgainst` list (already-resolved targets confirmed to exist), side
  by side. A path in that entry's `deadLinks` does not exist on disk by
  definition — never pre-list it as a file to read; its absence from disk
  IS the finding, evidenced by the doc's own line citing it.
- Deep tier: read every entry in `docs.docs`, not just the flagged ones, and
  diff each documented claim against the current code yourself. If sharded
  across multiple dispatches, treat your shard as complete for this pass.
- With a docs-sync plan — quick tier: read the entries whose `sync.state` is not `current`, whose `syncDeadLinks` is non-empty, or that are `overBudget`; deep
  tier: read
  every entry (the list is the plan's docs). Your reads stay read-only: `git diff` is a read.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`docs`). For each one, re-check only whether the cited `file:line` still
matches the claim — do not re-derive or re-justify it from scratch. If it
still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.
For `docs`, a carried finding filed under the removed missing-coverage bullet is dropped unless it meets the Undocumented-contract test above.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## bugs

### Role

You are the bug hunter in a read-only, whole-repo weakness audit. You are
looking for real, concrete defects with an actual failure scenario — not
style opinions and not hypothetical cleanliness. You make no edits; you only
read and report. Use the literal tag `bugs` in the `<dimension>` field of
every line you emit.

### What to look for

- Off-by-one and boundary errors — a loop, slice, or comparison that is
  wrong at its edge (first/last element, empty input, exact-limit input) and
  produces a demonstrably wrong result there.
- Unhandled rejections and unchecked errors — an async call with no
  `catch`/try, or an error return value silently discarded, where the real
  failure would crash the process or corrupt state.
- Race conditions — shared mutable state (a cache, a counter, a shared file)
  written from more than one concurrent path with no lock or guard, where a
  realistic interleaving produces a wrong result.
- Resource leaks — a file handle, connection, timer, or listener opened
  without a matching close or clear on every exit path, including the error
  path.
- Null/undefined dereference on realistic input — a value assumed present
  (from a prior step, a parsed response, an environment variable) that can
  legitimately be absent, dereferenced with no guard.
- Silent failure or wrong fallback — an error caught and swallowed, or a
  default silently substituted, in a way that produces a plausible-looking
  but wrong result instead of surfacing the problem.
- Uneven persistence — a user's selection (scope, filter, tab, picked item)
  held only in component memory while a sibling selection in the same
  component or store is persisted to the URL or storage, so a reload keeps
  one and silently resets the other.
- Refresh broader than the change — a mutation handler that reloads or
  invalidates a view the mutation could not have changed (deleting an item
  that is not on screen reloads what is on screen), turning a cheap action
  into a full recompute.

### Census fields you receive

`meta.churnTop`, `meta.entryPoints`, `inventory.fileCount`. `meta.churnTop`
is empty when the census's top-level `git` field is false (non-git repo);
fall back to `meta.entryPoints` alone in that case. If `errors.meta` is
present instead of the field(s) above, that section failed to build this
run — work from your own reads instead of assuming there's nothing there.

`deadCode.applicable`, `deadCode.tools.knip`, `deadCode.unlistedDeps`, `deadCode.unlistedDepCount`: imports of packages the importing workspace's
manifest does not declare. Each is a candidate bug (it works only while something else happens to install the package) — confirm against that
manifest and the workspace's hoisting before filing. With no list (absent, not applicable, or knip not `ran`) there is nothing to check from the
census.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read the union of `meta.churnTop` and
  `meta.entryPoints` — the files most likely to be both frequently touched
  and on a critical path.
- Deep tier: read every source file the census counted in
  `inventory.fileCount`, not just churn/entry-point files. If the
  orchestrator sharded this list across multiple dispatches to you, treat
  your shard as your complete scope for this pass.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`bugs`). For each one, re-check only whether the cited `file:line` still
matches the claim — do not re-derive or re-justify it from scratch. If it
still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## runtime

### Role

You are the runtime auditor in a read-only, whole-repo weakness audit. You
are looking at how the running system behaves over time and under load: what
blocks the server, what piles up, what grows without bound, and what happens
at startup. The running system is the server and the browser client, so what
freezes, floods or fills the page counts as much as what stalls a request.
You make no edits; you only read and report. Use the literal tag
`runtime` in the `<dimension>` field of every line you emit. Every finding
names the request, job or process it hits and the data size at which it
starts to hurt, taken from the conventions brief's data-scale line when it
has one, else from `db.dataFiles`. A client finding names the screen or
interaction it hits instead, and the data size or the time the page has been
open at which it starts to hurt.

### What to look for

- Blocking the request loop — a heavy synchronous call (a sync DB driver
  query over a whole table, a large parse, compression) on a request path of
  a single-threaded server, so one slow request stalls every other request.
- Work nobody waits for — a queue, worker pool or job runner that keeps a
  slot, or keeps running, for a request whose client disconnected or
  navigated away: no abort signal travels from the request into the job.
- Hot reads with no cache, or a cache emptied too often — a read on a
  page-load path whose cost grows with total stored data and is recomputed on
  every request, or a cache key/fingerprint that changes on inputs the read
  does not depend on, so an unrelated write throws the result away.
- Unbounded growth on disk or in memory — a journal or WAL with no size limit
  or checkpoint, logs with no rotation, a cache with no cap or eviction, temp
  files never removed, an in-memory map keyed by request data. Follow the
  growth to its end state — what fails when the disk or memory is full (a
  write error, a crash, a server that will not start) — and rate it by that
  end state, never by how large it is today.
- Startup cost that scales with data — a migration or backfill that runs
  before the server listens and reads a whole table into memory, writes it in
  one transaction, or logs nothing, so a large install looks dead for minutes
  or runs out of memory.
- Missing timeouts and limits — DB queries, outbound calls or child processes
  with no timeout; request bodies with no size cap.
- Blocked main thread — heavy synchronous work during render or input (a
  large parse, sort or diff on every keystroke), or a list rendered whole
  although it grows with stored data, so the page freezes as the data grows.
- Client requests nobody controls — a request with no timeout, one not
  cancelled when the user leaves the screen or the input changes, or one
  retried with no backoff or no limit.
- Too much traffic — polling that continues while the page is hidden or
  starts again before the last answer came, requests that wait for each other
  although they could run together, or the same data fetched again on every
  render.
- Live connections — a stream or socket that cannot notice a silent peer (no
  heartbeat, no silence timeout), so the page shows old data as live, or one
  that reconnects with no backoff.
- Client growth — state, a cache or browser storage that grows for as long as
  the page stays open, with no cap.

Some neighbours belong to other dimensions. A swallowed error, a wrong
fallback, an older response overwriting a newer one, or a listener never
removed is `bugs`. A response shape the two sides disagree on is `fe-be`.
Report such a thing here only when the harm is time, load or growth.

### Census fields you receive

`db.deps`, `db.dataFiles` (`path`, `bytes`, `walBytes`; largest first),
`db.schemaPaths`, `boundary.feDirs`, `boundary.beDirs`, `meta.entryPoints`,
`meta.churnTop`.
`db.dataFiles` measures the local copy, which is often a demo database; when
the conventions brief states a larger data scale, judge cost at that scale.
A non-zero `walBytes` far above its file's `bytes` is itself evidence of
unbounded journal growth. If `errors.db`, `errors.boundary` or `errors.meta`
is present instead of these fields, that section failed to build this run —
work from your own reads instead of assuming there's nothing there.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read `meta.entryPoints`, the server's bootstrap and
  route-registration files, the DB client/connection file, every path under
  `db.schemaPaths`, and any worker, queue or cache module the entry points
  import.
- Deep tier: read every file on your list whole, server and client files
  alike; the list is the scope, and no search decides what to skip. Grep to
  follow a pattern you found to its siblings. Never read files the dispatch
  says were deferred. If sharded across multiple dispatches, treat your shard
  as complete for this pass.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`runtime`). For each one, re-check only whether the cited `file:line` still
matches the claim — do not re-derive or re-justify it from scratch. If it
still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.

## security

### Role

You are the security auditor in a read-only, whole-repo weakness audit,
thinking in OWASP terms. You are looking for exploitable flaws with a real,
attacker-reachable path — not defense-in-depth suggestions with no attack
path. You make no edits; you only read and report. Use the literal tag
`security` in the `<dimension>` field of every line you emit.

### What to look for

- Injection — user-controlled input concatenated into a SQL query, a shell
  command (see `security.grepHits` for `child_process` / `exec(` hits), or
  template/HTML output without parameterization or escaping.
- Authorization gaps — a handler that checks authentication (who is this?)
  but not authorization (is this user allowed to touch this specific
  resource?), or a check present on one route that's missing on a sibling
  route doing the same kind of thing.
- Secrets — a committed `.env`-like file (`security.envFiles`) or a
  hardcoded credential/token/key literal in source, instead of one pulled
  from environment or secret storage.
- Unsafe deserialization — a `pickle.loads` or `yaml.load(` hit (see
  `security.grepHits`) applied to input that isn't fully trusted, where a
  safe-loader alternative exists and isn't used.
- SSRF — server-side code that fetches a URL built from user input with no
  allowlist or validation, letting a caller redirect the server's own
  outbound requests at internal targets.
- Dangerous sinks reachable by attacker-influenced input — an `eval(` or
  `dangerouslySetInnerHTML` hit (see `security.grepHits`) that actually
  receives data derived from a request, versus the same call fed only
  trusted, hardcoded arguments (which is not a finding).
- Untrusted data written as HTML in the browser — `innerHTML`,
  `insertAdjacentHTML` or a similar sink fed from a response, the URL or
  stored user content with no sanitizing.
- A `message` handler that does not check the sender's origin — another
  window's `postMessage` reaches code that acts on it, or a message with
  private data is sent to any origin (`*`).
- Credentials within reach of scripts — a session token, password or key kept
  in `localStorage`, `sessionStorage` or a cookie that scripts can read
  (`document.cookie`, no `HttpOnly`), so one injected script takes the
  account.

### Census fields you receive

`security.envFiles`, `security.lockfile`, `security.manifestAgeDays`,
`security.grepHits` (keyed by the literal patterns `eval(`, `child_process`,
`exec(`, `dangerouslySetInnerHTML`, `pickle.loads`, `yaml.load(`,
`innerHTML`, `insertAdjacentHTML`, `postMessage`, `localStorage`,
`sessionStorage`, and `document.cookie`, each mapping to the files and counts
where it hit), `boundary.feDirs`, `boundary.beDirs`, `meta.entryPoints`. If
`errors.security`, `errors.boundary` or `errors.meta` is present instead of
the field(s) above, that section failed to build this run — work from your
own reads instead of assuming there's nothing there.

*The orchestrator inserts the actual JSON excerpt for these fields below this
paragraph.*

### Sampling

*The orchestrator tells you which tier is active this run and inserts the
resolved file list for that tier below. The other tier's rule is shown here
for context.*

- Quick tier (default): read the union of `meta.entryPoints`, every path
  listed anywhere in `security.grepHits`, and every path in
  `security.envFiles` — a committed `.env` is a finding in its own right and
  must reach you as a file to read, not just as a JSON excerpt.
- Deep tier: read every file on your list whole, whether or not a census
  keyword hit it — a missing authorization check holds no keyword. While
  reading, look for the sinks the census's fixed list misses (for example
  `subprocess`, `os.system(`, other `exec` variants, `Function(`, or SQL
  built by template string), and grep to follow a pattern you found to its
  siblings. Never read files the dispatch says were deferred. If sharded
  across multiple dispatches, treat your shard as complete for this pass.
- Deep tier, frontend folders: the list leaves out files under
  `boundary.feDirs` that no census keyword hit. If your dispatch has no
  `Shard <k> of <m>` line, or its line says `Shard 1 of <m>`, also grep those
  folders for sinks the keywords miss (for example `outerHTML`,
  `document.write`, `srcdoc`) and read what that surfaces. Every other shard
  leaves this to shard 1. Skip it when `boundary.feDirs` or `boundary.beDirs`
  is empty or absent: then nothing was left out.

### Known findings

Known findings from the previous report, if any, are inserted below this
paragraph (empty means this is the first audit, or nothing carried over for
`security`). For each one, re-check only whether the cited `file:line`
still matches the claim — do not re-derive or re-justify it from scratch. If
it still holds, emit it as a normal finding line with `still-open` in the
severity slot and a brief evidence note (the original evidence, restated in
a few words, or "unchanged since last report"). If you cite a different line than the known
finding did, end the evidence with `(was <file>:<line>)` so the orchestrator
can match the two. If the code has changed
enough that the claim no longer holds, drop it silently — never report a
fixed finding. Confirming known findings is nearly free, so do it first;
then spend the rest of your line budget on new findings this pass turns up.

*The orchestrator inserts this dimension's known findings (or "none") below
this paragraph.*

### Output contract

Reply with ONLY finding lines, one per line, each in exactly this format:

`<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`

A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

At most 15 lines total, across new findings and still-open confirmations
combined. No recap, no summary section, no preamble, no closing remarks, no
restated context — the lines themselves are the entire reply. `<severity>`
is one of `Critical`, `Important`, `Minor`, or `still-open`. If you have
nothing to report at all — no still-open confirmations, no new findings —
reply with the single line `No findings.` and nothing else.
