# Specialists — the craft a dimension adds to an improve round

`/improve-round` reads this file at its step 3. A dimension with a `## <dimension>` section here gets that section's craft on top of the generic fixer; a
dimension without one is fixed by the generic fixer alone. Every section has the same four headings: *Skill* (what it runs on), *Fix step* (what it adds to
step 3), *Guardrails* (rules that bind the whole round) and *Done check* (what must hold before step 4). A specialist only adds: it never relaxes a rule of
the round skill (nothing under `audits/` is touched, a Critical is never fixed, nothing is pushed).

Paths below are relative to the round skill's base directory, `$CLAUDE_SKILL_DIR` of `/improve-round` (substitute the real absolute path).

## docs

### Skill

docs-sync, shipped in this plugin: `$CLAUDE_SKILL_DIR/../docs-sync/SKILL.md` is the procedure and `$CLAUDE_SKILL_DIR/../docs-sync/tools/provenance.mjs` the
checker, unless the repo has its own checker (docs-sync's step 1: a `docs:check`-style `package.json` script, or a provenance script under `docs/tools/`,
`tools/` or `scripts/`), which is then used in its place. Read docs-sync's `SKILL.md` in full before the fix step.

The specialist applies only when the repo has a docs-sync plan, `docs/.docs-sync.yml`. Without one, docs-sync's own unattended rule makes it a skip (no
bootstrap, no maintenance pass, no stamps), and step 3 is the generic fixer alone.

### Fix step

Before the findings, with HEAD at the base commit and nothing changed yet, run a docs-sync maintenance pass over every planned doc the checker does not
report `current`:

1. Run the checker — the repo's own, else `node "$CLAUDE_SKILL_DIR/../docs-sync/tools/provenance.mjs" --repo <worktree>` — and read its whole report
   (docs-sync step 2).
2. Fix the hard failures it reports (docs-sync step 3).
3. For each `stale`, `unstamped` or `baseline-missing` doc, work from the diff, not from the doc (docs-sync step 4). A `baseline-missing` doc is a
   from-scratch read. A long work-list may fan out as docs-sync's *A large pass* says, with every agent waited for before you go on.
4. Do **not** stamp yet (docs-sync step 5 is deferred): the round's step 4 stamps, after the findings' fixes, because a doc whose sources those fixes change
   must stay unstamped. Keep the list of the docs you read, edited or not; step 4 needs it.

Nothing is changed when the pass starts, so every non-current planned doc is in scope; the feature-branch scoping in docs-sync's *Running inside a feature
branch* does not apply here.

Then the round's findings, as step 3 says. A `docs-sync:<doc path>` finding (filed by the census for a planned doc that is not `current`) is the pass's
work: it is `addressed` when the pass read that doc and step 4 will stamp it. When the round's other fixes change one of that doc's sources, step 4 cannot
stamp it: record it `skipped`, note `sources changed by this round's fixes; the next round stamps it`.

