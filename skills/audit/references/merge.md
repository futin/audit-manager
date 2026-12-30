# Steps 4 and 5 — merge, verify, rank, grade

Reached from SKILL.md step 4 when every auditor's reply is checkpointed; not after a usage-limit stop, which ends the run before step 4.
Steps 0–3, and the rules for `$STATE` and `$TOKEN`, are in SKILL.md.

## 4. Merge, verify, rank

`settle.mjs` parses the auditors' lines, dedupes them, matches them to the prior findings and writes `findings.json`. Never write a script for any of that, and
never edit `findings.json` by hand. Yours are four things: say whether two findings are the same defect, dispatch the skeptics, checkpoint their verdicts, and
write the failure scenarios. `<prior>` below is the same prior you passed `reconcile.mjs`; leave `--prior` out on a first audit.

### Plan

    node "$CLAUDE_SKILL_DIR/settle.mjs" plan --state "$STATE" --prior <prior>

It reads the lines auditors reply with, or the single line `No findings.`:

    <severity> | <dimension> | <file>:<line> | <claim> | <evidence>

and prints the counts, then:

- `<target> <prompt path>`: a skeptic to send (*Verify*, below).
- `question <id>`, with the prior's claim and the line in question under it: yours to answer (*Same defect?*, below).
- `unparsed <line>`: a line whose fields it could not tell apart, or a `still-open` line that matches no prior. Never guess its fields, never drop it silently:
  `$STATE/settle.json` keeps these under `unparsed`, and step 6 copies them into `report-extras.json`. `write` prints them again.
- `no answer <block>`: that auditor's reply holds neither a finding line that can be read nor `No findings.`, so it is not a clean result. This comes first,
  before any answer or skeptic: both are kept by `<file>:<line>`, where the new reply can put another finding. `plan` names no skeptic until then.
  Re-dispatch it once from its saved dispatch file, save the reply with step 3c's single-agent `checkpoint.mjs` form (`collect.mjs` keeps the block
  that stands and would not add it), add the agent's id under `auditors` in `agents.json`, and run `plan` again. When the second reply is no better, end the
  run as step 3's stop rule does, keeping `$STATE`, and name the block to the user. Never write `No findings.` for an auditor.

Exit 1 names what is wrong: a planned shard with no block in `findings-raw.md` still needs its auditor (step 3), and a file it cannot read is named. Run it
again after fixing that. It is safe to run at any time: a target with a verdict and an answered question are not listed again.

### Same defect?

A question is a new line within 3 lines of a prior finding that no auditor confirmed, or a new Critical or Important one beside a prior that was confirmed. An
id with `@unparsed-` is a line that says a known finding still holds but fits no prior: is it this one, in a file it names?
It is the same defect only when both claims describe the same thing going wrong. Two different bugs in neighbouring lines are not one finding: a positional
match alone once kept a fixed Loading-state bug "still open" through an unrelated logs bug three lines away (ixray, 2026-11-06). Read the code when the two
claims do not settle it. Answer all of them in one command, each id quoted:

    node "$CLAUDE_SKILL_DIR/settle.mjs" answer --state "$STATE" '<question id>=same' '<question id>=different' …

`same` keeps the prior open under its id; `different` leaves two findings, and a prior no other line stands for is `resolved`; a line folded into a finding
you answered `different` still confirms its prior. The answers are saved, so a resume does not ask again.

### Verify (skeptic pass)

Every `<target> <prompt path>` line is one skeptic: each **Critical** and **Important** finding, and each re-check of a prior that step 3b routed `recheck`,
whatever its severity. Dispatch them **all in one parallel batch** — in waves of at most 20, per the cap in step 3; this is the step that most often exceeds
it — `Explore` again. Under `serial`, one at a time, in the printed order; a usage limit stops the pass per step 3's stop rule. Give each the prompt path and
one instruction only: read that file in full, follow it exactly, write nothing. The questions need not be answered first.

A Minor gets no skeptic, nor does a finding an auditor re-checked, a carried one, or step 2's no-test-infrastructure line: a number the census measured is not a
claim to refute, and a skeptic sent to `package.json:1` would hand a zero-test repo an A.

As skeptics return, re-checks included, save every verdict you have with one command, for a whole wave or the one agent of `serial`:

    node "$CLAUDE_SKILL_DIR/collect.mjs" --state "$STATE" --repo <manifest repo> --trace "$TRACE" skeptic <agentId>=<file>:<line> <agentId>=<prior id> …

The target is the one `plan` printed: a finding's `<file>:<line>` (with `#2` for a second finding on the same line), or for a re-check the prior's id. Quote
it when it holds a character the shell reads. The command takes the verdict from the skeptic's transcript, so never re-type one. It writes the verdict line
(*Checkpoint each verdict*, below), saves the skeptic's evidence, adds its id to `$STATE/agents.json` and beats the trace. A second run changes nothing. Its
line per agent says:

