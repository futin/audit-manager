# Docs earn their place — design

Date: 2026-12-11. Status: draft, awaiting approval.

## Intent

Reference docs cost more than they return when they restate code. Measured over past sessions: reference-doc tool calls are ~8% of code tool calls in
audit-manager (2.0k vs 11.4k over 557 sessions) and ~7% in backlog-manager (9.2k vs 63k over 2,835 sessions), yet 42 of 73 audit-manager commits since
2026-12-01 and 138 of 216 backlog-manager commits since 2026-11-01 touched docs. The agent orients from code (grep first); a doc helps only where the code
cannot speak: a contract between two components, the reason behind a decision, an operational fact.

The user wants the docs trimmed to that, and the tooling to hold the line: when `/docs-sync` or the `/audit` docs dimension (and so `/improve docs`) runs,
it must judge docs by the new rule and must stop pushing them to grow. This spec changes the tooling. Trimming the two repos' docs is a later run of the new
tooling, not this branch.

## The rule

A doc section **earns its place** when it holds at least one of:

1. **Contract** — the shape of something that crosses a boundary the code on one side does not show: a file one component writes and another reads
   (`run.json`, `loop.json`, `coverage.json`), a CLI or HTTP surface another program calls, a format another repo consumes.
2. **Decision** — why something is the way it is: the failure it prevents, the alternative rejected, the invariant that must not be broken.
3. **Operational fact** — what a person or agent must do or know to run, release, recover or configure the system, and cannot learn from one file:
   ports, env keys, required CI checks, release steps.

Anything else **restates code**: what a module does, where files live, call flows, lists of routes, fields or exports that the code itself enumerates
(a field list *is* a contract when it documents a persisted or cross-process format — rule 1 wins). Restated content is, by definition, already in the
code, so deleting it loses nothing; a fact the code does *not* say is not a restatement and stays.

The rule is repo-agnostic: the skills ship in the plugin and run on other repos.

## Goals

- `/docs-sync` (checker and skill) and the `/audit` docs dimension apply the rule and a measured size budget.
- `/improve docs` fixes budget and restates-code findings by trimming, safely and unattended.
- Bootstrap and authoring stop proposing docs that would not earn their place.
- Trimming docs never makes the docs grade worse by itself.

## Non-goals

