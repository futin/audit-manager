## Verdict: REVISE

Reviewed: `docs/superpowers/specs/2026-11-30-board-phase1-design.md` at `f5fb94f` (branch `docs/board-phase1-spec`), after the fixes for review 1.
One Critical (the record filename pattern misses every same-day re-run `/audit` writes), 8 Important. All are fixable in the document; the design holds.

## What this proposes

A local, read-only web board (NestJS API, React/Vite client, Docker Compose, loopback ports 5179/4323) showing every folder `/audit` has run in.
`/audit` gets a sixth step-6 command that upserts the audited folder into `~/.audit-manager/registry.json` through a new zero-dependency
`skills/audit/register.mjs`, which never fails an audit and never rewrites a registry it cannot read. The server reads the registry and each folder's
run records live on every request, validates them with the skill's own `validateRun`, and serves four views: Overview (one line per registry entry),
Run (one record), Trends (grades and open findings across runs, longest-open list) and Settings (browser display, board settings file, registered
repos with Remove). A date picker with no audit knowledge serves Run (single day) and Trends (range). Triage, tickets, live sessions, a database and
`coverage.json` are out of scope.

## How the existing system works, per this document

Each `/audit` run writes a markdown report and a schema-1 `run.json` side by side in `<repo>/audits/`, where `<repo>` is the censused folder (the
package folder on a scoped run) and the filename carries the local date. `run.json` holds a `runId` whose leading timestamp is the run's start in UTC,
a `date` the code writes in UTC, per-dimension mode (`delta` or `full` with a reason; all `full` on the quick tier), grades, bucket counts and findings
with one of six statuses and a `firstSeen` date. Per-dimension `C/I/M` count a multi-dimension finding once per dimension and leave out
`carried-not-run`. `merge-ledger.mjs` moves a colliding report pair from another machine to a free number and leaves its `repo` path as written.
The skill is zero-dependency Node ESM tested with `node --test`; the sibling boards (guide-manager, backlog-manager) supply the stack, ports scheme,
mounts, theme set and plugin-sync pattern.

Every section of the document could be paraphrased.

## Critical

1. **Line 125 (also 9, 130, 133) — the filename pattern drops every same-day re-run that `/audit` writes.** The document recognises
   `YYYY-MM-DD(-N)?-audit.json` and `*-audit.md`. `/audit` puts the number **after** `audit`: `skills/audit/SKILL.md:675-678` says "insert `-2` before
   `.md`" and gives `2026-11-30-audit-2.md` → `2026-11-30-audit-2.json`; `SKILL.md:432` and `docs/DESIGN.md:50` agree. Reports on disk follow it:
   git history holds `audits/2026-10-30-audit-2.md` (claude-agents-dashboard) and `audits/2026-10-15-audit-2.md` (lookout, backlog-manager). Only
   `merge-ledger.mjs:15,65` writes the `<date>-N-audit` form the document assumes (`docs/run-json.md:3` and `README.md` repeat that form). Built as
   written, the second audit of a day matches neither glob: its record is not shown, not counted as unreadable, and its `.md` is left out of the
   markdown-only count; the row keeps showing the day's first run as "latest".
   Fix: match both forms, `YYYY-MM-DD(-N)?-audit(-N)?.json` (and the same for `.md`), take run day from the leading date, and add a server test with
   an `-audit-2.json` record. Line 9 and line 133's "before `-N`/`-audit`" need the same wording. Aligning the skill's two conventions is a separate
   change; say it is out of scope.

## Important

1. **Lines 138, 206–208, 260 — "Last 5 runs" and "Last 10 runs" cannot be sent as a `from`/`to` pair of run days.** A day can hold more than one
   run (the document says so on line 182; see the Critical above for real ones). A day range that reaches the fifth-newest run also takes every other
   run of that day, so "Last 5 runs" can show six and the subtitle's "X of Y run records shown" disagrees with the preset's name.
   Fix: let the trends route take a run count (or a from/to pair of `runId`s) for the two count presets, and keep run days for "Last 30 days" and a
   calendar range; or state that count presets round out to whole days.
2. **Line 308 vs 137–138 — a server test for aging "day counts" contradicts One clock.** §5 says the server never computes against its own clock
   and ages use the browser's date, so the server cannot return day counts. Fix: keep "aging order" in the server suite, move "day counts" to the
   client suite (with stale and "Last 30 days", which have no test at all in §10).
3. **Lines 97–101 — `--remove --repo <path>` cannot remove the entry of a deleted folder.** `--repo` is resolved with `fs.realpathSync`, which
   throws on a path that no longer exists, and line 98 makes that "a warning, not an entry". A `folder-not-found` entry is the one most likely to be
   removed by hand. Fix: say that `--remove` matches the realpath when it resolves and the literal absolute path otherwise; add the test case.
