# Steps 4 and 5 — merge, verify, rank, grade

Reached from SKILL.md step 4 when every auditor's reply is checkpointed; not after a usage-limit stop, which ends the run before step 4.
Steps 0–3, and the rules for `$STATE` and `$TOKEN`, are in SKILL.md.

## 4. Merge, verify, rank

### Parse each finding line

Auditors reply in one format, or with the single line `No findings.`:

    <severity> | <dimension> | <file>:<line> | <claim> | <evidence>

**Split on the first four separators only; the fifth field is the entire remainder, unsplit.** Claim
and evidence are prose and may legitimately contain a pipe — a naive split-on-every-pipe turns
one finding into six fields and corrupts it. A `|` is a separator only when it is (a) not written `\|` and (b) not inside a matched pair of backticks
(a code span on that line). So: severity = before the 1st separator; dimension = between 1st and 2nd; `file:line` = between 2nd and 3rd; claim = between
3rd and 4th; evidence = everything after the 4th separator, verbatim. Then turn every `\|` in the claim and the evidence back into `|`, and trim each field.
The contract (`references/dimensions.md`) asks auditors to write a claim's pipe as `\|`; rule (b) recovers one quoted in code without the escape, but a bare
pipe outside backticks in the claim still mis-splits.

A line with fewer than four separators, a third field with no `:`, or a severity outside
`Critical` / `Important` / `Minor` / `still-open` is malformed: reproduce it verbatim under
*Refuted*, marked `unparsed`. Never guess its fields, never drop it silently.

### Dedupe

Two findings citing the same file with lines within ±3 are one finding: keep the higher
severity and the more concrete evidence, and record both dimensions (`db+bugs`). A `still-open`
line dedupes the same way and loses to a new `Critical`/`Important` about the same place.
Restore each surviving `still-open` to the severity it carried in the prior report (step 3b).

### Reconcile with the prior report

Skip this on a first audit. Otherwise every entry of `$STATE/priors-routed.json` (step 3b) lands in exactly one outcome, by its `route`:

- `carried-unchanged` → status `carried-unchanged`, the prior's own severity, file, line, claim, evidence and cited files. No auditor read it and no
  skeptic checks it; it is **graded** — its files are unchanged and covered, so the defect is still there.
- `carried-deferred` → status `carried-deferred`. Keep the prior's severity, file, line, claim, evidence and citations. Keep it open and **graded**.
  Set `verification` to `not re-checked — over this run's read budget`. Omit `reason`.
- `carried-not-run` → status `carried-not-run`, reason `dimension not run`. Not graded.
- `recheck` → the outcome of its re-check in *Verify* below: `still-open` (UPHELD) or `resolved` (REFUTED).
- `auditor` → the table below.
- `census` and `left-scope` → nothing: leave them out of `findings.json`. Step 4's merge command (below) writes their outcome.

An `auditor`-routed prior finding is sorted into exactly one of
these outcomes, taking the **first row that applies**, top to bottom. A prior finding **matches** a line from this run when that line names the same file
with a line number within ±3 of the prior one, or when the line's evidence ends with
`(was <file>:<line>)` and that names the prior finding. A **new** (Critical/Important/Minor) line within ±3 matches only when its claim
describes the same defect. Two different bugs in neighbouring lines are not one finding, and a positional match alone once
kept a fixed Loading-state bug "still open" through an unrelated logs bug three lines away (ixray, 2026-11-06). A `still-open` line
or a `(was …)` reference needs no claim check.

| Prior finding | Outcome |
|---|---|
| a `still-open` or new line from this run matches it | **still open** (re-checked), status `still-open`. Dedupe above already placed it: in the Still-open table, or merged into a new finding that beat it |
| its auditor (the shard it was routed to) returned 15 lines (the cap) | **carried**, status `carried-not-run`, reason `auditor at line cap` |
| otherwise | **resolved**, status `resolved`: its auditor was handed it, re-checked it and dropped it, which the template allows only when the claim no longer holds |

The cap case is not "resolved" because an auditor that ran out of lines may simply have dropped
the confirmation. A `carried-not-run` finding goes in the Still-open table and is **not graded**: nobody
looked at it this run. A finding that matched a prior keeps the prior's id (`priorId` in `findings.json`, below); one merged into a new finding
that beat it hands that new finding its `priorId`.

### Verify (skeptic pass)

