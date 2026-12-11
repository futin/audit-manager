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
