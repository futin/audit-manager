# Steps 6 and 7 — the report and the chat output

Reached from SKILL.md step 6 when `$STATE/grades.json` is written. Steps 0–3, and the rules for `$STATE` and `$TOKEN`, are in SKILL.md.

## 6. Write the report

**Claim the destination first**, before choosing or reusing any path — quick audits, interrupted runs and resumes included. `<package>` is the resolved package
directory the report goes into (`<repo>`, below); a root invocation that picked a package and a direct run in that package share one destination, and separate
worktrees do not:

    node "$CLAUDE_SKILL_DIR/state-owner.mjs" claim --state "$STATE" --token "$TOKEN" --destination <package>

On a non-zero exit another run publishes there (or the claim cannot be taken): **postpone publication** — keep `$STATE` and its checkpoints, pause with
`state-owner.mjs release --state "$STATE" --token "$TOKEN"`, tell the user the destination is busy and to re-run `/audit <same arguments>` when it is free, and write
nothing. Hold the destination through the ledger (step 5 below), then release it (end of this step). On a resume that already has `$STATE/report-path.txt`,
repeat the claim with `--slot "$(cat "$STATE/report-path.txt")"`: it refuses (non-zero) a slot another run took or a file this run never wrote — stop the same way,
never overwrite it.

Path `<repo>/audits/YYYY-MM-DD-audit.md`, where `<repo>` is the path you censused and the date is today's local one, with `-2`, `-3`, … before `.md`
when that number is taken. Never pick it by hand:
`P=$(node "$CLAUDE_SKILL_DIR/report-path.mjs" <repo>) && printf '%s\n' "$P" > "$STATE/report-path.txt"` — the script prints the absolute path of the
first number none of whose `.md`/`.json` files (either spelling, legacy `YYYY-MM-DD-N-audit.md` included) exists; a committed symlink, dangling or not,
counts as taken, so it is never chosen as a path to write through. It exits 1 when `<repo>/audits` is a symlink: write nothing, say so in the summary,
and end the run there, after `state-owner.mjs release --state "$STATE" --token "$TOKEN" --destination <package>` (the `&&` leaves no `report-path.txt` behind). The chosen path goes to `$STATE/report-path.txt` **before** anything else, so an
interruption does not shift the suffix on the retry (a retry reads that file, never re-runs the pick). Right after it, register the slot under the destination
claim: the claim command above again, with `--slot "$P"`; when it refuses, stop as above. Its `run.json` takes the same name with `.json`
for `.md` (`2026-11-30-audit-2.md` → `2026-11-30-audit-2.json`). The report, its `run.json` and `audits/coverage.json` are the only files you write in
the audited repo (step 7's freshness check can add git objects), plus the board's registry entry in `~/.audit-manager/` (and, on a deep run, its evidence
package and preview snapshot under `~/.audit-manager/coverage/`, written by the ledger command).

Then, in this order — each command run from any directory, `<repo>` the manifest's `repo`:

1. **Write `$STATE/report-extras.json`** — the parts of the report only you know:

       {"reportPath":"<the .md path>","priorReport":"<the prior .md path, or null on a first audit>",
        "notCovered":["<one Not covered bullet, markdown, no leading '- '>", …],
        "unparsed":["<each malformed auditor line, verbatim>", …],
        "skippedDims":{"<dim>":"<census reason>", …},
        "cardNotes":{"<dim>":"<one-line report-card note>", …}}

   `skippedDims` holds every dimension step 2 skipped (a dependency check that could not run as `not checked: <cause>`, `runtime` left to a deep run as
   step 2's `not checked: …` reason) or the user did not request (reason `not requested`); `cardNotes` is optional per dimension.
   `unparsed` is the `unparsed` list of `$STATE/settle.json`, copied.
   When `$STATE/census-findings.json` exists, copy its `notCovered` strings into `notCovered` verbatim.
2. **Coverage stats:** `node "$CLAUDE_SKILL_DIR/record.mjs" <repo> --state "$STATE" --dry-run` — reads `scope.json` and `spans/`, writes
   `$STATE/coverage-stats.json` (per dimension: files dispatched, `read`, `listed`, `changed, not read`, never covered, oldest coverage, read share)
   and nothing in the repo.
3. **run.json:** `node "$CLAUDE_SKILL_DIR/runjson.mjs" --state "$STATE" --out <the .json path>` — assembles the run from `$STATE` (contract:
   `docs/subsystems/run-json.md` in this plugin) and validates it. A non-zero exit writes nothing and names what is wrong — most often a prior finding missing
   from `findings.json`, or that file missing altogether: run step 4's `settle.mjs write` and then `census-findings.mjs merge` again
   (`references/merge.md`), and this command after them. Never edit `findings.json` by hand, never write the report around it.
   If `audits` or the `.json` in the checkout is a symlink it writes nothing and exits 1 with `runjson: not written: … is a symlink`: leave the link
   alone, say so in the summary, run step 8's release, and end the run there — unlike the ledger, there is no report to carry on without.
4. **The report:** `node "$CLAUDE_SKILL_DIR/render-report.mjs" <the .json path> --out <the .md path>` — never a `>` redirect, which opens the path
   through any symlink. A symlinked `audits` or `.md` is refused the same way (`render-report: not written: …`, exit 1, nothing written): say so and end
   the run there (after step 8's release). The renderer builds the markdown from run.json alone, by concatenation; never hand-edit its output and never assemble a report yourself.
   If you ever must splice finding text into a template,
   never as a replacement string: `String.prototype.replace(placeholder, text)` reads `` $` ``, `$'`, `$&` and `$1` inside `text` as patterns, and
   finding lines quote shell metacharacters all the time — on 2026-10-15 one ``($`, …)`` in a security finding pasted the whole report prefix into the
   Minor table, twice. Pass a function (`.replace(ph, () => text)`), or concatenate. Same for `sed` with untrusted text in the RHS.
5. **The ledger:** `node "$CLAUDE_SKILL_DIR/record.mjs" <repo> --state "$STATE"` — writes `<repo>/audits/coverage.json`: a `read` entry for each
   non-deferred file an auditor read at least half of, `listed` where applicable (see `docs/subsystems/coverage-json.md`), nothing for a file edited mid-run
   or a dimension without a ledger. Once per run, after the report — never per checkpoint.
   If `audits` or `audits/coverage.json` in the checkout is a symlink it writes nothing and exits 1 (the link could aim the write outside the repo):
   say so in the summary, leave the link alone, and carry on with step 6.
   On a deep run whose `$STATE/report-path.txt` names this report (its `.json` carries `$STATE/evidence-id.txt` as `evidenceId`) the same command
   also publishes the run's evidence for the board: it journals the frozen facts and both ledger texts in `$STATE/publication.json` before replacing
   the ledger, writes the next-plan preview snapshot, then stages one `run-<evidenceId>` package under `~/.audit-manager/coverage/pending/` (the board's
   ingester, the only database writer, applies it; it waits there while the board is stopped). Exit status and the `ledger:` line are as above.
   A stderr line starting `evidence:` is a warning, never a reason to stop: on a failed ledger write it ends with the command that finishes the write
   later, once the cause is fixed — `node "$CLAUDE_SKILL_DIR/evidence.mjs" recover-ledger <evidenceId> --repo <repo>` (it takes the destination claim
   itself, so run it after step 8); put that command in the summary. A failed or conflicting ledger keeps both ledger texts in a recovery journal
   under `~/.audit-manager/coverage/recovery/`; while that journal cannot be written the publication stays unsettled, and a re-run of this command
   retries it. On a deep run the command's stdout ends with one `verify:` line, either `verify: node <skill dir>/verify-preview.mjs . --evidence <uuid>`
   (the independent, no-agent check of the saved next-run preview, with this skill's absolute directory; a path with a space or another character a shell
   would read is printed in single quotes) or `verify: no preview to verify for evidence <uuid>:
   <reason>`. Copy that line **verbatim** into the final summary, whichever form it takes; never rebuild it by hand.
   `node "$CLAUDE_SKILL_DIR/evidence.mjs" status [<evidenceId>]` lists what is still
   pending, rejected or awaiting recovery. Quick runs, imported runs and `--dry-run` publish nothing.
6. **Register the repo with the board:** `node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>` — `<repo>` and `<scope>` are run.json's
   `repo` and `scope`. It writes `~/.audit-manager/registry.json` (or `$AM_HOME/registry.json`), outside the audited repo; it warns and exits 0 on any
   failure and never blocks the run.
7. **Close the trace** (unless `--no-trace`, or `TRACE` is empty, or `--trace <launchId>`, whose Measure session closes its own record):
   `node "$CLAUDE_SKILL_DIR/trace.mjs" end --launch "$TRACE" --outcome done --scored <the dimensions that were scored, comma-separated>`. Same
   rules: it warns and exits 0, and never blocks the run.
8. **Release the destination:** `node "$CLAUDE_SKILL_DIR/state-owner.mjs" release --state "$STATE" --token "$TOKEN" --destination <package>`. Its claim covers
   everything above, so no other publisher interleaves a ledger write.

The rendered report holds these sections in exactly this order, all nine `##` sections always present (plus `## State after this run` right after
`## Report card` when the record has a `state` block); an empty one says `None.` rather than disappearing:

    # Audit — <repo name> — YYYY-MM-DD
    header: tier (plus `serial` when this invocation used it, and `<n> paired auditors` when there were any) · mode —
    `delta — <D> files dispatched of <S> in scope; sample reached coverage dated <date>` (or `sample empty`),
    `full (requested)` or `full — <reason>` · dimensions run · dimensions skipped · census topline (files, LOC,
    top languages) · `dead-code tools: knip <status>, jscpd <status>` (`dead-code tools: n/a — no package.json` when
    `deadCode.applicable` is false; `dead-code tools: measurement failed — <errors.deadCode>` when the section errored; a tool whose status is
    `untrusted` reads `<tool> skipped: untrusted checkout`; append
    `install knip / jscpd for measured dead code` when either status is `not-installed`) · prior report link or "first audit" · the
    "census unavailable — figures approximated" stamp when step 1 fell back
    Append `; <n> deferred to a later run (read budget)` to any mode with a positive deferred total over file × dimension pairs.
    ## Report card
    | Dimension | Grade | C / I / M | Note |  one row per dimension, skipped ones
    included with grade `—` + census reason, the others as `letter score` (`B 77`); on a delta run a dimension that ran full says so and why in its
    Note; then the overall line `**Overall: C 70.**`, and when the cap decided it, the average and the dimension holding it.
    A `C / I / M` cell reads `0 / 1 / 73 (weighs 284)` when the Minors weigh more than their count (`minorsWeighed`).
    When any new finding has an `origin`, one line follows the overall line: `New: 28 — 1 introduced since the dimension's last audit, 26 in older code,
    1 filed by a script.` — the last part a script-filed finding (it has a `key`); a fourth, `<n> not dated`, counts the findings with neither. A part of
    zero is not named, except introduced.
    ## State after this run
    only when the record has a `state` block: the repo's overall line and one row per dimension the state holds (grade, score, date measured, tier),
    or one line when this run measured every applicable dimension.
    ## Coverage
    | Dimension | In scope | Changed | Dependents | Unread | Stale | Sample | Skipped | Deferred | Dispatched | Read | Listed | Changed, not read |
    Never covered | Oldest coverage | Read share | — one row per dimension that ran. `changed, not read` counts *changed* files an auditor was handed
    and did not read to threshold, excluding listed grep non-hits (`db` only).
    ## Critical findings
    each entry MUST begin with the auditors' own 5-field line —
    `<severity> | <dimension> | <file>:<line> | <claim> | <evidence>` — as its header line,
    then prose beneath: failure scenario (none on a script-filed finding) + verification note (the skeptic's UPHELD reason,
    or `census-verified`) + `**Origin:** introduced` or `older` when the finding has one. Step 3b re-reads that exact line, so never reflow or reword it.
    ## Important findings
    same shape, header line included.
    ## Minor findings
    table only — severity, dimension, `file:line`, claim — every row `Minor (unverified)`, except a keyed (census-script) finding, which reads
    `Minor (census-verified)`. When the `New:` line shows, a last column `Origin` reads `introduced`, `older` or `–`. With no `origin` on any new finding
    there is no line and no column.
    ## Still open from last audit
    table only — | Severity | Dimension | file:line | Claim | Status | — severity is the
    restored one, Status is `re-checked` (still-open), `not re-checked — file unchanged` (carried-unchanged),
    `not re-checked — over this run's read budget` (carried-deferred) or `not re-checked — <reason>`
    (carried-not-run); a keyed carried-unchanged row shows its verification instead (`not re-checked — docs-sync unavailable`).
    A re-checked row cites this run's `file:line` and claim, a carried row the prior report's.
    Rows in step 4's rank order: severity, then the fixed dimension order.
    Step 3b re-reads every row, so keep the columns. `None.` on a first audit.
    ## Resolved since last audit
    table only — | Severity | Dimension | file:line | Claim | — each prior finding step 4
    marked resolved, cited as the prior report cited it; a row resolved `left docs scope (docs-sync plan)`, `docs-sync plan removed` or
    `tests-sync plan removed` appends
    ` — <that text>` to its claim. `None.` on a first audit.
    ## Refuted
    appendix: the finding, then the skeptic's refutation. Malformed auditor lines go
    here too, verbatim, marked `unparsed`.
    ## Not covered
    the honesty section — what this run did not look at (`report-extras.json` `notCovered`):
      - each dimension skipped in step 2, with its census reason
      - quick tier: how many of `inventory.fileCount` files were in no sampling list
      - `runjson.mjs` appends deferred paths by dimension from `scope.json`. Do not duplicate them in `report-extras.json`.
      - `runjson.mjs` also appends what `freshness.mjs check` found: the commits the audited one lacks, or why that was not checked (HEAD moving
        after the check included). Do not repeat it there,
        unless step 1 printed `freshness: not saved`: then add the bullet that line gives (`freshness.md`, *Not saved*).
      - deep delta: each dimension's *skipped* count — covered at their current version, not re-read this run (the Coverage table has the numbers)
      - dimensions whose auditor hit its 15-line cap (there may be more there)
      - how many prior findings were carried `not re-checked`, and why
      - `inventory.skippedForSize` files excluded from content stats
      - "no churn data (not a git work tree)" when the census's `git` is false
      - any section that failed (`errors.<section>`), and each dimension that ran without a ledger because of it
      - docs-sync: the docs-scope line and the layout notes `census-findings.mjs file` wrote, or why the plan was unusable
      - tests-sync: the coverage bullet `census-findings.mjs file` wrote, or why the plan or coverage file was unusable
      - files left out by path (`unrecordable`): the bullet `census-findings.mjs file` wrote
      - folders left out by name (`skippedDirs`): the bullet `census-findings.mjs file` wrote
      - dependencies: the bullets `census-findings.mjs file` wrote, or `dependencies not checked: <cause>`
      - deep tier by directory: whatever the auditors' own Glob enumeration left out

## 7. Chat output

Four things, then stop:

1. **One verdict line** — dimensions run, the mode, counts per severity, overall score and letter, and on a re-run
   the reconcile counts. E.g. `7 dimensions · delta, 212 of 1,480 files · 1 Critical, 4 Important, 9 Minor · overall C 70 ·
   vs last: 3 still open, 6 carried unchanged, 5 resolved, 2 not re-checked`.
2. **The Critical findings inline**, one `file:line — claim` per line. Importants get a count
   only; they are in the report.
3. **The report path.**
4. **One offer, once:** "promote these to the backlog?" Its first option is **group and file
   all** — Importants stand alone, Minors grouped by the area of code or theme they share,
   every finding in exactly one item, findings an open item already covers added to it rather
   than duplicated. The other options: pick findings yourself, or file nothing. On a pick, first
   read `$CLAUDE_SKILL_DIR/references/freshness.md` and follow its *Before filing*: it leaves out
   what the default branch has fixed since. Then use the `backlog-capture` skill per item.
   Never file anything unasked. Grouped-file-all leads because all four 2026-10-24 deep runs ended with the user asking for exactly that.

No census dump, no methodology recap, no per-dimension prose — the report is the long form.

**Check the written report before dropping state:** exactly one `# Audit` heading, the nine `##`
sections once each — Report card, Coverage, Critical findings, Important findings, Minor findings, Still open from last audit, Resolved since last
audit, Refuted, Not covered — the Coverage table holding one row per dimension that ran, and the Minor-table, Still-open and Resolved row counts equal
to what step 4 produced. Every prior finding from step 3b appears exactly once: in Still open, in Resolved, or
merged into a new finding. The `.json` beside the report and `audits/coverage.json` both exist (no `coverage.json` only when every dimension ran
without a ledger, as `dependencies` alone does). The inputs to rebuild them live only in `$STATE`; delete them first and a corrupt report can only be
repaired by hand, as the 2026-10-15 backlog-manager run had to.

Then drop the run state with `node "$CLAUDE_SKILL_DIR/state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"`. It checks the token is still the current claim's,
then runs `rm -rf "$STATE"` only for a path strictly below `<AM_HOME or ~/.audit-manager>/audit-state/`, never that folder or its parent, which holds the board's
registry; it holds the claim through the deletion and then releases it. It refuses with `unpublished` while `$STATE/publication.json` is not `settled`:
re-run step 6's ledger command on the state (`references/resume.md`) and clean up after it settles; if that command refuses to resume, or keeps failing to stage with the
same error, `references/resume.md`'s `evidence.mjs abandon --state "$STATE" --token "$TOKEN"` settles it. Never delete such a state by hand.
A done cleanup also sweeps what earlier runs left under the audit-manager home (`sweep.mjs`: previews older than 30 days, staging directories older than an
hour, recovery journals older than 30 days that cannot be applied to their checkout as it stands, claim files whose run is gone, and the state of a dead run
whose checkout is gone, unless it holds a `publication.json` that is not `settled`); a failed sweep prints one line and changes nothing here.
The report, its run.json and the ledger are the durable artifacts; state left behind makes the next run look like a resume.
