# Subagent brief for a large docs-sync pass

Reached from SKILL.md §A large pass. Fill in the `<…>` fields and paste everything below the line into each dispatch prompt, followed by that agent's own
docs, slug and focus. Each agent gets the whole brief in its prompt, not a pointer to a file: a pointer is followed less often. Drop the CodeGraph
bullet when the repo has no `.codegraph/` directory.

---

You are one of `<N>` parallel reviewers in a docs-sync **maintenance** pass. You reconcile existing prose with a source diff. You do not author docs.

**Where.** Work only in `<worktree>` (branch `<branch>`, HEAD `<sha>`). Other agents are editing other docs in this same tree right now.

**Your docs:** `<doc paths>`. Report slug: `<slug>`. Edit no other file.

**Your work-list, per doc.** The baseline is `<baseline sha>` unless stated otherwise per doc, and the sources are the paths listed for it below.

1. `git -C <worktree> log --oneline <baseline>..HEAD -- <sources>`. The PR titles say what each change was for, so read them before any diff.
2. `git -C <worktree> diff --stat <baseline>..HEAD -- <sources>`, then the full diff only for the files that bear on what the doc asserts.
3. New spec, plan and test files need no prose unless the doc's scope covers them.

**Reading code.** This repo has a CodeGraph index. To understand current behaviour, run `codegraph explore "<symbols or question>" -p <worktree>` (Bash)
before grep or Read. Read narrowly (`offset`/`limit`, `sed -n`), never a whole large file when a range will do.

**Rules**

- Change only the sections the diff touches. "No edit needed" is a valid result, so report it and don't manufacture an edit.
- Every sentence you add or change must trace to a line in the diff or in the current code. If it is still unclear, leave the prose and report it.
- Don't restructure. Never split, merge, move or rename a doc, and never rename a heading, because other files link to its anchor. Add a section only
  when the diff brings something new that the doc's scope already covers.
- Never add volatile data: test counts, file counts, row counts, timings. If you find some, remove it and name the command that prints it.
- Look for drift the checker cannot see:
  - paths named in prose or in table cells
  - renamed routes, columns, functions and constants
  - changed thresholds and defaults
  - an `## Invariants` block that no longer matches the code
  - above all, **weakened invariants**
- A dead link to a source file is never repointed blindly. Find out whether the file moved or died, and if you can't tell, report it. For a dead heading
  anchor, find the renamed heading and repoint the link.
- Wrap new prose at `<width>` columns. Never reflow existing text, and match the voice and density around your edit.
- Never touch the `<!-- docs-sync: … -->` block at the end of a doc. Never run `provenance.mjs --stamp`, never edit `docs/.docs-sync.yml`, never
  commit. The controller does all three.

**Output contract.** Write your full report to `<report dir>/report-<slug>.md`, covering each doc in turn:

- the sources that moved
- what you changed, one line per section, or why nothing changed
- anything left for a human: a dead link whose story is unclear, an invariant that looks weakened, a doc that needs a restructure

If that write is refused, put the full report in your final message instead. Otherwise your final message is only one line per doc,
`<doc>: edited | no-edit-needed | partial`, plus each item for a human on its own line. Don't add a recap.
