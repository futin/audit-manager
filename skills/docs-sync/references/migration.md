# Migrating an existing docs tree to the standard layout

Reached only from `references/bootstrap.md`, after the mapping table is signed off and
the plan file is committed. This is the one register allowed to move, merge, and delete
docs. The maintenance pass never enters here.

Moving a repo from the `as-is` layout to `standard-1` is a migration like any other: the mapping is proposed and signed off, the plan's `layout:` line
changes in the plan commit, and the moves follow this file. A sync pass never does it, however far the repo's own structure is from the standard one.

## The stamp-preservation law

A `verified:` stamp asserts that someone read the doc's claims against its sources at
that commit. Whether an edit may keep the stamp follows from whether it can change a
claim:

- **Preserves the stamp**: `git mv` of the doc; rewriting a link *target* because the
  linked file moved; adding a `kind:` line to the stamp; whitespace. The checker's
  staleness test never reads the doc's own path — it diffs the stamped commit against
  `HEAD` over the doc's *sources*, which are code paths — so none of these invalidate the
  baseline.
- **Forfeits the stamp**: touching any sentence. A doc whose prose changed is reviewed
  again or it is not stamped.
- **Merged docs are new prose.** They get a fresh stamp block — the union of the
  parents' `sources` as approved in the plan, a `kind:` — and **no** `verified:` line.
  They earn a stamp only through a review, like any authored doc.

One side effect to expect, not fear: a doc whose `sources` list names markdown paths
that this migration moves or deletes goes `stale` at the next check. That is the
mechanism working — its sources changed — and the re-review is genuinely due, because a
path it depends on is gone.

## Commit sequence for a migration wave

Four commits, never amended (amending would orphan every stamp recorded after the
amended commit — the baseline must stay an ancestor of `HEAD`):

1. **Commit A — the contract.** `docs/.docs-sync.yml` alone (done in bootstrap step 4).
   The checker goes red; the drift report is the to-do list and the resume point.
2. **Commit B — the mechanical wave.** Every `git mv` for moved-only docs, their new
   `kind:` stamp lines, and the repo-wide rewrite of links and path references that
   the moves broke — prose mentions, code comments, and links inside out-of-scope records
   too (repairing a path in a record is mechanical repair, not falsification). One
   commit, so rename detection binds each move to its link fixes. Every old stamp
   survives this commit and is still valid.
3. **Commit C — the substantive wave.** Merged docs written at their target paths;
   merged-away files and rival-tree files `git rm`'d; the `index` doc's map reduced to
   its pointer at the overview. Every merged sentence traces to one of the parent files
   or to code read during the merge — the no-invented-claims rule applies here exactly as
   it does in the sync pass.
4. **Review pass — no commit.** The user (or a verification pass against the code) reads
   every merged doc and every doc whose sentences changed.
5. **Commit D — stamps alone.** `--stamp` each reviewed doc. HEAD at stamp time is
   commit C — an ancestor of D once committed — the standard prose→stamp→commit-stamp
   protocol.

Then run the checker and expect exit 0: no drift, no dead links, moved-only docs
reporting whatever their real code status is, merged docs `current`.

## What migration never does

- Never rewrites a doc "while it's open anyway." Content improvements ride the normal
  stale→reconcile loop, where the diff justifies each edit. Mixing them into a move hides
  them inside a diff nobody can review.
- Never deletes content that exists nowhere else without the mapping table saying so.
  A delete row in the table is a user decision; discovering mid-merge that a "duplicate"
  paragraph is actually unique means stopping and asking, not dropping it.
- Never touches `docs/.docs-sync.yml` outside bootstrap's sign-off step.
