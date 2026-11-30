## Verdict: APPROVE WITH FIXES

Reviewed: `docs/superpowers/specs/2026-11-30-board-phase1-design.md` at `99b9b57` (branch `docs/board-phase1-spec`). No Critical findings; 14 Important,
all fixable in the document without changing the design.

## What this proposes

A local, read-only web board (NestJS API, React/Vite client, Docker Compose, loopback ports 5179/4323) that lists every repo `/audit` has run in. `/audit`
gains a last step that upserts the audited folder into `~/.audit-manager/registry.json` through a new zero-dependency `skills/audit/register.mjs`; the
server reads that registry and each folder's `audits/*-audit.json` run records on every request, with no database and no cache on disk. Four views sit on
top: Overview (one line per registry entry with grades and open counts), Run (one record: facts, per-dimension cards, findings by status), Trends (grades
and open findings across runs, longest-open list) and Settings (browser display settings, board settings file, registered repos with Remove). A generic
date picker with no audit knowledge serves Run (single) and Trends (range). Triage, live sessions, tickets, a database and `coverage.json` are out.

## How the existing system works, per this document

`/audit` writes, per run, a markdown report and a schema-1 `run.json` beside it in `<repo>/audits/`, named by the local date with a `-N` suffix; for a
package-scoped run `<repo>` is already the package folder, and `scope` is its path inside the git work tree. `run.json` carries a `runId` whose leading
timestamp is UTC, a `date` that the code writes in UTC (the contract page says local), per-dimension mode (`delta`/`full` with a reason), grades, bucket
counts and findings with one of six statuses; `validateRun` in `runjson.mjs` checks it. Per-dimension `C/I/M` count a multi-dimension finding in each
dimension and omit `carried-not-run`. The skill is zero-dependency Node ESM tested with `node --test`, and the repo's plugin is currently installed from a
`"./"` marketplace source. The sibling boards (guide-manager, backlog-manager) supply the stack, ports scheme, mounts, theme set and plugin-sync pattern.

Every section of the document could be paraphrased.

## Critical

None.

## Important

1. **Line 120 (also 94, 124–125) — the `repo` = `path` check turns valid records unreadable.** A record written on another machine keeps that machine's
   absolute `repo`: `merge-ledger.mjs:115-120` rewrites only `reportPath` when it moves the incoming pair. The same happens to every older record after a
   folder is moved or renamed, and to records read through a second checkout of the repo. Line 124–125 names the two-machine merge as a supported case, so
   the two sections disagree. Line 94 also leaves `--repo` normalisation open (relative path, trailing slash, symlink) although equality is exact.
   Fix: drop the equality check (the folder a record sits in already ties it to the row), or say outright that such records are unreadable and why; state
   that `register.mjs` resolves `--repo` to an absolute path.
2. **Line 128 vs 196–197 — the aging list does not run on run day.** Ages and "since <firstSeen>" come from `firstSeen`, which is the run's UTC `date`
   (`runjson.mjs:92,101`, `scope.mjs:305`) or the prior's date (`reconcile.mjs:42`). Line 127 says the board never uses `date`, and line 128 says run day
   drives every shown date and the aging ages. Fix: take the aging list out of line 128 and say `firstSeen` is shown as stored (can be a day off local).
3. **Line 139 vs 189, 196, 239 — two clocks for "today".** Stale uses the browser's local date; "Last 30 days" and the aging ages come back from
   `GET /rows/:id/trends`, i.e. the container's clock (UTC unless set). Fix: name one — compute both in the client, or have the client send its date.
4. **Line 155 (also 173, 192) — "the fixed order" is not the skill's fixed order.** The document lists architecture, fe-be, db, tests, docs, bugs, runtime,
   security; the code and SKILL.md fix runtime fourth (`census.mjs:1408`, `SKILL.md:70`, `SKILL.md:609`). The mocks use the document's order, so this may
   be intended, but Run cards follow `dims.run` (code order, `runjson.mjs:98`) and Trends says only "the eight dimensions". Fix: state the board's order
   once and say which views use it, or use the skill's order everywhere and list the mock difference in `00-mock-audit.md`.
5. **Lines 136–137, 156 — the mode label on a quick run and on an empty run.** On the quick tier every dimension is `full` with reason `quick tier`
   (`scope.mjs:249-251`), so the label is `full` and Overview reads "quick · full"; `Main.dc.html` draws "31 Oct quick" alone and `00-mock-audit.md` does
   not list that. With no dimension run (`overall` null, `grade.mjs:53`) `mode` is empty and both first rules match. Fix: define both cases.