- Trimming audit-manager's or backlog-manager's docs in this branch (a follow-up run of the new tooling per repo).
- Pruning `docs/superpowers/` (already out of docs scope; `/superpowers-prune` handles it).
- A code graph or generated doc index (the 2026-11-04 A/B in the user's global CLAUDE.md measured 1.12× cost, no gain).
- Changing the stamp, staleness or dead-link mechanics.

## Anti-goals

- **Deleting a reason.** An unattended trim that removes a decision or invariant rationale is worse than a long doc. A trim never deletes rule-2 content.
- **A budget the agent can silence.** Exemptions are a human layout decision; no unattended path writes one.
- **Flagging the lean docs.** A measure that flags workflow and contract docs while missing bloated ones (see Approaches, A) is noise.

## Approaches

Enforcement (user picked **judgment + budget**):

- *Judgment only* — prompt changes: drop "missing coverage", add a restates-code finding, add a trim pass. Cheap, but nothing measured; drift back to long
  docs is invisible until an auditor happens to notice.
- *Mechanical only* — line caps, no judgment finding. Deterministic, but cannot tell a lean 400-line contract from a 400-line restatement.
- **Judgment + budget** — the auditor and docs-sync judge sections by the rule; the checker measures each doc against a cap. The cap catches bloat cheaply
  and deterministically, the judgment catches restatement under the cap.

Budget measure (user first picked A, then **per-kind cap + exemption** after calibration):

- *A. Doc lines / lines of its declared `sources`* — calibrated on both repos, it misfires: the ratio follows how broad the declared sources are, not how
  bloated the doc is. backlog-manager `invariants.md` (5,445 lines) is 1.9% of its whole-tree sources and `board.md` (895) 1.6% — not flagged — while
  audit-manager `ci.md` (96 lines) is 38.9% and `improve-json.md` (a contract, 220) 12.4% — flagged.
- *B. One repo-wide doc/code ratio* — cannot point at a doc, so the finding has no line to cite.
- **C'. A line cap per doc kind, with a written exemption in the plan** — picked. Flags audit-manager `board.md` (424 prose lines) and backlog-manager
  `invariants` (5,444), `board` (894), `jira` (855), `api` (772), `skills` (498), `README` (575), `overview` (277) and `development.md` (205); passes
  every audit-manager workflow, contract and overview doc and the other backlog-manager workflow docs. backlog-manager's `overview` (277 of 150) and
  `development.md` (205 of 200) are flagged on purpose: the caps stay, and the trim run judges both (an overview past 150 lines is touring the code).
  *My call, review 1-1.*

## Design

### 1. Budget — `skills/docs-sync/tools/provenance.mjs`

- **Caps by kind** over **prose lines**: the physical lines before the line that opens the closing stamp block (`<!-- docs-sync:`), blank lines, tables
  and code fences included. Example: `docs/subsystems/board.md` opens its stamp on line 425, so it has 424 prose lines. A doc stamped in the legacy
  leading-frontmatter shape counts every line after the frontmatter's closing fence; an unstamped doc counts all its lines. The calibration numbers
  above are this count. Caps:
  `overview` 150, `workflow` 200, `subsystem` 300, `readme` 300. `index` (CLAUDE.md / AGENTS.md) and a kindless doc have no cap. The caps are exported
  constants, one table.
- **Exemption** — a `docs:` item in `docs/.docs-sync.yml` may carry `budget: <n>` (positive integer, replaces the kind cap for that doc) together with
  `budget-reason: <text>`. One without the other is a plan parse error, as an out-of-scope item without `reason` is today. `budget:` on an `out-of-scope`
  item is a parse error. An exemption on an `index` or kindless doc sets a cap where there was none (it is an explicit cap, not only a raise).
- **Which kind:** the plan entry's `kind` sets the cap (the plan is the layout authority); a stamp that disagrees is already a `kind-disagree` violation
  (`provenance.mjs:450`). Under `as-is`, the plan's kind if it has one, else the stamp's.
- **Missing doc:** a planned doc not on disk has no snapshot entry, so no `lines` and no budget finding; `planned-missing` is already filed.
- **Snapshot** — each planned doc's entry gains `lines` (prose lines) and, when a cap applies, `budget: { max, reason? }` (reason present only for an
  exemption) and `overBudget: true` when `lines > max`. `snapshot().plan.docs` items carry `budget`/`budgetReason` through.
- **CLI report** — over-budget docs are printed in their own section (`over-budget: <path> <lines>/<max> lines`), as a warning: they do not change the exit
  code. Budget is a judgment prompt, not a broken doc; the hard-failure set is unchanged.
- Only planned docs are measured. Without a plan there is no kind, so no budget. Under an `as-is` plan a doc with a kind is capped by it; a kindless one
  is not.
- `budget`/`budget-reason` are legal only on `docs:` items; `reason` stays out-of-scope-only. Plans are written by hand (bootstrap is an agent editing the
  file), so there is no serializer to round-trip. *Builder-check answers, my calls.*

### 2. Census and grade — `skills/audit/`

- **Keyed finding** — `census-findings.mjs` files one Minor per over-budget planned doc: key `docs-budget:<doc path>`, file the doc, line 1, claim
  `over its <kind> budget: <lines>/<max> prose lines`, evidence `docs-sync: over-budget; keep contracts, decisions and ops facts` (with the exemption's
  reason when one raised the cap). It is a separate key from the doc's `docs-sync:<path>` drift finding: a doc can be both stale and over budget.
- **Settle** — a `docs-budget:` finding settles as `docs-sync: within budget`, `docs-sync: doc missing` or `docs-sync: no longer planned`. Settle texts
  start with `docs-sync` so the board classifies them as Docs-sync with no client change (`client/src/lib/findings.ts:37`). `dimOfKey` already maps every
  non-tests key to docs.
