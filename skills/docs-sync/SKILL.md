---
name: docs-sync
description: >-
  Bring reference docs back in line with the code via each doc's provenance stamp: report drift, rewrite only the touched sections, re-baseline, fix dead links; sets the mechanism up on an untracked repo. Use on /docs-sync or "the docs are stale".
trigger: /docs-sync
---

# /docs-sync — update the docs the code actually moved under

Reference docs go stale silently. Nobody notices that a route moved out of `app.ts`,
or that a paragraph describes a table column that was renamed, because nothing compares
prose to code. This skill closes that loop using a **provenance stamp** per doc: the
commit the doc was last verified against. `git diff <stamp>..HEAD` over the sources that
doc describes is the work-list, and it is usually a handful of files, not the repo.

### The stamp

It is an HTML comment, and it is the **last block in the doc**:

```markdown
<!-- docs-sync:
  sources:
    - server/lib/chat.ts
    - client/src/components/ChatDrawer.tsx
  kind: subsystem
  verified: 8326b88586603f5ad72061c686d3d33bd8f50f67
-->
```

`verified:` must be a commit id, 7 to 64 lowercase hex digits. Any other value, a branch name included, reads as `baseline-missing`.

A comment because every renderer hides it: GitHub turns leading YAML frontmatter into a
table, which put provenance plumbing at the top of the rendered page. Last in the file
because the reader came for the prose, and because anchoring to the tail means a stamp
*quoted* inside a doc can never be mistaken for that doc's own. The corollary is a real
rule: **nothing may follow the stamp.** Prose appended after it makes the doc read as
unstamped — with a plan in place the checker says `planned-untracked`, so it surfaces.

A source is a git path from the repo root (a file, a folder or a pathspec); it may hold spaces, and it ends at the end of its line or at a ` #` comment.

`docs-sync:` in leading frontmatter is the legacy shape. It is still read, so a repo
stamped by an older version of this skill keeps working untouched, and `--stamp` converts
a doc as it stamps it. To convert without touching any baseline:

