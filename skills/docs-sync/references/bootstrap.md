# Bootstrapping a repo that has no provenance tooling

Reached from step 1 of SKILL.md — when the repo has no checker of its own and either
nothing is tracked yet or the layout has never been put under contract. The outcome is a
committed `docs/.docs-sync.yml` (the plan file), a tree that matches it, and docs
each carrying a `docs-sync` stamp as its last block.

The checker itself is not installed into the repo. It lives with the skill, at
`$CLAUDE_SKILL_DIR/tools/provenance.mjs`, and is invoked with `--repo`.

## The standard layout (one law for every repo)

Directory structure and doc kinds are global — defined once as `LAYOUT` in
`tools/provenance.mjs` (`standard-1`), never re-derived per repo:

| kind | where | what it is |
| --- | --- | --- |
| `overview` | exactly `docs/overview.md`, exactly one | the repo entry point: what the system is, the doc map, the top-level seams |
| `subsystem` | direct child of `docs/subsystems/` | only for a seam with a contract, decision or invariant to record — what it owns, its contracts, decisions, invariants |
| `workflow` | direct child of `docs/workflows/` | setup, tests, deploy, pipelines — anything you *run* |
| `index` | `CLAUDE.md`, `.claude/CLAUDE.md`, or `AGENTS.md` | normative one-liners + a pointer to the overview; explanations live elsewhere |
| `readme` | exactly `README.md` | the human front door; quick start + pointer to the overview |

What varies per repo — which docs exist, what is out of scope — is frozen in the plan
file. That split is the point: the schema is global law, the plan is the repo's signed
instance of it, and a re-run obeys the plan instead of re-deciding anything.

## Two layouts: `standard-1` and `as-is`

`standard-1`, described above, is the recommended layout and the only one this file's tables and paths describe. `as-is` is the second layout, for a repo
that already has a docs structure it wants to keep: the plan lists the docs **where they already are**.

- A `kind` is optional — on the plan entry and in the stamp. When one is given it must be one of the five above (`unknown-kind` still fires).
- The checker does not judge placement or kinds (`kindless`, `kind-mismatch`, `duplicate-*`, `kind-disagree` are off) and does not sweep for
  `unaccounted` markdown.
- It still holds the plan and the tree to each other: `planned-missing`, `planned-untracked`, `tracked-not-in-plan` and `out-of-scope-tracked` stay on.
  Stamps, staleness, links and overlap warnings run the same code under both layouts.
- Overlap warnings compare only docs that declare `subsystem` or `workflow`, so a kindless doc is never compared. Under `as-is`, give a kind to every
  doc that should be held to "one home per subject"; a repo that omits every kind has no duplicate-home detection at all.

The layout is chosen before the inventory, because it decides the table's shape (step 1). Under `as-is` the table has only **keep** rows, each at its
current path with an optional kind, and **out-of-scope** rows — no merge groups, no deletions. A markdown file in neither is simply not tracked, and
nothing will ask about it later. Moving an `as-is` repo to `standard-1` later is a migration like any
other (`references/migration.md`).

## 0. If the plan file already exists

The layout was already decided. **Follow it strictly**: do not re-derive scope, do not
propose alternatives, do not rewrite the plan because a different structure seems nicer
today. Whatever the checker reports as drift is the work-list; close the drift *toward
the plan*, with the user's confirmation, and nothing else. Editing the plan itself is a
new sign-off: propose the change, get the yes, commit the plan edit on its own, then
close the drift it creates.

### The one auto-add case

Sign-off exists because scope is a judgment call — the checker sees a path and a stamp
block, and cannot tell "this belongs in `docs:`" from "this belongs in `out-of-scope:`"
from "this should not be tracked at all." But there is one shape where the judgment has
already been made and the plan is simply behind: a doc that **already satisfies
`standard-1` in every respect the checker can verify**, and was left out of the plan by
oversight.

A maintenance pass may append that doc to `docs:` itself, without a round trip, when
**all four** hold:

1. The violation is exactly `tracked-not-in-plan` — never `out-of-scope-tracked`
   (the plan already made a contrary decision), never `unaccounted` (no stamp block,
   so nobody has claimed it as a reference doc), never `kind-disagree`,
   `planned-missing`, `planned-untracked`, or `layout-drift`.
2. The doc declares a `kind:` and draws **no** `kindViolations` — no `kindless`,
   `unknown-kind`, `kind-mismatch` or `duplicate-*`. Its path and its declared kind
   already agree with `standard-1`, so the entry writes itself.
3. It carries a `verified:` stamp. An unstamped doc is a draft nobody has read against
   the code; adopting it into the contract is a scope decision, not a correction.
4. Nothing else about it is in doubt — no dead links, no `no-sources` or `bad-sources`.

Write `path` and `kind` only. A `note:` is a human's gloss; omit it, or copy the doc's
H1 verbatim — never compose one.

Commit the plan edit **alone**, as bootstrap always does, and say plainly in the summary
that it was auto-added and on which four grounds. That keeps the edit reviewable and
revertable in one commit.

Anything that fails even one condition is a real scope question. Report it and stop —
the round trip is the point there.

This case is defined by "already satisfies `standard-1`", so it exists under `standard-1` plans only. Under an `as-is` plan a `tracked-not-in-plan` doc
is always a scope question: report it and stop.

## 1. Inventory and mapping

List every candidate:

