# Writing `conventions.md`

Reached from SKILL.md step 3 when `$STATE/conventions.md` is about to be written; not on a resume that already has it.

### The conventions brief

**When writing `conventions.md`, spend one pass reading what this repo says about itself.** The census measures *shape* — counts, paths, churn —
and says nothing about *intent*, so an auditor handed only census data has to infer design
intent from source. It routinely infers wrong in the same direction: it reads a deliberate,
documented decision as a defect. Those findings look strong (they cite real code), survive
into the skeptic pass, and are refuted there at full price — a third of one run's verification
budget went to refuting three conventions the repo had written down, one of them stated in a
source comment the auditor had open.

Read, in this order, and stop when you have enough: the repo's `CLAUDE.md` / `AGENTS.md`
(root and `.claude/`), any doc it points at for conventions, and the root `README`. Then write
a short block — a dozen lines, not an essay — stating only decisions that would otherwise read
as defects. Each line is the rule plus **where it is written**, so an auditor can weigh it
rather than take your word. A category the repo says nothing about gets no line, and a brief of the single line "none written" is fine:

- **Deliberate omissions.** Platforms, themes, viewports, browsers, features the project has
  ruled out of scope. An auditor that does not know will file every one of them.
- **The testing architecture, always — this is the line most worth getting right.** Whether the
  package has a DOM/browser test environment at all, and what the project's convention is about
  what gets tested and what does not (e.g. "pure logic lives in tested `*.ts` modules, JSX is
  untested by design"). Without it the `tests` auditor files every unrendered component and
  every untested hook as a coverage gap, and each one is correct about the absence and wrong
  about it being a gap. Confirm it from the package's own `package.json` and test config, not
  only from prose — a stated convention and an installed jsdom disagree sometimes.
- **Structural choices the project has already argued.** A single global stylesheet, a monolith
  kept on purpose, a hand-maintained mirror with a stated reason, a documented duplication.
- **Language/module rules that differ per package.** Import extensions, module resolution,
  naming traps the repo warns about.
- **Data scale, whenever `db` or `runtime` runs.** One line: the largest real data volume the
  repo, its docs or the user's memory names (row counts, database size, "production holds X"),
  with where it is written; else the largest `db.dataFiles` entry, labelled "local copy, real
  size unknown"; with neither, "data scale unknown". Auditors read code, not data, so without this line every query is judged at
  fixture size and a 40-second production read passes as fine.
- **Size premises, as premises.** A documented performance or caching trade-off whose reason is a
  size claim ("cheaper than the cache row", "the table stays small", "fast enough") goes in as
  "premise to check at the stated data scale", never as a settled convention. An auditor told a
  choice is deliberate will not re-weigh its premise unless the brief asks it to.

Two boundaries on this. It is a brief, **not a shield**: a convention explains a choice, it
does not immunise it, so tell the auditor a documented decision can still be reported when the
evidence is that it is actively costing something — just never reported *as a surprise*. And
it is not licence to pre-judge findings: state what the repo says, not what you expect the
auditor to conclude.