6. **Lines 171–172, 238 — which `.md` the report route serves.** "Resolved from the run record" can mean the sibling file or `reportPath`. `reportPath` is
   whatever the orchestrator wrote (`SKILL.md:685`; relative in `test/fixture-report/run.json:40`, possibly absolute, another machine's after a merge), so
   reading it breaks the anti-goal on line 38. A missing `.md` has no stated result. Fix: serve the record's own filename with `.md` for `.json`, inside
   `<path>/audits/`; 404 when absent.
7. **Lines 170, 173–174 — null and absent fields have no rendering.** `readShare` and the other stats are null for a dimension without a ledger
   (`record.mjs:99-101`, `docs/run-json.md:56`) and `inScope` is 0 there (`record.mjs:28-32`); `readShare` is also null for an empty universe
   (`record.mjs:113`). `summary` is optional (`runjson.mjs:110`), a dimension `grade` can be null (`runjson.mjs:109`), `census.loc.source` can be null
   (`runjson.mjs:81`). The Run mock draws "read 100% of 42" on the census-unavailable security card, which the code cannot produce. Fix: say what "read P%
   of S", the summary line, the grade cell and the LOC fact show when the value is null or missing.
8. **Lines 183, 187–198 — zero-run and zero-finding states.** Unstated: Trends for a `no-run-record` or `folder-not-found` row; a range holding no run
   ("newest run in range" has no referent; line 198 covers only "fewer than two"); the Run route for a `folder-not-found` row; a run with no findings or an
   empty tab, given "the first row is selected on load" (line 181) and no default tab. Fix: one line each.
9. **Lines 145, 150, 152, 230, 241 — "repos" versus rows.** §4 makes one registry entry one row, yet the footer counts "repos, not rows", the subtitle and
   KPI count "N repos", and §7 has "row ids … or registry repo ids". `GET /meta` returns only the entry count (line 234). Fix: define N (entries, or
   distinct repo roots and how derived) and whether `:repoId` is the row id.
10. **Lines 87, 271 vs 250 — an unreadable registry is handled two ways, one of them destructive.** `register.mjs` treats it as empty and rewrites it, so
    one audit replaces every other entry; the server shows a banner and disables Remove. A registry with `schema` other than 1 has no rule at all, so an
    older `register.mjs` would overwrite a newer file. Fix: on unparseable JSON or unknown schema, `register.mjs` warns and exits 0 without writing (or
    keeps a copy); state the schema rule for both writers.
11. **Line 102 — the resume path skips registration.** `SKILL.md:97` tells a resumed, already-rendered run to "run step 6's last command (`record.mjs`
    without `--dry-run`…)". After the change the last command is `register.mjs`, so the sentence is wrong and that run never registers. §9 (line 262)
    does not list this edit. Fix: have §0 run the ledger and the registration; add it to §9.
12. **Lines 57–59, 263 — the dependency rule change needs exact wording and explicit sign-off.** `CLAUDE.md:3` says "Never add a `dependencies` entry to
    `package.json`"; the document adds them and says the rule "is narrowed to say exactly this" without giving the new lines. `CLAUDE.md:5` (every CLI
    resolves `process.argv[1]` through `fs.realpathSync`) is not restated for `register.mjs` or `bin/plugin-sync.js`. Fix: quote the replacement
    `CLAUDE.md` lines in §9 and say the new CLIs follow the realpath rule. Rated Important, not Critical, because the document declares the change openly.
13. **Lines 154, 273, 274 — over 160 columns.** `CLAUDE.md:6` and the document's own line 69 set the limit; these three prose lines run to roughly 175,
    175 and 210. Fix: rewrap.
14. **Lines 157–158, 183, 243, 255 — copy that is not exact.** The row text when K = 0 ("drops that clause" — which words remain), the `folder-not-found`
    row text ("say so"), the Run route's "row's empty state", the 404 message and the API-down state are described, not written. Fix: give the strings.

## Minor

- Line 103: the quoted §6 sentence is not verbatim; `SKILL.md:678` reads "The report, its `run.json` and `audits/coverage.json` are the only files you
  write in the audited repo." Similar sentences at `SKILL.md:16`, `:53-54` and `:786` are not mentioned.
- Line 67: "the same rule as guide-manager's guide root" — guide-manager drops an unseen guide silently (its `.env.example`); backlog-manager is the one
  that reports it as missing.
- Line 265: guide-manager's committed `.claude-plugin/marketplace.json` still has `"source": "./"`; its git source appears to be set up by
  `bin/plugin-sync.js`. Worth a check before copying "marketplace.json: git source".