A `docs-budget:<doc path>` finding (the census files it for a planned doc over its prose-line cap) and an unkeyed *Restates code* finding (the auditor
cites a section's first line) are fixed with docs-sync's trim procedure, `$CLAUDE_SKILL_DIR/../docs-sync/references/trim.md`, under its *Unattended* rules:
apply the cut list without asking, edit only the doc, and never write an exemption (no `budget:` / `budget-reason:` plan edit).

- `docs-budget:` finding: `addressed` once the trimmed doc is under its cap (re-run the checker); otherwise `skipped`, note
  `needs an exemption: <what earning content keeps it over>`, after trimming as far as the rule allows.
- *Restates code* finding: `addressed` when the cited section is deleted or cut to only its earning sentences; `disputed` when it is not a restatement —
  note `earns its place: <contract|decision|ops fact>`, citing the section's `file:line`; change nothing, it stays open. An `addressed` one needs no
  further proof: the next audit's known-findings re-check drops it once the cited line no longer holds the claim.

Order: the maintenance pass (steps 1-4 above) runs first, then the trims, then the round's step 4 stamps as today. A trim edits prose only, so it never
changes a source; a doc whose sources the round's other fixes changed stays unstamped, trimmed or not.

### Guardrails

- All of docs-sync's hard guardrails (its `## Hard guardrails` section), unchanged. Two bite hardest in an unattended round: never stamp a doc whose diff you
  did not read, and never repoint a dead link to a source file on a guess. With no one to ask, a dead link whose story the code does not settle is left as
  it is, and the finding about it is `skipped` with what is unclear.
- Stamping only as the round's step 4 says: at the base commit, before the first commit, only docs this pass read, and only those whose sources the
  uncommitted fixes do not change. Never `--stamp-all`; never a stamp on a branch commit, so never in CI-fix mode (a stamp there does not survive the squash
  merge).
- A layout problem (`plan-drift`, `kind-mismatch`, `unaccounted`) other than docs-sync's own auto-add case goes through its bootstrap, which needs a person:
  record the finding it causes `skipped`, note `needs a person: docs-sync layout`.
- docs-sync's other questions, answered — ask none of them. *Which merge style?* Squash: the driver merges every PR with `gh pr merge --squash`, so docs
  stamp at the base commit as the round's step 4 says. *Set the mechanism up?* Never bootstrap: a repo without a plan is a skip (see *Skill*). *The doc's
  structure is now wrong?* Reconcile what the diff allows, restructure nothing (the trim procedure's in-doc deletions are its one exception), and record the
  finding `skipped`, note `needs a person: restructure`.

### Done check

Before the round's step 4, the docs-sync checker reports no hard failure: it exits 0, with no dead link and, under the plan, no layout violation. After step
4's stamps, every doc it stamped reads `current`. When a hard failure remains that the round cannot clear, the round goes on: record the failure in the
note of the finding it belongs to (`skipped`), stamp no doc it concerns, and name a failure that belongs to no finding in one `choices` line,
`docs-sync: <failure>`.

## tests

### Skill

tests-sync, shipped in this plugin: `$CLAUDE_SKILL_DIR/../tests-sync/SKILL.md` is the procedure (its *Fix pass* section, in its *Unattended* form) and
`$CLAUDE_SKILL_DIR/../tests-sync/tools/tests-sync.mjs` the CLI (`worklist`, `run-tests`, `gain`, `guard`, `measure`). Read that `SKILL.md` in full before the
fix step; this section adds the round's bounds and does not restate the pass.

The specialist applies only when the repo has a tests-sync plan, `.tests-sync/plan.json`. Without one, step 3 is the generic fixer alone (and nothing is
measured: step 1's coverage block does not apply either).

### Fix step

Before the findings, with HEAD at the base commit, run the tests-sync fix pass over the round's open `tests-sync:<path>` findings. The baseline is
`<loopDir>/coverage-r<n>.json`, which step 0/1/3 ensured is a measure of `<base>`: skip the fix pass's own step 1. Every `measure` runs with Bash `timeout`
600000 and is waited for until it exits (check its exit code before reading what it wrote), as tests-sync's *Fix pass* says.

1. **Red at base.** When the baseline records a red suite (`ok: false`), nothing is written, neither tests nor the generic fixer's changes: the round's checks
   would fail and nothing would land. Every `tests` finding (keyed or judgment) is `skipped`, note `suite red at base: <names>`, with one `choices` line
   naming the suites. With every finding skipped the round reports `needs-human`: a red suite is a bug for a person. Stop this section here.
2. **Worklist.** Write the open `tests-sync:<path>` keys to a JSON array in a file outside the repo, then run
   `worklist --numbers <loopDir>/coverage-r<n>.json --findings <file of the open tests-sync: keys> --limit 3`: a batch is at most 3 files. A `tests-sync:`
   finding whose file is not in that list is `skipped`, note `batch limit`. The `tests-stamp` finding (one for all the files whose coverage is not current)
   is not passed to `worklist --findings`: it is `skipped`, note `a stamp, not a file: the next fresh measure settles it`.
3. **Time.** Take the files in the order listed. Before each one, read `<loopDir>/session-r<n>.start` and `date -u +%s`: start no new file once 50 minutes
   have passed since the start (the session limit is 90 minutes, so the final measure and the commit still fit). Every file not started is `skipped`, note
   `time budget`.
4. **Per file**, the fix pass's shared step 3 and its acceptance filter, unchanged. Its outcome:
   - A keyed finding is `addressed` only when its file reaches `covered` in the pass's last measure; the note gives the before → after numbers and the
     cases kept.
   - Kept tests, file raised but still `below`: `skipped`, note `raised lines <a>→<b>%, branches <c>→<d>%; still below`. Its tests stay committed (they
     passed the filter) and the next round's audit re-files what remains.
   - Nothing survived the filter: `skipped`, with the reason the filter gave. A file the guard would refuse to touch (a source file, a `config` path) needs a
     person: `skipped`, note `needs a person: outside test files`; a file that only reaches coverage through a child process, or sits behind a plan
     `exclude`: `skipped`, note `needs a person: plan exclude`.
   - A product bug: `skipped`, note `product bug, see choices`, plus one `choices` line, `product bug: <file>: <case> — <what is wrong>`, the skipped case
     kept with its body as the fix pass says.
5. **The round goes on; the loop goes on only when one finding is `addressed`.** After the pass the round always goes on to the judgment findings (item 6)
   and to step 4, which commits the kept tests, the raised-but-still-`below` ones too. `needs-human` comes only from step 5's `stop` rule, when no finding
   ended `addressed` (the driver still lands the round's fix commits, stop.mjs): a round that raised files but closed none ends the loop `needs-human`,
   accepted, since a round that cannot close even the closest file needs a person. A round with no `tests-sync:` keys still tries its judgment findings.
6. **Judgment findings** (a `tests` finding that has no `tests-sync:` key and is not `tests-stamp`: a missing assertion, a mirror case, a doc's promised test)
   are the generic fixer's work, run after the tests pass, by the guides in tests-sync's `references/` and filter steps 1, 2 and 4 (builds and passes, not
   flaky, asserts); filter step 3 (coverage gain) does not apply to them. Each ends `addressed`, or `skipped` with the reason.

The tests pass runs before the generic fixer's judgment fixes, never after.

### Guardrails

- `guard --round` over the round's **combined diff**: the tests pass and the generic fixer's fixes together, run from `<worktree>` before step 4's commit.
  A refused path aborts the round's edit to it: revert that path, record its finding `skipped`, note
  `needs a person: outside test files`.
- Never edit `.tests-sync/plan.json` (an exclude, a suite or a glob change is a person's call), and never stamp: nothing in a round writes
  `.tests-sync/snapshot.json`, in CI-fix mode too (a stamp on a branch commit does not survive the squash merge).
- A fix never changes the product to make a test pass; a test failing because the product is wrong is the product-bug case above.
- Never leave a command running: every run is waited for until it exits.

### Done check

Before the round's step 4, every suite is green under the plan's own commands (the fix pass's `run-tests` for the files touched, and each plan suite for the
combined diff once the generic fixer is done). When a suite is red because of a change this round made, revert the round's test changes newest first, one
file at a time, re-running until green: each reverted finding is `skipped`, note `reverted: suite <name> red`, and drops out of the `addressed` count of
*Fix step* 5. A suite that is red on the base commit was handled by *Fix step* 1.

## dependencies

### Skill

None: the craft is pnpm itself, run from the repo root. The findings come from the script `$CLAUDE_SKILL_DIR/../audit/dependencies.mjs`, which reads
`pnpm audit`, `pnpm outdated` and the lockfile. A finding's key is `deps:<package>` for a vulnerable or deprecated package, or `deps-behind` for the one
grouped finding about direct dependencies that are merely behind their latest version. Its evidence names the advisories, the patched range and the direct
parents. Read `pnpm-workspace.yaml` before the first change: catalogs, overrides and release-age rules live there.

### Fix step

Work through the `deps:<package>` findings, worst severity first, then `deps-behind`. For a vulnerable or deprecated package take the first of these that
clears it, and stop there:

1. Update it inside the declared range (`pnpm update <package>`, with `-r` in a workspace; for a transitive package, its direct parent).
2. Raise the direct dependency to the lowest version that is patched and not deprecated, in every manifest or catalog that declares it.
3. For a vulnerable transitive package that no update of a parent fixes, add a pnpm override in `pnpm-workspace.yaml`, scoped to the vulnerable range
   (`<package>@<vulnerable range>: <patched range>`).
4. No such version exists: record it `skipped`, with that reason. Replacing a package by another is a person's decision.

Every fix commits the manifest change and `pnpm-lock.yaml` together. Read the changelog of any major version you cross and adapt the code that uses the
package; that code change is part of the fix.

**Major upgrades** happen only when a fix above needs one, and the round's checks must pass with it. When they do not and the code cannot be adapted within
the round, undo that upgrade and record the finding `skipped`, note `major upgrade breaks the checks: <what failed>`.

**The grouped finding** (`deps-behind`) gets minor and patch updates only; the major ones in it are left for a person, and a high target is reachable without
them. It is `addressed` when the round updated at least one of its packages, else `skipped`, note `only major updates left`. Its evidence shows at most ten
packages: `pnpm outdated -r` lists them all.

### Guardrails

- A Critical stays with a person, as in every round: `skipped: needs a person`. Here that is a critical advisory in a production package.
- Never add an `ignoreGhsas` entry, or any other audit exception, to raise the score: accepting a vulnerability is a person's decision.
- Never remove a dependency to clear its finding. When nothing in the repo uses it, record the finding `skipped`, note `unused: a person can remove it`.
- Never loosen the repo's install policy to make an update resolve: no lower `minimumReleaseAge`, no wider `allowBuilds`, no `--force`. Record the finding
  `skipped` with what blocked it.
- Edit `pnpm-lock.yaml` only through pnpm.

### Done check

Before the round's step 4, both hold:

- `pnpm install --frozen-lockfile` succeeds.
- A fresh check into a new state directory no longer files the key of any finding recorded `addressed`; `deps-behind` may still be filed, for the packages
  left behind:

      STATE=$(mktemp -d) && node "$CLAUDE_SKILL_DIR/../audit/dependencies.mjs" <worktree> --state "$STATE" --trusted

  Give that Bash call an explicit `timeout` of 300000 ms: with its retries it can take about 250 s. Its last line reads `dependencies: ran, <n> findings`, and
  `$STATE/dependencies.json` lists the keys. A key still filed: fix it further, or undo the fix and record the finding `skipped` with why.

When that run could not check (`dependencies: not checked: <cause>`), the fixes are unproven: end without round.json, naming the cause.