- **Grade** — the docs dimension's Minor denominator changes from `loc.docs` to `loc.source`, like every other dimension, in both places that pick it:
  `grade.mjs:68` (`gradeRun`) and `state.mjs:23-31` (`denominator`, used by `regradeRun` for records never scored, imported ones included — they move
  to `loc.source` too, keeping the imported-record `loc.total` fallback). Today trimming docs shrinks the denominator, so each remaining Minor weighs more;
  with `loc.source` trimming never raises the penalty. Effect: the latest audit-manager census has `loc.source` 19,787 and `loc.docs` 2,426
  (`audits/2026-12-11-audit.json`), so docs Minors weigh about 8× less, and the docs score rises once at the switch; the trend shows that step. Stored
  scores of earlier runs are not regraded. `skills/audit/SKILL.md:734` states the denominator and changes with it.
  *User's pick, 2026-12-11.*
- **census.json** docs entries gain `lines`, and `budget`/`overBudget` when a cap applies; census.json is run state, not a persisted contract, so only
  SKILL.md §1's census table (and any exact-shape census test) changes. `run.json` is unchanged: a `docs-budget:` finding is an ordinary keyed finding.
- **Quick tier** reads over-budget docs too (with stale and dead-link docs), so the auditor judges what the budget flagged. The list is built in
  `skills/audit/scope.mjs:297-300` (the `unsynced` set for docs): an entry with `overBudget` joins it whatever the ledger holds. §3 carries the matching
  sampling sentence into the contract.

### 3. Docs dimension — `skills/audit/references/dimensions.md` §docs

- Role gains one sentence: docs exist only where they earn their place (the three-part rule above, stated in full in the template).
- **Remove** "Missing coverage for a major subsystem". **Add** two bullets:
  - *Restates code* — a section that holds no contract, decision or operational fact: module tours, file maps, call-flow narration, enumerations the code
    already lists. Minor; cite the section's first line; claim names what it restates.
  - *Undocumented contract* — a file or surface written by one component and read by another (or by another repo) with no doc and no schema comment at
    either end. This replaces the old coverage bullet with the one gap that matters. Important only when a reader would break the format; otherwise Minor.
- *Census fields you receive* (`dimensions.md:535` onward) names the new entry fields `lines`, `budget` and `overBudget`. *Sampling*, the docs-sync
  quick-tier sentence (`dimensions.md:564-565`): read entries whose `sync.state` is not `current`, whose `syncDeadLinks` is non-empty, **or that are
  `overBudget`**.
- *Known findings*: a carried finding filed under the removed coverage bullet is dropped unless it meets the Undocumented-contract test, so `/improve
  docs` is never sent to write a doc for it.
- With a docs-sync plan the auditor never re-reports the budget itself (the census files it), as it already never re-reports sync state.

### 4. docs-sync skill — `skills/docs-sync/`

- **New `references/trim.md`** — the trim procedure, reached from SKILL.md when the checker reports over-budget docs, and from a restates-code finding:
  - Classify every section by the rule. Delete restated content. Keep rule-1/2/3 content verbatim where possible; tighten wording only, never drop a
    reason. **A trim edits only the doc** — never a source file. Writing header comments into sources would change other docs' sources (and possibly the
    trimmed doc's own), leaving them stale and re-filing drift next round. *My call, from the builder check.*
  - Never split, merge, move or rename docs (the existing *Do not restructure* guardrail stands; deleting sections inside a doc is the one exception, and
    only under this procedure).
  - **Attended:** show the cut list per doc, apply after the user's yes; if the doc still exceeds its cap with only earning content left, offer an
    exemption (a plan edit through bootstrap's path, with the user's reason).
  - **Unattended** — no person answers: `/improve` rounds, an autopilot run, any headless session. Apply the cut list without asking; never write an
    exemption (under autopilot, park the doc with the exemption it would need as the recommended answer). A doc that cannot get under budget without dropping earning content is trimmed as far as
    the rule allows and its finding is `skipped` with `needs an exemption: <why>`.
  - A trimmed doc is re-stamped only per the existing stamp rules (prose commit first, then stamp).