- Line 85: `name` when `path` does not end with `scope` (symlinked path, hand-typed `--scope`) is undefined; two repos with one basename get one name.
- Line 121 says "a newer schema than 1", line 260 says "schema ≠ 1".
- Line 175: nothing says the "Not in this run" line is dropped when empty (the usual case: `SKILL.md:691` puts unrequested dimensions in `skippedDims`).
- Lines 177–179: `unparsed` lines have no severity to group by; whether they count in the Refuted tab and in "R refuted" (line 195) is open.
- Line 195: the mock prefixes the date ("29 Nov: +3 new …"); line 170's example is longer than the mock's "security ran full — census unavailable".
- Lines 196–197: tie order among equal `firstSeen` is open; the Run route (line 165) carries no finding id for "opens it on the Run view".
- Line 169: older runs of a two-run day are reachable only through presets or the prior-run link.
- Lines 150, 167, 192: date formats ("29 Nov", "29 Nov 2026") come only from the mocks.
- Line 119: two files with one `runId` (a copied record) make `/rows/:id/runs/:runId` ambiguous.
- Line 207: `settings.json` writes are not said to be atomic, unlike the registry (line 87).

## Checked and found true

`runjson.mjs:120` takes `repo` from the manifest; `ledger.mjs:96-99` builds `runId` in UTC; `scope.mjs:305` writes `date` in UTC while
`docs/run-json.md:18` says local; `SKILL.md:674-675` names the report by local date; `grade.mjs:60-66` counts as line 135 says; `docs/run-json.md:4` holds
the sentence line 259 replaces; `test/fixture-report/run.json` exists; §6 of SKILL.md has five commands today; `.claude-plugin/marketplace.json` uses
`"./"`. Sibling repos: guide-manager 5175/4321 and backlog-manager 5177/4322, loopback publishes, the `HOME` trick, the plugin-CLI ignore-file claim
(guide-manager `bin/plugin-sync.js` header), the script names, and backlog-manager's five theme ids, `shared/theme.css` and `localStorage` module.
Recomputed: "12 Nov – 29 Nov · 18 days" (inclusive) and the mock's aging ages against 30 Nov.

## Notes on this review

- The canvas URL on line 5 answers 200 but its content was not read (it needs a rendered session); mock checks used the committed copies.
- `autopilot decide` was not run: this reviewer's Bash use is limited to `codegraph`, `git show/diff/log` and `curl`. Decisions taken, for the record:
  (a) finding 12 rated Important because the rule change is declared in the document — cost if wrong: a hard-rule change is approved without the user
  reading it; (b) finding 1 rated Important, not Critical, because it bites only when paths differ — cost if wrong: history shows as unreadable.
- One `ls` of the repo root was run at the start, and some `git show` output was passed through text filters; both read-only.

## Rulings

| Id | Outcome | Evidence |
|---|---|---|
| 1-1 | FIX | merge-ledger.mjs rewrites only `reportPath`; `repo` equality dropped, folder decides the row; `--repo` realpath'd |
| 1-2 | FIX | `firstSeen` = UTC `date` (runjson.mjs `runFinding`); run-day line no longer claims ages, firstSeen shown as stored |
| 1-3 | FIX | one clock: browser date; client resolves range presets to from/to |
| 1-4 | FIX | census.mjs `DIMENSIONS` order adopted everywhere; mock difference added to 00-mock-audit.md |
| 1-5 | FIX | quick tier and no-dimension runs have no mode label; mock row added |
| 1-6 | FIX | report = sibling `.md` of the record, never `reportPath`; 404 copy given |
| 1-7 | FIX | null grade, `summary`, `readShare`, `census.loc.source` each given a rendering; mock row added |
| 1-8 | FIX | empty states for Run/Trends per row state, empty range, no findings, empty tab |
| 1-9 | FIX | "repo" = registry entry = row; single `:id` |
| 1-10 | FIX | unparseable / schema ≠ 1 registry is never rewritten by either writer; tests pin byte-identity |
| 1-11 | FIX | §0 finished-run resume line updated in §4 and §9 |
| 1-12 | FIX | replacement CLAUDE.md lines quoted in §9; register.mjs follows the realpath rule. User sign-off parked in autopilot |
| 1-13 | FIX | rewrapped prose lines; table rows stay unwrapped per the global wrap rule's table exception |
| 1-14 | FIX | exact strings for K = 0 row, folder-not-found row, Run/Trends empty states, 404s, API-down |
| 1-P | — | paraphrase matches intent |
| Minor 121/260 | FIX | "schema other than 1" |
| Minor 175 | FIX | "Not in this run" dropped when empty |
| Minor 177 | FIX | `unparsed` placement and counting stated |
| Minor 196 | FIX | Run route takes an optional finding id |
| Minor 207 | FIX | settings.json atomic |
| Minor 85 | DECLINE | basename collisions are rare on one machine; path in Settings disambiguates |
| Minor 119 | DECLINE | duplicate runId needs a hand-copied record; builder picks newest filename |