- `saved`, or `kept` when the target has a verdict line already: done.
- `bad reply`: the reply does not hold exactly one verdict. No line was written; the rule for a broken reply contract is below.
- `wrong key`: the target is neither a `<file>:<line>` nor a routed prior's id, or the agent is an auditor. Nothing was written: correct it and run it again.
- `no transcript` or `no reply`: nothing was written. When the Agent result holds the verdict, append its line by hand, add the id under `skeptics` in
  `agents.json`, and save the evidence:
  `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role skeptic --attempt 1 --repo <manifest repo> --accepted`.
  Never for a usage limit.
- `failed`: stderr names the cause. Fix it and run the command again.

**Checkpoint each verdict.** `collect.mjs skeptic` appends one line per skeptic to
`$STATE/findings-verified.md`:

    <file>:<line> | UPHELD|REFUTED | <reason>

and for a re-check, tagged with the prior's id so a resume does not repeat it:

    recheck | <prior id> | UPHELD|REFUTED | <reason>

**UPHELD** keeps the finding at its severity, with the reason as its *verification note*. **REFUTED** moves it to the *Refuted* appendix, **excluded from the
grade**. A re-check stays open or is resolved. Any other verdict is a skeptic that broke its reply contract: re-dispatch it once, and never guess its status. A
skeptic that failed on a usage limit gets no line (step 3's stop rule). On a resume, any target already listed here keeps its recorded verdict and is not
re-dispatched.

### Rank

Critical, then Important, then Minor. Within a severity, order by dimension in this
fixed order: `architecture`, `fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`. `write` does it; the report keeps it.

### Write `findings.json`

First write `$STATE/scenarios.json`: for each upheld Critical and Important finding, under its target, the concrete inputs or state that go wrong, in one or two
sentences, and the auditor's suggested fix when its reply gave one:

    {"<file>:<line>": {"failureScenario": "…", "fix": "…"}, …}

Then:

    node "$CLAUDE_SKILL_DIR/settle.mjs" write --state "$STATE" --prior <prior> --scenarios "$STATE/scenarios.json"

It writes `$STATE/findings.json`: in rank order, **every** finding this run settled — new, refuted, and every prior finding from `priors-routed.json` in its
outcome, except those routed `census` or `left-scope`. It writes nothing and exits 1 while something is missing, and names each: `no answer`,
`unanswered question`, `no verdict`, `no failure scenario`. Supply that and run it again.

A prior its auditor did not confirm is `resolved`: the auditor was handed it and dropped it, which its template allows only when the claim no longer holds. When
that auditor returned 15 lines (the cap) it may simply have run out, so the prior is `carried-not-run`, reason `auditor at line cap`, and is **not graded**.

### Merge the census-script findings

Then, on **every** run — a first audit, a run without `docs`, `tests` or `dependencies` and a repo without a docs-sync or tests-sync plan included — before
step 5:

    node "$CLAUDE_SKILL_DIR/census-findings.mjs" merge --state "$STATE" --prior <prior>

The command owns every finding that has a `key` and every prior routed `census` or `left-scope`: it drops any of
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
`tests-stamp` is the one finding for every file whose coverage is not current (`stale`, `unmeasured`, or a state the script does not know): filed on the tests
plan, with those files in `cited` and their number in `standsFor`, which is what it weighs in the score. It settles the same way, except that once it is not
filed it is `resolved` with `tests-sync: every source file measured`, or `tests-sync: remaining files have their own findings` when each file still not current
has its gap carried. That carried gap: an open `tests-sync:` prior whose evidence says uncovered or never loaded, on a file that is no longer current, stays
`carried-unchanged` with `not re-checked — coverage is not current`, and its file leaves `tests-stamp`'s `cited` and `standsFor`, so no file weighs twice. The
other open `tests-sync:` priors on files `tests-stamp` counts are `resolved` with `tests-sync: duplicate of <id>`: of the `tests-stamp` prior, or with none, of
the oldest of them, whose id and `firstSeen` `tests-stamp` takes over as `still-open`. A carried `tests-stamp` keeps its `standsFor` and `cited`.
A `deps:` or `deps-behind` prior settles against `dependencies.json`: `carried-not-run` when `dependencies` did not run, a check that could not run included;
`carried-unchanged` with `not re-checked — deps unavailable` when the dimension ran but that file holds no result; `resolved` with `deps: duplicate of <id>`
when an earlier prior took its key; `still-open` when this run files the same key again; otherwise `resolved` with `deps: no longer vulnerable or deprecated`,
or with `deps: no direct dependency behind` for `deps-behind`.

## 5. Grade

Run, after `findings.json` is written:

    node "$CLAUDE_SKILL_DIR/grade.mjs" --state "$STATE"

It writes `$STATE/grades.json` — per dimension `{score, grade, note?}`, plus `overall`, `overallScore` and `heldBy` — from `findings.json`, the
census `loc` denominators and the dimensions in `scope.json`. Never grade by hand — `grade.mjs` writes `grades.json`; this section says what it
computes, so you can explain a score. Without `findings.json` it exits 1 and writes nothing: step 4 did not finish, so finish it first.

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

`Minor` there is a weight, not always the count: each counted Minor adds its `standsFor` when it has one (`tests-stamp` stands for that many files), else 1.
The run record's `dimensions.<dim>` keeps `M` as the count, and holds that sum in `minorsWeighed` when the two differ.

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