Every **Critical** and **Important** finding, post-dedupe, gets one skeptic subagent.
Dispatch them **all in one parallel batch** — in waves of at most 20, per the cap in step 3;
this is the step that most often exceeds it — `Explore` again. Under `serial`, one at a time, in post-dedupe finding order; a usage limit stops
the pass per step 3's stop rule. Prompt:

> Re-read the code around `<file>:<line>` in `<repo>`. A prior auditor claims: "<claim>". Its
> stated evidence: "<evidence>". Your job is to **refute** this, not to confirm it — read the
> actual lines, and follow the callers when the claim depends on them. Default to REFUTED
> whenever you are uncertain: an unproven finding is worse than a missing one. Reply with
> exactly one line and nothing else — `UPHELD | <reason>` or `REFUTED | <reason>`. If the
> code you read contains a secret value (key, password, token), your reason names its
> identifier and writes the value as `<REDACTED>` — never the value itself.

Append step 3's code index line to this prompt too when `<repo>/.codegraph/` exists — "follow
the callers" is the query it answers in one call.

**Re-checks ride the same pass.** Every `recheck`-routed prior finding (step 3b), whatever its severity — Minor included, since the alternative is
carrying it unseen — gets one skeptic with the same prompt, using the prior's `<file>:<line>`, claim and evidence. When a cited file no longer exists,
add one sentence and the diff that removed it (`git -C <repo> log --diff-filter=D -1 -p -- <path>`, or "deleted, not in git history" when that is
empty): "`<path>` has since been deleted; here is the change that removed it." Batch them with the new findings' skeptics, in the same waves of at
most 20 (under `serial`, after them, in `priors-routed.json` order).

As skeptics return, re-checks included, save every verdict you have with one command, for a whole wave or the one agent of `serial`:

    node "$CLAUDE_SKILL_DIR/collect.mjs" --state "$STATE" --repo <manifest repo> --trace "$TRACE" skeptic <agentId>=<file>:<line> <agentId>=<prior id> …

The target is the finding's own `<file>:<line>`, or for a re-check the prior's id in `priors-routed.json`; quote it when the path holds a character the shell
reads. The command takes the verdict from the skeptic's transcript, so never re-type one. It writes the verdict line (*Checkpoint each verdict*, below), saves
the skeptic's evidence, adds its id to `$STATE/agents.json` and beats the trace. A second run changes nothing. Its line per agent says:

- `saved`, or `kept` when the target has a verdict line already: done.
- `bad reply`: the reply does not hold exactly one verdict. No line was written; the rule for a broken reply contract is below.
- `wrong key`: the target is neither a `<file>:<line>` nor a routed prior's id, or the agent is an auditor. Nothing was written: correct it and run it again.
- `no transcript` or `no reply`: nothing was written. When the Agent result holds the verdict, append its line by hand, add the id under `skeptics` in
  `agents.json`, and save the evidence:
  `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role skeptic --attempt 1 --repo <manifest repo> --accepted`.
  Never for a usage limit.
- `failed`: stderr names the cause. Fix it and run the command again.

What a verdict does:

- **UPHELD** → keeps its severity; the reason becomes its *verification note*.
- **REFUTED** → moves to the *Refuted* appendix with the refutation text, and is
  **excluded from the grade**.
- **Minor** findings get no skeptic and are labeled `unverified` in the report.
- **Census-derived findings you filed yourself** — step 2's no-test-infrastructure line, or any
  finding whose evidence is a census field, not a claim about code — get no skeptic and are
  labeled `census-verified`. A fact the script measured is not an LLM claim to refute, and a
  skeptic sent to `package.json:1` would default to REFUTED and hand a zero-test repo an A.
- **still-open** findings get no skeptic either — the auditor's re-check of the cited
  `file:line` *is* their verification. They are listed **only** under *Still open from last
  audit*, never repeated in Critical/Important, but they do count toward the grade.

**Checkpoint each verdict.** `collect.mjs skeptic` appends one line per skeptic to
`$STATE/findings-verified.md`:

    <file>:<line> | UPHELD|REFUTED | <reason>

and for a re-check, tagged with the prior's id so a resume does not repeat it:

    recheck | <prior id> | UPHELD|REFUTED | <reason>

A re-check's verdict maps as `reconcile.mjs`'s `recheckStatus` does: `UPHELD` → `still-open` at the prior's severity, the reason its verification
note; `REFUTED` → `resolved`. Any other verdict is a skeptic that broke its reply contract: re-dispatch it once, and never guess its status.