4. **Line 293 (and 60–62) — `marketplace.json` does not carry the sparse source in the pattern being adopted.** guide-manager's committed
   `.claude-plugin/marketplace.json:7` is still `"source": "./"`; the sparse checkout is set when the marketplace is added
   (`claude plugin marketplace add futin/guide-manager --sparse .claude-plugin skills bin assets`, guide-manager `README.md:89`), and
   `bin/plugin-sync.js` only reinstalls. This repo's `README.md` already installs from GitHub. Fix: replace the `marketplace.json` bullet with the
   README install line, and name the sparse paths (`.claude-plugin skills`; `docs` too if `SKILL.md:695`'s "`docs/run-json.md` in this plugin" must
   resolve in the installed copy).
5. **Lines 61–62, 98 — the new `bin/` CLIs are not held to the realpath rule, and the file to copy breaks it.** `CLAUDE.md:5` requires every CLI
   to resolve `process.argv[1]` through `fs.realpathSync`. Line 98 says so for `register.mjs` only; guide-manager's `bin/plugin-sync.js:253` guards
   with `resolve(process.argv[1])`, so a straight copy lands a CLI that breaks the rule. Fix: one sentence in §3 that `bin/plugin-sync.js` and the
   tailnet script follow `CLAUDE.md:5`, not guide-manager's guard.
6. **Lines 243–245 vs 218 and 310 — the "can this day be picked" predicate is undefined in range mode.** Single mode disables non-pickable days
   (line 182). In range mode "Apply is disabled when the range holds no pickable day" implies an endpoint may be a non-pickable day, while the test
   on line 310 says disabled days cannot be picked by click or keyboard, and `Pickers.dc.html` dims no day in the range calendar. An implementer must
   guess whether Trends passes a predicate at all and whether a range can start on a day without a run. Fix: state that in range mode every day
   within min/max can be an endpoint and the predicate only feeds the Apply rule (or the opposite), and which predicate Trends passes.