First, the layout — it decides the shape of the table below. Offer both: **`standard-1` (recommended)** — the tree is migrated into the standard
layout and every markdown file is accounted for, so a stray or rival doc is caught the day it lands; or **`as-is`** — no file moves and the plan lists
the docs where they are, at two costs: nothing checks whether a new markdown file is accounted for, and a doc without a `subsystem` or `workflow` kind
is never compared for overlap. State that trade; the user picks. The rest of this step describes the `standard-1` table; the `as-is` table is the one
described under *Two layouts* above.

```bash
git ls-files '*.md'
```

Classify **every** result into exactly one row of a mapping table:

- **keep** — already a reference doc; gets a target path (derived from its kind) and a kind
- **merge-group** — N files describing the same subject; one target path, the sources named
- **delete** — remnants of a rival tree whose content is superseded
- **out-of-scope** — records of a moment (plans, specs, ADRs, changelogs, session
  artifacts, study guides, vendored trees), each with a one-line reason. A record that
  goes stale is doing its job; "bringing it current" would falsify it.

Present the table. Under `standard-1` every markdown file in the repo appears in it exactly once — the
checker will hold the repo to that (`unaccounted` is an error in a `standard-1` plan). Two
exemptions the checker never asks about, so they stay out of the table: a `DESIGN.md`, in
any directory and any case, which is a visual-language spec that design work owns; and
anything under a `.claude/` directory at any depth, which instructs the agent working on
the codebase rather than documenting it. Do not guess
a doc into scope to be thorough: a doc nobody maintains reports stale forever and teaches
the user to skim the report.

## 2. What has no documentation at all

Scope decides what to *track*; this step asks what is missing, framed by the vocabulary:
which seams have contracts or decisions with no home, which recurring procedures have no `workflow` doc,
whether an `overview` exists at all. Propose the gaps, each with a one-line description
of what the doc would cover.

**Write only what the user picks.** Documenting a whole codebase unasked produces prose
that reads authoritative, was never checked against anything, and would carry a stamp
claiming otherwise.

## 3. Sign-off

Nothing is written before the user approves the whole table — the layout, mapping, kinds, merges,
deletions, out-of-scope reasons, and the gap list. The approved table becomes the plan
file verbatim. Sources for each doc are proposed here too (directories are usually the
right granularity), because a doc pointed at the wrong paths reports `current` forever
while its real subject drifts.

The layout picked in step 1 is part of what the user signs off here. If they change it now, rebuild the table in the other layout's shape and get the
yes on that table — never write an `as-is` plan from a `standard-1` table or the reverse.

## 4. Write the plan and commit it alone, first

```yaml
# docs/.docs-sync.yml — layout contract. Written by /docs-sync bootstrap after
# user sign-off; every later run reads and obeys it. Edit only via bootstrap.
docs-sync-plan: 1
layout: standard-1
docs:
  - path: docs/overview.md
    kind: overview
  - path: docs/subsystems/parser.md
    kind: subsystem
    note: bank statement parsing end to end
out-of-scope:
  - path: docs/plans/
    reason: records of a moment
```

### `overlap-ok`: when shared sources are the right answer

The overlap warning reads shared sources as a duplicate-home smell, and usually it is
right. It cannot see the one case where it isn't: **two docs describing the same code at
different registers** — a reference of what exists beside a rationale for why it is that
way. Both legitimately watch the whole subsystem, and neither is the wrong home.

Reach for this only after ruling out the merge, and never to quiet a report. The test is
whether narrowing either doc's `sources` would cost a **true** signal — if the doc would
stop being flagged for a change it genuinely describes, the sharing is honest and the
exemption is the correct fix. If narrowing loses nothing, narrow instead.

```yaml
overlap-ok:
  - pair: docs/subsystems/api-reference.md ~ docs/subsystems/datastore.md
    reason: same files, different register — what exists vs why this engine
```

Both docs must be planned above, the reason is required, and the order does not matter.
Like every other line in this file it is a sign-off: propose it, get the yes, commit the
plan edit on its own.

Commit it before any move or merge: `docs: adopt docs-sync layout plan (standard-1)`.
From this commit on the checker exits non-zero — that red state **is** the migration
to-do list, and an interrupted migration resumes deterministically: the next run's step 0
reads the plan and the drift report says what remains.

Under `as-is` the plan's second line is `layout: as-is`, a `docs:` entry may omit `kind:`, and the commit is
`docs: adopt docs-sync layout plan (as-is)`.

## 5. Execute

- Existing docs that move, merge, or die: follow `references/migration.md` — it carries
  the stamp-preservation law and the commit sequence.
- Missing docs the user picked in step 2: follow `references/authoring.md`, one at a time.
- Under `as-is` there is no migration: nothing is moved, merged, renamed or deleted. Each listed doc that has no stamp block yet gets one — its
  approved `sources` (and its `kind` if the plan gives one), no `verified:` line — so it reports `unstamped`. Bootstrap never stamps a doc it did not
  write.

Then run the checker and expect green. The expected asymmetry to state in the summary:
docs written or merged this pass are stamped only after the user's review; moved-only
docs keep the stamps they had.

## Guardrails

- **Bootstrap never mints a stamp without a review.** For a pre-existing doc, proposing
  scope and sources is not the same as someone having read it against the code — it comes
  out `unstamped`. A moved-only doc keeps its old stamp (the stamp names code, not the
  doc's path). A merged doc is new prose and comes out unstamped until reviewed. A doc
  authored this pass is stamped at the commit the user reviewed it against.
- **Never replace tooling the repo already has.** A repo with its own checker keeps it;
  bootstrap then only adds what is missing around it, and says so.
- **The plan is written by this pass, read by every other.** The maintenance pass and the
  checker never modify it.