`$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the skill loads — substitute the real absolute path.
```bash
node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" --repo . --migrate-all
```

That moves shape only — every `verified:` sha is carried across as-is, which is why
`--migrate-all` is safe in a way `--stamp-all` never could be: it cannot discard a
work-list. Commit it on its own, separately from any prose change.

This is a **maintenance** pass, not an authoring pass. You are reconciling existing prose
with a diff — not rewriting docs you think could be better.

## Hard guardrails (do not violate)

- **Never restamp a doc whose diff you did not read.** Restamping is the only
  irreversible act here: it discards the work-list. A blanket `--stamp-all` after a
  partial pass buries real drift permanently and makes the mechanism worse than having
  none. Restamp exactly the docs you reviewed, one at a time if in doubt.
- **Never amend or rebase a commit after stamping against it.** The stamp records a SHA,
  and amending orphans it. The checker catches this — it tests ancestry, not existence, so
  an orphaned baseline reports `baseline-missing` rather than a comfortable "current" —
  but catching it only tells you the doc has lost its baseline and must be re-read from
  scratch. Commit the prose first, then stamp, then commit the stamp as its own follow-up,
  so the baseline is always a real ancestor of `HEAD`.
- **Never invent a claim.** Every sentence you add or change must trace to a line in the
  diff you just read. If the diff doesn't tell you what the new behavior is, read the
  code — and if it is still unclear, leave the prose alone and say so.
- **A dead link to a source file is never auto-fixed.** The file existing at a new path
  is a guess; the file having been deleted is a different story with different prose. Ask,
  or read enough to know which happened. Repointing a path to make a checker green while
  the surrounding paragraph still describes deleted code is the failure this rule exists
  to prevent.
- **Do not restructure.** No splitting, merging, moving, or renaming docs; no new
  sections that aren't required by the diff. Structure is a separate, deliberate decision,
  and it has exactly one home: `references/migration.md`, reached through bootstrap. The one
  in-doc exception is deleting restated sections under `references/trim.md`.
- **Never delete a decision or invariant.** A trim removes content that restates code, never
  the reason something is the way it is.
- **An exemption is the user's, never written unattended.** A `budget:` exemption in
  `docs/.docs-sync.yml` is a human layout decision, written only through bootstrap with the
  user's reason; a headless run trims as far as the rule allows and reports `needs an exemption`.
- **Maintenance never writes or edits `docs/.docs-sync.yml`**, with exactly one
  exception. The plan file is the layout authority. Re-deriving layout from the tree, or
  "fixing" plan drift by restructuring during a sync pass, defeats the contract that
  makes re-runs deterministic. Layout changes go through bootstrap. The exception is the
  auto-add case in `references/bootstrap.md` — a `tracked-not-in-plan` doc that already
  satisfies `standard-1` on every checkable axis and carries a stamp may be appended to
  `docs:` in its own commit. It is narrow on purpose: it corrects a plan that fell
  behind, and never decides scope. It applies to `standard-1` plans only; under an
  `as-is` plan every `tracked-not-in-plan` doc is a scope question.
- **Do not add volatile data.** Test counts, row counts, timings, file counts — anything
  that changes without anyone editing the doc. If you find some, remove it and point at
  the command that prints it.
- **Respect the register split.** Behavior and rationale belong in the docs. If a
  *convention* changed, update the one normative line in `CLAUDE.md`/`AGENTS.md` — never
  copy an explanation back into it. One home per fact; everything else links.
- **Bootstrap never stamps a doc it did not write.** Scope and sources are proposals a
  human corrected; a baseline is a claim that someone read the doc against the code. For a
  doc that was already in the repo, bootstrap has done the first and not the second, so it
  comes out `unstamped`. A doc written during bootstrap is different — the authoring pass
  read the code and the user read the result — and it is stamped at that commit.
- **Never replace tooling the repo already has.** A repo with its own checker keeps it.
  Swapping in this skill's script rewrites a contract other people and other machines may
  depend on, to gain nothing the existing one wasn't already doing.

## Procedure

### 0. Read the layout contract

Before anything else, read `docs/.docs-sync.yml`. If it exists it is the repo's
layout contract — which docs exist, at which paths, of which kind, and what is
deliberately out of scope. This pass obeys it and the checker enforces it. If the
checker reports plan drift or a kind mismatch, that is a bootstrap-register
problem: report it and point at `references/bootstrap.md` / `references/migration.md`;
never fix layout inline during a sync pass. The lone exception, for `standard-1` plans
only, is the auto-add case in `references/bootstrap.md` step 0 — read it before acting on
a `tracked-not-in-plan` line, and route every other violation to the user as before. No
plan file means legacy mode — layout checks are advisory and nothing below changes.
An `as-is` plan (`layout: as-is`, a repo that kept its own docs structure) switches off the placement and kind checks and the `unaccounted` sweep,
keeping `unknown-kind` and the plan ↔ tree membership checks; the pass otherwise runs the same.

### 1. Find or bootstrap the repo's checker

Look, in order, for a `docs:check`-style script in `package.json`, then for a provenance
script under `docs/tools/`, `tools/`, or `scripts/`. **If the repo has one, use it** —
whatever shape it is in, it is the repo's own and other people may depend on it.

Otherwise use the checker that ships with this skill:

```bash
node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" --repo .
```

If it reports that nothing is tracked yet, the repo has never been set up. Follow
`references/bootstrap.md`: it decides scope with the user, asks which undocumented parts
of the codebase deserve a doc and writes the ones they pick, proposes each doc's sources,
and writes each doc's stamp. Then continue from step 2 over whatever is still `unstamped`.

**Unattended, an untracked repo is a skip, not a bootstrap.** Bootstrap cannot run without a person: every step of it waits on a sign-off. In a run with no
way to ask (a scheduled routine, a headless session, no AskUserQuestion), stop here. Report one line saying that docs-sync is not set up in this repo and
that one interactive `/docs-sync` run sets it up. Do not open `references/bootstrap.md` to check, because this paragraph already decides it.

Do not invent a stamp format or hand-roll a checker inline. Bootstrap is the only way to
create the mechanism.

Bootstrap is also the only place this skill writes prose that isn't reconciling a diff, and
it does so under `references/authoring.md` — a different register with its own rules. The
maintenance pass below never authors. If you find yourself wanting a doc that doesn't
exist while running steps 2-6, say so and stop; do not write it there.

### 2. Run it and read the whole report

```bash
node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" --repo .
```

The output is not equally urgent:

| Signal | Meaning | Urgency |
| --- | --- | --- |
| dead link / anchor | the doc is **wrong** — it points at a file or heading that isn't there | fix first; exits non-zero in every mode |
| `plan-drift` / `kind-mismatch` / `unaccounted` | the tree and the layout contract disagree — a doc is unplanned, mis-kinded, misplaced, or a stray markdown file is accounted for nowhere | exits non-zero when a plan exists; fix via bootstrap/migration, never inline. Sole exception, under a `standard-1` plan only: a `tracked-not-in-plan` doc meeting all four auto-add conditions in `references/bootstrap.md` step 0 |
| `baseline-missing` | the doc's stamp names a commit that is no longer in history — someone amended or rebased under it — or its `verified:` value is not a commit id | fix next; until it is re-reviewed and restamped, this doc has no staleness signal at all |
| `bad-sources` | the stamp lists a source git cannot read (an absolute path, or one above the repo root), or one that names no file git knows, at the baseline or now, printed as `bad source: <path>`, so nothing was compared | fix first: correct the path in the stamp's `sources`; exits non-zero in every mode, because until then this doc has no staleness signal at all |
| `stale` | the doc **may** be behind — files under its sources changed | the work-list |
| `unstamped` | staleness unknown — treat the whole doc as suspect | read it, then stamp it |
| `no-sources` | the doc is tracked but describes nothing | give it sources or take it out of scope |
| `overlap` warning | two seam docs claim mostly the same sources — the duplicate-home smell | advisory in every mode; usually decide the one home via a merge in migration. When the sharing is honest — a reference doc and a rationale doc over the same code — declare the pair `overlap-ok` in the plan instead (a bootstrap edit, never a sync one) |
| `budget: <N> over` section | a doc has more prose lines than its kind's cap (listed `<path> <lines>/<max>`, with the reason when an exemption set the cap) | a warning, never an exit code; trim it in step 4b |

A **`current`** doc is done. Do not open it — unless the `budget:` section lists it.

### 3. Fix the hard failures

Dead anchors are usually a renamed heading — find the new heading and repoint, or restore
the heading if the rename was accidental. Dead source links follow the guardrail above:
find out whether the file moved or died, and fix the prose accordingly, not just the path.

### 4. Per doc, work from the diff — not from the doc

For each doc the report lists as stale:

```bash
git diff <baseline-commit>..HEAD -- <the files the report named>
```

Read that diff. Then, in the doc, change **only** the sections those changes touch. A
100-line doc with one changed source usually needs one paragraph edited, sometimes
nothing at all — a source file can change without changing anything the doc asserts, and
"no edit needed" is a perfectly good outcome. Say that rather than manufacturing an edit.

On a feature branch the whole stale list is **not** your work-list — see
[Running inside a feature branch](#running-inside-a-feature-branch) before you start
working down it.

Watch for the drift the checker cannot see, since it only knows paths and headings:

- a path the doc names in **prose or a table cell** rather than as a link
- a route, column, function, or constant that was renamed
- a threshold or default whose value changed
- an invariant the diff **weakened** — those matter most, because the doc is what stops
  someone re-breaking it
- a doc's `## Invariants` block that no longer matches the rules the code enforces