- **SKILL.md** — step 2 reads the over-budget section; a new step after step 4 runs the trim for over-budget docs; *Hard guardrails* gains "never delete
  a decision or invariant" and "an exemption is the user's, never written unattended". The maintenance-pass rule *never invent a claim* is unchanged.
- **`references/bootstrap.md`** — the `subsystem` row (`:19`, "one per stable seam — what it owns, its mechanism, interfaces, invariants") becomes "only
  for a seam with a contract, decision or invariant to record — what it owns, its contracts, decisions, invariants"; the other kind rows (`:18`, `:20-21`)
  are unchanged. Coverage questions (`:126`) ask which seams have contracts or decisions with no home, not which seams have no doc.
- **`references/authoring.md`** — `:44-45` ("Describe the seams: what owns what, what flows where, what breaks if you get it wrong") becomes "Describe what
  the code cannot say: the contracts at the seams, the decisions and why, what breaks if you get it wrong"; the shape table's `subsystem` row (`:66`)
  replaces `## Mechanism` · `## Interfaces` with `## Contracts` · `## Decisions`, keeping the opening and `## Invariants`; the `overview` row's
  `## Architecture` (`:65`) stays, limited to the top-level seams in a few lines. Authoring states the caps and the three-part rule.

### 5. /improve docs specialist — `skills/improve/references/specialists.md` §docs

- The fix step handles `docs-budget:<path>` findings and restates-code findings with `references/trim.md`, unattended rules. Budget finding: `addressed` when
  the doc is under its cap; `skipped`, note `needs an exemption: <what earning content keeps it over>`, otherwise. Restates-code finding: `addressed`
  when the cited section is deleted or cut to only its earning sentences; `disputed` (the round contract's "not a defect", `skills/improve-round/SKILL.md:150`),
  note `earns its place: <contract|decision|ops fact>` citing the section's line, when the fixer finds it is not a restatement. A disputed finding
  stays open, as every disputed finding does, until a later audit drops it or a person rules. Restates-code findings are ordinary
  auditor findings with no key: like every judgment finding they settle by the next audit's known-findings re-check (the cited line no longer holds the
  claim → dropped); that holds for the `addressed` case. *My call.*
- Ordering: the maintenance pass (sync) runs first, then trims, then the stamp step as today — a doc whose sources the round changed stays unstamped.

### 6. Docs that describe this

`docs/subsystems/audit-skill.md` (docs dimension, census keyed findings, grade), `docs/subsystems/improve-skill.md` (docs specialist) and
`docs/subsystems/run-json.md:159` (the `key` row names only `docs-sync:`; add `docs-budget:`) — updated in the same branch through `/docs-sync`.
`skills/audit/SKILL.md` is out of docs-sync scope and is edited by hand: `:304` (census-findings output), `:512` and `:689` (the key prefixes, listed as
exactly two today) and `:734` (the denominator).

## Tests

- `provenance.test.mjs`: prose-line count excludes the stamp; caps per kind; `index`/kindless uncapped; exemption raises the cap and carries its reason;
  `budget` without `budget-reason` (and vice versa) and `budget` on out-of-scope are parse errors; over-budget printed, exit code unchanged.
- `census-findings.test.mjs`: one `docs-budget:` Minor per over-budget doc, none at exactly the cap; coexists with a `docs-sync:` drift finding on the same
  doc; settle texts for within-budget, missing and unplanned.
- `grade.test.mjs`: docs Minors divided by `loc.source`; a run with no `loc.source` gets the severity-only note.
- `state.test.mjs`: `regradeRun` grades docs over `loc.source`; an imported record with no `loc.source` falls back to `loc.total`.
- `scope.test.mjs`: the docs quick-tier list includes an over-budget `current` doc with an unchanged ledger entry, and excludes a within-budget one.

## Decided by the user

- **Grade denominator: `loc.source`** (2026-12-11), over keeping `loc.docs` — trimming never lowers the score; the one-time jump is accepted.

## Left to the builder

Exact flag/field spelling beyond what is fixed here, how the CLI section is laid out, the census fixture shape, wording of the dimension bullets within the
rule above, and where in SKILL.md the trim step's text sits.
