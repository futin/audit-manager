# Writing a reference doc that does not exist yet

Reached from step 2 of `bootstrap.md`, once the user has picked which parts of the
codebase deserve documentation. This is the **opposite register** from the sync pass:
that pass may not invent a claim, and this one does nothing but make claims. Every rule
below exists to keep those claims true.

Nothing here runs unasked. The user names what gets written, reviews each doc, and only
then does it get a baseline.

## The rule that makes a stamp honest

A doc written by reading the code can be stamped at `HEAD`, because the authoring pass
genuinely read the code it is stamped against — the same standard the sync pass meets. A
doc written by pattern-matching on file names cannot. So:

- **Read every file you are about to describe.** Not the directory listing, not the
  imports, not a summary — the code. If you describe a pipeline, read it end to end.
- **Every sentence traces to something you read.** A claim you cannot point at a file for
  does not go in the doc.
- **Tests are the best source for behavior.** They state what the code is supposed to do
  in cases the implementation alone leaves ambiguous.
- **Git history is the only source for intent.** If neither the code, its tests, nor a
  commit message says *why* something is the way it is, write what it does and leave the
  why out. An invented rationale is the most expensive kind of wrong: it survives, gets
  quoted, and steers later decisions.

## Guardrails

- **The kind comes first; the path follows from it.** You do not choose paths. Propose
  the plan entry — `overview`, `subsystem`, or `workflow`, with the path derived from the
  kind per the standard layout — get the user's yes, and land the doc and its plan entry
  in the same commit, so the checker never sees a tracked-but-unplanned doc. That is
  `standard-1`. Under an `as-is` plan the path is the user's choice and the `kind` is optional; the doc still lands
  together with its plan entry, after the user's yes.
- **One doc per subsystem, with sources you can name.** Write the `sources` list before
  the prose. If you cannot name the paths a doc describes, its scope is wrong — split it
  or narrow it until you can.
- **Links are written doc-relative** (`../../src/parser.ts`), not repo-root-relative. The
  checker tolerates both; GitHub rendering does not.
- **A section earns its place or it is cut.** It must hold a *contract* (the shape of something crossing a boundary the code on one side does not show), a
  *decision* (why, the failure prevented, the invariant) or an *operational fact* (ports, env keys, required checks, release steps); anything else restates
  code. Regenerable lists — every route, every field, every export — belong to the code, and a doc that duplicates them is stale on the next commit. Describe
  what the code cannot say: the contracts at the seams, the decisions and why, what breaks if you get it wrong. Prose-line caps: overview 150, workflow 200,
  subsystem 300, readme 300; `index` is uncapped. A doc that needs more takes an exemption (`budget:` + `budget-reason:`) through bootstrap.
- **No volatile data.** Test counts, file counts, timings, row counts. Same rule as the
  sync pass: if a number changes without anyone editing the doc, point at the command that
  prints it instead.
- **Respect the register split.** A *convention* stays one normative line in
  `CLAUDE.md`/`AGENTS.md`; the explanation behind it lives here and gets linked. Do not
  copy prose between them — the whole point is one home per fact.
- **Do not touch existing docs.** Writing a new doc is not licence to restructure the ones
  already there. If a new doc overlaps an old one, say so and let the user decide.
- **Write it once, at the level a newcomer needs.** Not a tutorial, not a reference card:
  the thing that would have saved you a week on this codebase.

## Shape by kind

The layout's directory rules are checker-enforced; the shape below is an authoring norm —
follow it, but a heading is never worth gaming a checker over (the checker does not read
headings for this reason).

| kind | shape |
| --- | --- |
| `overview` | opening paragraph (what the system is, one breath) · `## Map` — one link + one line per tracked doc, the **only** full doc map in the repo · `## Architecture` — the top-level seams, what owns what, in a few lines |
| `subsystem` | opening = what this subsystem owns · `## Contracts` · `## Decisions` · `## Invariants` — the section the sync pass watches hardest |
| `workflow` | opening = when you run this · `## Steps` · `## Verification` · `## Failure modes` |
| `index` | normative one-liners only, one pointer line to `docs/overview.md`, no explanations (the register rule) — no required headings |
| `readme` | what it is, quick start, pointer to `docs/overview.md`; human front-door register |

## Procedure, per doc

Work one doc at a time. A batch of eight written before any review is eight chances to
have been confidently wrong in the same way.

1. **Read the code the doc will cover.** All of it, including the tests.
2. **Write the `sources` list**, then the prose.
3. **Show it to the user and stop.** They read it against what they know. Corrections go
   in before anything else happens.
4. **Only after they accept it:** write the stamp — `sources` and `kind` — as the last
   block in the file, then stamp it (under `standard-1` the `kind` is required; under an
   `as-is` plan it is optional):

```markdown
<!-- docs-sync:
  sources:
    - server/src/services/parser/
  kind: subsystem
-->
```

```bash
node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" --repo . --stamp docs/subsystems/<new-doc>.md
```

5. **Commit the doc and its stamp**, then move to the next one.

Nothing goes below that block. It closes the file, and a doc with prose after it reads as
unstamped to the checker.

A doc the user has not read stays `unstamped`. Their review is the thing the baseline is
claiming happened, and no amount of care during writing substitutes for it.

## What comes out

Newly authored docs are `current` — someone read them against the code at that commit.
Docs that already existed in the repo come out of bootstrap `unstamped`, because nobody
has verified them yet. That asymmetry is correct and worth stating in the summary: the
new docs were written against `HEAD`, the old ones are still waiting for their first
review pass.