When the stale list is long, or the diff is too big to read in one context, use [A large pass](#a-large-pass-fan-out-on-one-brief) and don't work down the
list alone.

### 4b. Trim over-budget docs

For each doc the `budget:` section lists, follow `references/trim.md`: cut what restates code, keep contracts, decisions and operational facts, edit only the
doc. Attended, show the cut list and apply after the user's yes; unattended, apply it without asking and never write an exemption. On a feature branch, trim
only docs this branch pushed over their cap or wrote, unless a finding names the doc; list the rest in the report as "over budget, not trimmed on this branch".

### 5. Restamp only what you reviewed

```bash
node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" --repo . --stamp docs/<that-doc>.md
```

Then re-run the checker and confirm: the docs you handled are current, the ones you did
not are still listed as stale. A doc you consciously decided needed no edit **is**
reviewed — restamp it, and say in your summary that you read its diff and it changed
nothing the doc claims.

### 6. Report what you did

Per doc: the sources that moved, what you changed (or why nothing), and whether you
restamped. Name anything you deliberately left for a human — a dead link whose story you
couldn't determine, an invariant that looks weakened, a doc too far gone to reconcile
from a diff. Those are the valuable findings; don't bury them under the mechanical ones.

## A large pass: fan out on one brief

The first pass after a week or more of merges can stale most docs over a diff of tens of thousands of lines. One context cannot read all of it, so split
the docs across parallel subagents. You stay the controller: they edit prose, and you stamp it.

- **Grouping.** Each doc is owned by exactly one agent, and no two agents edit the same file. Group docs that share sources, so a diff is read once.
  Keep a group to about five ordinary docs. Give the wide docs (the overview, the readme, the index file) and any `baseline-missing` doc an agent of
  their own, because each of those is a from-scratch read. Leave `current` docs out of every group.
- **The brief.** Fill in `references/subagent-brief.md` and paste it into **each dispatch prompt**. A shared brief file that the agents are told to read
  gets followed less: a run whose brief carried the CodeGraph line only in a file made 0 CodeGraph calls across 7 agents (2026-10-24). The template
  carries this skill's guardrails, because a subagent never sees this file.
- **Where reports go.** Use your scratchpad directory, given as an absolute path, or a directory you created in the repo's worktree. A subagent's write
  to `/tmp` can be refused, and the report then lands inline in your context anyway.
- **When the agents finish**, read the combined `git diff`, not each report. Check that no stamp block or `docs/.docs-sync.yml` changed, and that no new
  prose carries volatile data. Then stamp every doc an agent reviewed, edited or not, as step 5 says. A caller's instruction to re-baseline "only the
  docs it rewrote" leaves the read-and-unchanged docs stale, so the next pass pays to read them again. Follow the caller anyway, and name those docs in
  the report.

## Running inside a feature branch

A branch that touches a widely-shared source — an `api.ts`, a config module, a shared
types file — stales every doc that names it, most of which have nothing to do with the
feature. Step 4 reads as "work down the stale list"; on a branch that is wrong twice
over. It drags unrelated doc churn into a feature PR, and it pressures you into
restamping docs you only skimmed so the checker comes back green. Restamping is the
irreversible act here — a skim-and-stamp buries the real drift permanently, which is
worse than the stale line you were trying to clear.

**Scope the pass to what your own change actually affected.** Sharing a source file is
not the test; the test is whether your diff changed something the doc *asserts*. A file
that merely grew a new export, handler, or branch usually changes nothing an unrelated
doc claims — that doc leaves the pass untouched and unstamped, still listed as stale.
Put it in the report: "staled by this branch, not reviewed" is a useful line that hands
the next full pass a real work-list. A silent restamp hands it nothing.

The same scope applies to step 4b: trim only docs this branch pushed over their cap or wrote (unless a finding names the doc, as a round's `docs-budget:`
findings do); the rest are "over budget, not trimmed on this branch".

### ⚠️ A stamp set on a branch does not survive a squash merge

The checker tests **ancestry**, not existence. Squash-merging or rebasing replaces the
branch's commits with new ones, so every `verified:` sha stamped on the branch stops
being an ancestor of the base branch, and each of those docs reports `baseline-missing` —
the state with no staleness signal at all, which the guardrails above call out as needing
a from-scratch re-read. Docs written *on* a feature branch are the common casualty: they
are stamped at a branch commit by construction.

On a branch destined for a squash merge, use one of these:

- **stamp after the merge**, from the base branch, against the squashed commit — the
  simplest correct order, and the one to prefer when you know the merge style up front; or
- **stamp on the branch and re-stamp once it lands** — fine, provided someone actually
  does it. The prose is correct either way; only the provenance pointer dangles.
- **per doc, stamp at the base commit before the prose is committed.** A doc none of whose sources the branch changes may be stamped there, whatever else
  the branch changes. `--stamp` records `HEAD`, and before your first commit `HEAD` is the base commit, which is already on the base branch and so survives any
  merge style. That baseline is honest for that doc because the code you read for it *is* the code at the base commit. Stamp those docs there, then commit
  their prose and stamps together. That one commit is the exception to "commit the prose first, then stamp". A doc whose sources the branch changes cannot
  take this; use one of the two options above for it.

A true merge commit keeps the branch's commits in history, so stamps set on the branch
stay valid and nothing extra is needed. If you don't know the repo's merge style, ask —
it changes the right order of operations, not just a detail.

## When the sync reveals something bigger

Sometimes the diff shows the doc's *structure* is now wrong — a feature split in two, or
a section that describes something no longer in the codebase. That is out of scope here
(see the guardrails). Finish the reconcilable parts, restamp those, and tell the user
plainly which doc needs a restructure and why. Reorganizing a doc during a maintenance
pass hides the content changes inside a large diff nobody can review.