7. **Lines 251–264 — §7 lacks fields and outcomes that §5, §6 and §8 require, and §11 (line 321) limits shapes to §7's fields.** No route returns
   the unreadable records' causes (lines 126–127, 273) or the registry-unreadable state and its cause for the banner (line 271). `DELETE
   /registry/:id` has no stated answer when the registry is unreadable (line 88 says the server does not write) or when the write fails, and neither
   it nor `PUT /settings` has a stated message for a failed write to `~/.audit-manager`. Fix: add the two fields, the status code and the message
   for each case.
8. **Lines 83–84 — "Records always live in `<path>/audits/`" does not hold for a repo already on the mock.** backlog-manager's git history shows
   its reports moved to `docs/audits/` (`docs/audits/2026-11-23-audit.md`, `docs/audits/2026-11-29-audit.md`; nothing newer than 31 Oct under
   `audits/`). The skill itself only knows `audits/` (`census.mjs:218`). As specified that repo reads as `no-run-record` however often it is
   audited, while `Main.dc.html` draws it with a 28 Nov run. Fix: state what such a repo shows and why (or where its records must live); no new
   scope is needed, only the sentence. Checked from git history only, not the working tree.

## Minor

- Line 67: guide-manager does not show "folder not found"; it drops an unseen guide silently (guide-manager `docker-compose.yml:105-107`,
  `.env.example:26-27`). backlog-manager is the board that reports it (`docker-compose.yml:134-136`). Raised in review 1, still there.
- Line 82 vs 97: `path` is "run.json's `repo` exactly as written" and also `--repo` after `realpathSync`; the two differ under a symlinked projects
  folder. One of the sentences should give way.
- Line 147: "every dimension `full`, reason `quick tier`" is not exact — a census-unavailable dimension on a quick run gets its own reason first
  (`scope.mjs:245-251`). The rule should key on `tier`, not on the reasons.
- Line 150: "Import it; every view … uses it" — `census.mjs` imports Node built-ins, so the client cannot import it; say the server hands the order
  to the client (or `shared/` re-exports the list).
- Line 173 ("Legend … as mocked"): `Main.dc.html` draws an "E–F" swatch; the ladder has no E (`grade.mjs:11`). Not in `00-mock-audit.md`.
- Lines 192–195: the Run mock tags carried rows "carried" and the detail panel "still open · not re-checked — file unchanged"; the document says
  "carried — file unchanged" / "carried — <reason>". The tags for New, Resolved and Refuted rows and the detail panel's status text are not written.
  None of this is in `00-mock-audit.md`.
- Lines 196–197: the mock detail panel shows the finding id and hides an empty Evidence block; the document lists neither. "(when present)" reads as
  applying to Fix only, while `evidence`, `failureScenario` and `verification` are `""` when absent (`runjson.mjs:91-92`).
- Lines 198–199: a Refuted tab holding only `unparsed` lines has no finding for "its first row selected"; a run with no findings but some `unparsed`
  lines falls between "No findings in this run." and the tabs.
- Line 188: `readShare` is also null for a dimension that has a ledger and an empty universe (`record.mjs:113`); "no coverage ledger" is wrong there.
- Line 163: the subtitle's "newest audit <date>" has no text when M = 0; date formats ("29 Nov", "29 Nov 2026") come only from the mocks.
- Line 166: KPI sub-lines for zero Criticals and for several rows without a record are not written.
- Line 169: "vs prior" when either overall grade is null is not defined.
- Line 152, 159: tie order for "Newest run" and "Name"; whether the rail follows the Settings default or the unsaved segment value.
- Line 181: "Previous run" with one run, and whether it is relative to the latest or the shown run.
- Line 178: a finding id in the route that the run does not hold has no stated result.
- Lines 213–214: the mock prefixes the date ("29 Nov: +3 new …"); line 146's example is longer than the mock's "security ran full — census
  unavailable". Neither is in `00-mock-audit.md`.
- Lines 215–216: an age can be negative west of UTC (`firstSeen` is a UTC date, today is local); tie order among equal `firstSeen` is open.
- Lines 87–89: a schema-1 registry whose `repos` is missing or holds an entry without `path` has no rule. Line 271 says "unreadable JSON" where
  line 87 also covers `schema` ≠ 1.
- Line 232: the inline confirmation text for Remove is not written.
- Line 284: "its first two lines" are the first two bullets (`CLAUDE.md:3-4`); lines 1–2 are the title and a blank.
- `00-mock-audit.md` Settings row: the mock draws "Midnight Radar" and "Amber CRT", not "Midnight" and "Amber".
- Lines 46–48, 256, 260 exceed 160 columns; all are table rows, which cannot wrap.

## Checked and found true

`runjson.mjs:120` takes `repo` from the manifest and `:27-48` is the whole of `validateRun`; `scope.mjs:305` writes `date` from `toISOString`;
`ledger.mjs` `makeRunId` is UTC; `census.mjs:1408` holds the dimension order on line 149; `grade.mjs:60-66` counts as line 144 says;
`merge-ledger.mjs:115-120` rewrites only `reportPath`; `SKILL.md:97` holds the resume sentence line 107 quotes and §6 has five commands;
`SKILL.md:691` puts unrequested dimensions in `skippedDims`; `docs/run-json.md:4,18` hold the two sentences §9 changes; `record.mjs:99-101` nulls the
stats for a dimension without a ledger; `test/fixture-report/run.json` exists. Siblings: guide-manager 5175/4321 and backlog-manager 5177/4322 on
loopback, `HOME: ${HOME}` in both compose files, the script names on lines 55–56, the plugin-CLI ignore-file claim (guide-manager
`bin/plugin-sync.js:11-18`), backlog-manager's five theme ids. Recomputed: "12 Nov – 29 Nov · 18 days" (inclusive), the mock's ages 10 / 3 / 3 / 1
against 30 Nov, Open Important 5+4+1+2 = 12 across 4 repos, two stale rows at 14 days, name `brickwright › apps/web` from path and scope.

Checklist 6: the document changes the `CLAUDE.md:3` dependency rule openly and now quotes the replacement lines (284–291); that change still needs the
user's own approval, as review 1's ruling 1-12 records. `references/dimensions.md` is not touched.

## Notes on this review

- `autopilot decide` / `park` were not run: this reviewer's Bash use is limited to `codegraph`, `git show/diff/log` and `curl`. Decisions, for the
  record: (a) verdict REVISE because of the one Critical, though its fix is one pattern — cost if wrong: one extra review round; (b) Important 8
  rated Important, not Critical, because it rests on another repo's git history — cost if wrong: backlog-manager shows as never audited.
  Parked question: are backlog-manager's reports meant to live in `docs/audits/`? Recommended answer: yes for that repo, so the document should say
  the board shows it as `no-run-record`.
- At the start, before settling into `git show`, a few plain `ls` / `cat` reads of the repo were run through Bash, and some `git show` output was
  passed through text filters. All read-only.
- The canvas URL on line 5 was not fetched (it needs a rendered session, as review 1 found); mock checks used the committed `.dc.html` copies.
- No `.codegraph/` and no `.claude/rules/` in this repo.

## Rulings

| Id | Outcome | Evidence |
|---|---|---|
| 2-1 | FIX | SKILL.md §6 `-audit-2`, merge-ledger.mjs `reportName` `-2-audit`: pattern matches both, header example corrected, server test added |
| 2-2 | FIX | count presets go to the API as `last=N\|all`; only "Last 30 days" and calendar ranges are from/to |
| 2-3 | FIX | day counts, stale and "Last 30 days" tested in the client suite against a mocked date |
| 2-4 | FIX | `--remove` falls back to the literal absolute path; test case added |
| 2-5 | FIX | guide-manager marketplace.json keeps `"./"`; install line with `--sparse .claude-plugin skills docs` quoted |
| 2-6 | FIX | §3 holds every `bin/` CLI to the realpath rule; notes guide-manager's `resolve()` |
| 2-7 | FIX | range endpoints any day; predicate gates Apply only; single mode disables |
| 2-8 | FIX | unreadable causes, registry readable/cause, 409/500 responses specified |
| 2-9 | FIX | board reads `audits/` only (census.mjs `AUDITS_DIR`); backlog-manager's `docs/audits/` case stated and added to 00-mock-audit.md; whether to move those reports back is parked for the user |