Findings that get no skeptic — Minor, `census-verified`, `still-open`, `carried-unchanged`, `carried-deferred`, `carried-not-run` — get no line; there is
nothing to re-run for them. A skeptic that failed on a usage limit gets no line either (step 3's stop rule). On a resume, any finding already
listed here keeps its recorded verdict and is not re-dispatched.

### Rank

Critical, then Important, then Minor. Within a severity, order by dimension in this
fixed order: `architecture`, `fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`.

### Write `findings.json`

Step 4 ends by writing `$STATE/findings.json`: a JSON array, in rank order, of **every** finding this run settled — new ones (verified, census-verified
or Minor), refuted ones, and every prior finding from `priors-routed.json` in its outcome. Each object:

| Field | Value |
|---|---|
| `dimensions` | array of dimension names; two after a cross-dimension dedupe (`["db","bugs"]`) |
| `severity` | `Critical` \| `Important` \| `Minor` — a prior's restored severity |
| `file`, `line` | from the `file:line` field; `line` a number |
| `claim`, `evidence` | the line's fields, verbatim |
| `fix` | the auditor's suggested fix, when its reply gave one; else omit |
| `failureScenario` | the concrete inputs or state that go wrong, one or two sentences (`""` for a Minor or a carried prior) |
| `verification` | the skeptic's reason (UPHELD or REFUTED), `census-verified`, `unverified` (Minor), `re-checked by its auditor` (an auditor-matched `still-open`), or `not re-checked — over this run's read budget` (carried-deferred) or `not re-checked` (other carries) |
| `cited` | `[{"path": …}]`: `file`, then every other `path:line` the evidence names, de-duplicated; a prior's own `cited` paths for a carried or re-checked prior |
| `status` | `new`, `refuted`, `still-open`, `carried-unchanged`, `carried-deferred`, `carried-not-run` or `resolved` |
| `reason` | `carried-not-run` only: `dimension not run` or `auditor at line cap` |
| `priorId` | the prior finding's `id` whenever this finding is, or absorbed, a prior one; else omit |
| `key` | script-filed findings only (`docs-sync:<doc path>`, `docs-budget:<doc path>`, `tests-sync:<path>`, `deps:<package>`, `deps-behind`) — never set it by hand |

Every id in `priors-routed.json` must appear as a `priorId` exactly once — after the merge below, not before it: step 6's `runjson.mjs` refuses to
write a run that drops one or repeats one. When dedupe
folds two prior findings into one, that finding takes the first one's id in `priors-routed.json` order, and the other is written as its own
`still-open` entry with its prior fields and `priorId`.

### Merge the census-script findings

Then, on **every** run — a first audit, a run without `docs`, `tests` or `dependencies` and a repo without a docs-sync or tests-sync plan included — before
step 5:

    node "$CLAUDE_SKILL_DIR/census-findings.mjs" merge --state "$STATE" --prior <the same prior you passed reconcile.mjs>

with no `--prior` on a first audit. The command owns every finding that has a `key` and every prior routed `census` or `left-scope`: it drops any of
them you wrote, adds the filed entries (`census-verified`, status `new`, or `still-open` with the prior's `priorId` when a prior has the same key) and
each such prior's outcome at its rank, and rewrites `findings.json` only when that changes it — with nothing of its own to add, it leaves the file
untouched. So never write, dedupe or re-word a keyed finding or a `census` / `left-scope` prior yourself. A keyed prior comes back
`carried-not-run` when `docs` did not run; `carried-unchanged` with `not re-checked — docs-sync unavailable` when the census could not re-check it (the
plan is unusable, or the docs section failed); `resolved` when its doc is verified current, missing, left out of the audit by its path
(`docs-sync: path left out of the audit`, for a doc in `unrecordable`), or no longer planned, or with
`docs-sync plan removed` once the plan file is gone. A `docs-budget:` prior settles the same way, except `resolved` with `docs-sync: within budget` when its
doc is back under its cap (`docs-sync: doc missing` and `docs-sync: no longer planned` as above). A `left-scope` prior comes back `resolved` with `left docs
scope (docs-sync plan)`.
A `tests-sync:` prior settles the same way against `tests` and its coverage: `carried-not-run` (`not re-checked`, reason `dimension not run`) when
`tests` did not run; `carried-unchanged` with `not re-checked — tests-sync unavailable` when the tests section failed or the plan or coverage file is
unusable; `resolved` with `tests-sync: duplicate of <id>` when an earlier prior took its key; `still-open` when this run files the same key again;
otherwise `resolved` with `tests-sync: verified covered` (its file is `covered` now), `tests-sync: no longer in scope` (its file is not in
`tests.coverage` at all), or `tests-sync plan removed` once the plan file is gone.
A `deps:` or `deps-behind` prior settles against `dependencies.json`: `carried-not-run` when `dependencies` did not run, a check that could not run included;
`carried-unchanged` with `not re-checked — deps unavailable` when the dimension ran but that file holds no result; `resolved` with `deps: duplicate of <id>`
when an earlier prior took its key; `still-open` when this run files the same key again; otherwise `resolved` with `deps: no longer vulnerable or deprecated`,
or with `deps: no direct dependency behind` for `deps-behind`.

## 5. Grade

Run, after `findings.json` is written:

    node "$CLAUDE_SKILL_DIR/grade.mjs" --state "$STATE"

It writes `$STATE/grades.json` — per dimension `{score, grade, note?}`, plus `overall`, `overallScore` and `heldBy` — from `findings.json`, the
census `loc` denominators and the dimensions in `scope.json`. Never grade by hand — `grade.mjs` writes `grades.json`; this section says what it
computes, so you can explain a score.

Counted, per dimension, are `new` (including `census-verified`), `still-open` at its restored severity, `carried-unchanged` and `carried-deferred`.
The grade describes the repo. Exclude `refuted` and `carried-not-run`. A finding with two
dimensions counts in each.

**Dimension score**, 0–100, higher is healthier:

    penalty = 10·Critical + 3·Important + Minors per 10 KLOC
    score   = round(100 / (1 + penalty / 10))     computed as 1000 / (10 + penalty), half rounds up (62.5 → 63)

"Minors per 10 KLOC" is `Minor × 10000 / loc`, over the census `loc.source`, for every dimension — not the dimension's scope size: security's scope
can be a handful of files. With no denominator (0, or a census that could not produce it) the Minor term is 0 and the report-card Note says
`severity only: no denominator`. A dimension that ran and found nothing scores 100. A dimension nobody audited gets **`—`** and is excluded from the
overall.

**Letter**

| A | B | C | D | E | F |
|---|---|---|---|---|---|
| 90–100 | 75–89 | 60–74 | 45–59 | 30–44 | 0–29 |

Anchors, `loc` 100,000 and Minors 0 unless stated:

| Open in the dimension | penalty | score | letter |
|---|---|---|---|
| nothing | 0 | 100 | A |
| 10 Minors | 1 | 91 | A |
| 12 Minors | 1.2 | 89 | B |
| 1 Important | 3 | 77 | B |
| 2 Important | 6 | 63 | C |
| 3 Important | 9 | 53 | D |
| 1 Critical | 10 | 50 | D |
| 4 Important | 12 | 45 | D |
| 1 Critical + 1 Important | 13 | 43 | E |
| 5 Important | 15 | 40 | E |
| 2 Critical | 20 | 33 | E |
| 3 Critical | 30 | 25 | F |
| 10 Critical | 100 | 9 | F |
| 89 Minors, `loc` 80,000 | 11.125 | 47 | D |
| 2 Critical, `loc` 80,000 | 20 | 33 | E |
| 5 Minors, no `loc` | 0 | 100 | A, note `severity only: no denominator` |

**Overall**

    overall = min( round(mean of the scores of the dimensions that ran), lowest of those scores + 15 )

One dimension ran: its own score. Nothing ran: no score, no letter. The cap decided the result only when lowest + 15 is strictly
below the rounded mean; then `heldBy` names the lowest dimension (on a tie, the first in dimension order) and the report says so.

| Dimension scores | mean | cap | overall |
|---|---|---|---|
| 100, 100, 100, 100, 100, 100, 100, 50 | 94 | 65 | 65 C, held by the 50 |
| 49, 91, 52, 52, 52, 79, 37, 99 | 64 | 52 | 52 D, held by the 37 |
| 77, 63 | 70 | 78 | 70 C, not capped |
| 100, 70 | 85 | 85 | 85 B, not capped (equal is not capped) |
| 40 (single dimension) | 40 | — | 40 E |

*Example:* security 1 Critical + 1 Minor on 100,000 LOC = penalty 10.1 → 50, D; tests 2 Important = 63, C; the other four 100; `db` skipped (`—`).
The mean is 86 and the cap is 65, so the overall is **65 C, held by security**; the rendered report card says so.

That overall describes this run's dimensions only; the repo's overall is the `state` block in run.json, which `runjson.mjs` builds from this run and the
earlier ones, and the report prints it as `## State after this run`.
