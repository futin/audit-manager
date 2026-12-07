# /audit — whole-repo weakness audit skill (design spec)

Date: 2026-08-27
Status: implemented; frozen decision record, not maintained. What the skill does now: `docs/subsystems/audit-skill.md` and `skills/audit/SKILL.md`.
They, and any other in-repo contract, win wherever this file disagrees: its layout, file lists and procedure details may lag the code.

Later audit specs live in `~/claude-global/docs/superpowers/specs/`: `2026-11-25-audit-serial-design.md`, `2026-11-27-audit-dead-code-census-design.md`,
and `2026-11-30-audit-manager-incremental-design.md` (this repo's move and the coverage ledger). The in-repo contracts are `docs/subsystems/coverage-json.md` (the
ledger), `docs/subsystems/run-json.md` (the run record) and `skills/audit/SKILL.md` §1 (the census output).

## Purpose

Point at any repo and get one severity-ranked report of its systemic weaknesses —
architecture, FE/BE seams, DB inefficiency, runtime behaviour, missing tests, docs drift, bugs,
security — each finding backed by `file:line` evidence. Fills the gap left by
diff-scoped tools (`/code-review`, `/security-review` audit a change; nothing
audits the system).

## Decisions (all confirmed with the user)

| Question | Decision |
|---|---|
| Output | Report file in repo + chat shows verdict and Critical/Important only |
| Dimension selection | Deterministic census + model recon picks applicable set; user can override |
| Verification | Skeptic pass on Critical + Important findings only; Minors labeled `unverified` |
| Effort | Two tiers: `quick` (default, sampled) and `deep` (exhaustive) |
| Re-runs | Fresh run, but auditors receive previous report's findings → compact `still-open` list |
| Orchestration | Approach A: bundled `census.mjs` (no dependencies of its own; optionally invokes knip/jscpd if installed) for facts + Agent-tool fan-out for judgment |
| Interruption | Checkpoint to disk under `/tmp/audit-state/<slug>/`; resume per-agent, not per-stage |

## Layout

The skill lives in this repo's `skills/audit/` and ships as a Claude Code plugin (README.md *Install*); every script is Node ESM with built-ins only
(CLAUDE.md). The section numbers are SKILL.md's.

```
skills/audit/
  SKILL.md            orchestration instructions, steps 0–7
  references/
    dimensions.md     per-dimension auditor prompt templates + shared severity rubric (the auditors' contract)
  dimensions.mjs      the dimension list, in report order
  census.mjs          §1 repo census; optionally invokes knip/jscpd if installed
  scope.mjs           §2 splits each dimension's scope into changed / dependents / sample / skipped against the ledger
  checkpoint.mjs      §3c copies one auditor's reply into findings-raw.md from its transcript
  reads.mjs           what a subagent read, and what it cost, from its transcript
  reconcile.mjs       §3b routes each open prior finding before any auditor or skeptic sees it
  grade.mjs           §5 per-dimension 0–100 score and letter, plus the capped overall
  runjson.mjs         §6 assembles run.json (docs/subsystems/run-json.md) from $STATE
  run-schema.mjs      run.json's validateRun and vocabulary, incl. each finding status's open / graded / prior-open class (a leaf)
  report-name.mjs     the report file-name grammar: <date>-audit[-N] and the legacy <date>-N-audit (a leaf)
  report-path.mjs     §6 picks the next free <date>-audit[-N].md (by lstat, so a committed symlink is never chosen)
  render-report.mjs   §6 renders run.json as the markdown report (--out writes it through audits-write.mjs)
  audits-write.mjs    the one writer for files under audits/: refuses a symlinked folder or target, temp file + rename
  record.mjs          §6 folds this run's read spans into audits/coverage.json (docs/subsystems/coverage-json.md)
  register.mjs        §6 records the audited folder in the board's registry (~/.audit-manager)
  ledger.mjs          the coverage ledger's shape and validity rule
  seed-ledger.mjs     seeds audits/coverage.json from a finished session's auditor transcripts
  merge-ledger.mjs    resolves conflicted audit files of a merge between two machines' branches
  import-legacy.mjs   turns legacy markdown-only reports into run records (with legacy-parse.mjs, legacy-chain.mjs)
  cli.mjs, lines.mjs  shared entry guard + flag parser; the one line counter
  test/               node:test suites over tmpdir fixture repos (helpers.mjs); `pnpm test` runs them
```

## Invocation grammar

- `/audit` — quick tier, recon picks dimensions
- `/audit deep` — deep tier, recon picks
- `/audit security,tests` — quick tier, only the named dimensions (census still runs)
- `/audit deep db,architecture` — both
- Prose triggers: "audit this repo", "find weaknesses", "health check the codebase"

Reports: `<repo>/audits/YYYY-MM-DD-audit.md`. Same-day re-run appends `-2`, `-3`.
On the first run the skill suggests gitignoring `audits/` once; user decides.

## census.mjs

One pass over the repo, prints one JSON object to stdout. Sections:

- **inventory** — file count, LOC per language (extension map), biggest 20 files
  by LOC, deepest directories. Skips: `.git`, `node_modules`, `dist`, `build`,
  `vendor`, lockfiles, binary extensions, plus `.gitignore`d paths when git is
  available (`git ls-files` as the file source; fs-walk fallback otherwise).
- **boundary** — FE/BE dir candidates (name patterns: client/server/src/api/app/
  frontend/backend/web/pkg), shared-type files, cross-boundary import lines
  (regex over import/require statements; counts + file list, no AST).
- **db** — ORM/driver deps from manifests (prisma, mongoose, typeorm, knex, pg,
  mysql2, sequelize, drizzle, sqlalchemy, gorm, diesel…), schema/migration dirs,
  `.sql` files, query-string heuristic hits (`SELECT … FROM`, `.find(`, `.aggregate(`)
  as counts + file list.
- **tests** — test file count vs source count, test dirs, runner configs
  (jest/vitest/mocha/playwright/pytest/go, plus node:test from a `node --test`
  script; files under fixture dirs never count), source dirs with zero matching tests.
- **docs** — README/docs inventory (never `docs/superpowers/`: specs and plans are pruned, not kept current); for each doc, extract its relative links,
  then compare the doc's mtime vs the newest mtime among the linked paths
  (staleness hint) and flag links whose target does not exist (file-exists
  check only, no anchor parsing).
- **security** — committed `.env`-like files, lockfile presence, dep manifest
  age (days since mtime), grep counts for `eval(`, `child_process`, `exec(`,
  `dangerouslySetInnerHTML`, `pickle.loads`, `yaml.load(`. Counts + files only;
  judgment is the auditor's.
- **meta** — git churn top-20 files (`git log --name-only` tally, capped at
  last 500 commits, counting only files that still exist in the walk), entry-point candidates (main/index/app files referenced by
  manifests), existing `audits/*.md` reports (paths + dates), workspace/monorepo
  markers (pnpm-workspace, lerna, cargo workspace, go.work).

Fail-open rules: non-git repo → no churn, fs walk instead of ls-files; unreadable
file → skip silently; any section throwing → its message recorded under the top-level
`errors` object as `errors.<section>` and the rest still print. The script must never exit non-zero
for repo-shaped problems — only for "path does not exist".

CLI: `node census.mjs [repoPath] [--trusted]` (default `.`; output is always JSON; `--trusted` lets knip run, below).

`deadCode` (added 2026-11-27; its spec, `2026-11-27-audit-dead-code-census-design.md`, lives in `~/claude-global/docs/superpowers/specs/`, not
this repo): on a repo with a root `package.json`, runs
knip (unused files, exports, dependencies) and jscpd (duplicate blocks) when they are already installed — the env seam (`AUDIT_KNIP_BIN` /
`AUDIT_JSCPD_BIN`), then `PATH`; never the audited repo's own binaries, never npx or any download. knip runs only with `--trusted` (it executes the repo's
config files) and reports `untrusted` otherwise. Each tool's timeout, crash or unknown output lands in its own `tools.<tool>.status`,
so one breaking never hides the other, and the auditors fall back to grep for any half that did not run.
Content scans (LOC, greps, link extraction) skip files larger than 1 MB;
skipped-for-size files are counted in inventory but excluded from content stats.

## Recon (in-model, no subagent)

Main session runs census, reads the JSON, picks dimensions:

- `architecture` — always applicable
- `fe-be` — boundary candidates found on both sides
- `db` — any db section signal
- `runtime` — a backend dir, or `db` applicable
- `tests` — runner config or test files exist (else the *finding* is
  "no test infrastructure", filed under `tests` without an auditor run)
- `docs` — any README/docs found
- `bugs` — always
- `security` — always

User dimension override wins in both directions. Overriding an inapplicable
dimension still runs it; the auditor is told census found no signals and may
return "not applicable — verified".

Monorepo marker present → one AskUserQuestion: audit which package, or all.

## Auditor fan-out

One read-only subagent per dimension (`Explore` type; `general-purpose` where the
dimension needs Bash greps). All dispatched in a single parallel batch — or one at a time under `serial`, for a weak plan whose usage limit would
kill a whole wave in minutes. Each dispatch contains:

1. The census excerpt for its dimension (not the whole census).
2. Tier + its sampling list (quick) or full file list (deep).
3. Known findings from the previous report for its dimension (may be empty).
4. The severity rubric (inlined from `references/dimensions.md`).
5. The terse contract, pasted verbatim (CLAUDE.md rule — the paste beats the
   template): findings table only, ≤15 lines, no recap/summary section, one
   line per finding.

Finding line format (uniform across dimensions):

```
<Critical|Important|Minor> | <dimension> | <file>:<line> | <one-line claim> | <failure scenario or evidence>
```

Per-dimension focus + quick-tier sampling:

| Dimension | Looks for | Quick sampling |
|---|---|---|
| architecture | god files, tangled deps, layering violations, copy-paste clusters, dead code | biggest-20 ∪ churn-20 |
| fe-be | contract drift (duplicated vs shared types), API shape mismatches, server concerns leaked into client | boundary files from census |
| db | N+1 patterns, missing indexes (queries vs schema), cost at data scale, unbounded queries, schema smells | schema files + query-hit files |
| runtime | request-loop blocking, work for gone clients, uncached or over-invalidated hot reads, unbounded disk/memory growth, startup cost, missing timeouts | entry points + bootstrap/route files + DB client + migrations |
| tests | zero-test source dirs, untested exports in high-churn files, assertion-free tests, mirror-case gaps | churn-20 ∩ zero-test dirs |
| docs | doc claims vs actual code (commands, paths, API names), dead links | docs older than the code they cite |
| bugs | real defects with a concrete failure scenario: off-by-one, unhandled rejection, race, resource leak, uneven persistence, over-broad refresh | churn-20 + entry points |
| security | injection, authz gaps, secrets, unsafe deserialization, SSRF (OWASP-shaped) | entry points + census grep-hit files |

Deep tier: same prompts, full file lists; an auditor may be split into several
agents over file-list shards when the list is large (shard size guidance lives
in SKILL.md, ~150 files per agent).

## Dedupe, verify, rank

1. **Dedupe** — merge findings pointing at the same `file` with overlapping
   lines (±3); keep the higher severity, note both dimensions.
2. **Verify** — every Critical and Important finding gets one skeptic subagent:
   "re-read the code around <file:line>; try to refute the claim; default to
   refuted when uncertain." Refuted findings drop to the report's appendix with
   the refutation text. Skeptics are batched in parallel (one at a time under `serial`).
3. **Rank** — Critical first, then Important, then Minor (Minors labeled
   `unverified`), ties ordered by dimension table order.
4. **Grade** — `grade.mjs` (SKILL.md §5) scores each dimension 0–100: penalty = 10·Critical + 3·Important + Minors per 10 KLOC,
   score = round(1000 / (10 + penalty)), lettered A 90 · B 75 · C 60 · D 45 · E 30 · F 0. The overall score is the mean of the dimensions that
   ran, capped at 15 points above the weakest one (`heldBy` names it when the cap decided). Fixed arithmetic, so scores compare across runs; the
   fields are in `docs/subsystems/run-json.md`.

## Report file structure

```
# Audit — <repo name> — YYYY-MM-DD
header: tier, mode, dimensions run/skipped, census topline (files, LOC, languages), dead-code tools, prior report link
## Report card        per-dimension score + letter, C / I / M counts, note; overall score
## Coverage           per dimension: scope buckets (changed, dependents, sample, skipped), dispatched, read, never covered, read share
## Critical findings  full entries: claim, evidence, failure scenario, verification note
## Important findings same
## Minor findings     table only, labeled unverified
## Still open from last audit   table, Status re-checked | not re-checked (carried)
## Resolved since last audit    table: prior findings no longer reported
## Refuted            appendix: finding + refutation
## Not covered        what this tier did not look at (files, dirs, dimensions) — honesty section
```

`render-report.mjs` writes this markdown from the run's `run.json` (`docs/subsystems/run-json.md`), which sits beside it as `<same name>.json`.

## Chat output (after writing the file)

- One verdict line: dimensions run, counts per severity, overall grade.
- Critical findings inline as `file:line` list.
- Link to the report file.
- One offer, once: "promote any finding to backlog?" — if yes, use
  backlog-capture per chosen finding; never auto-file.

## Run state and resume

The two fan-outs are the whole token cost of a run, and both used to live only in model
context — a dead session (token limit, connection loss, crash) lost everything between the
census and the written report. So every pre-report artifact is checkpointed to
`/tmp/audit-state/<abs-repo-path with / as ->/`: `manifest.json` (repo, tier, dimensions,
date), `census.json`, the dispatch files, `findings-raw.md` (one verbatim `### <dimension>`
block per auditor reply), `findings-verified.md` (one `file:line | UPHELD|REFUTED | reason`
per skeptic), and `report-path.txt`. A sharded dimension saves one dispatch file per shard and checkpoints one `### <dimension> · shard <k>/<m>`
block per shard, so a resume re-dispatches only the missing shards instead of reading one partial block as a finished dimension.

Outside the audited repo, deliberately: the read-only rule stands, and it must not be the
session scratchpad, which dies with the session this exists to survive. Resume is per-agent —
only dimensions (or shards) with no block and findings with no verdict are re-dispatched. A usage-limit failure ends the run with this state kept and
nothing written for the failed agent, so the same invocation — with or without `serial`, which is not part of the identity — resumes after the reset.
The manifest gates it: a re-invocation with a different tier or dimension set wipes the state rather than
mixing scopes. Step 7 deletes the directory once the report is written, so the next run does
not read a finished run as an interrupted one.

## Re-run behavior

Census lists `audits/*.md` (SKILL.md §3b also finds workspace-scoped reports). The skill picks the newest report; when it has a sibling
`run.json`, that file is the prior and the markdown is not read. Only an older, markdown-only report is parsed, and then only its finding lines
and *Still open* rows, never the prose. Every open prior finding goes through `reconcile.mjs`, which routes it: to its dimension's auditor
(`auditor`), carried without one because every cited file is unchanged and skipped (`carried-unchanged`), to one skeptic re-check (`recheck`), or
carried ungraded because its dimension did not run (`carried-not-run`). An auditor marks a matching finding `still-open` (single line, no
re-derivation) and spends its budget on new material.

## Edge cases

- Non-git repo → census skips churn/ls-files; everything else works.
- Monorepo → workspace question (above).
- Huge repo on quick tier → sampling is the design; "Not covered" names the gap.
- census.mjs crash → skill falls back to prompt-only recon (one Explore agent
  approximates the census) and stamps the report header "census unavailable".
- Empty/near-empty repo → census fine; skill reports "too little to audit"
  instead of fanning out.

## Testing

1. `test/census.test.mjs` — node-assert over `test/fixture/` (mini FE/BE repo
   with a schema file and deliberately missing tests). Asserts: language map,
   boundary detection, db signal, zero-test dir list, dead-link detection,
   fail-open on a non-repo path. Run: `node --test` or direct `node`.
2. **Naive-session prose check** — one subagent follows SKILL.md against a small
   real repo with no other context and reports every point it had to guess;
   fix each before calling the skill done.
3. **Live smoke** — `/audit` on the claude-agents-dashboard repo; sanity-check
   report structure and that chat output stays terse.

## Non-goals (v1)

- No baseline/accepted-findings ledger (prior-report awareness covers it).
- No auto-filing into backlog.
- No fix application — report only.
- No CI mode / exit codes.
- No per-dimension config files.

## Why `runtime`, a data-scale line and a scale-aware rubric (2026-11-11)

A post-mortem on ixray found 8 production issues reported in the 24 h after a deep audit that graded db `C`: an unbounded
SQLite WAL that filled the Docker disk, two 40 s reads left uncached by a documented "cheaper than a cache row" premise, a
`json_each` scan over 5.8M rows, a cache fingerprint emptied by unrelated imports, worker-pool jobs outliving their client, a
whole-table startup backfill, and a report selection lost on reload. Six were missed outright; four neighbouring lines were
filed as Minor, which the skeptic pass never sees. Causes: no dimension owned runtime behaviour; auditors judged cost at
fixture size because nothing told them the data scale; the conventions brief exempted a trade-off whose premise had stopped
holding; and the rubric's Important tier read slowness as "survivable". Fixes: the `runtime` dimension, `db.dataFiles` in
the census, the brief's data-scale and size-premise lines, the rubric's scale clause, and two `bugs` lenses.

Checked the same day by re-running only the patched `runtime` and `db` templates, at quick tier, against the commit the missed audit
saw. They caught the backfill, the uncached facets and count, the worker pool that never cancels, and the over-broad fingerprint.
They graded the WAL Minor, which led to the "end state" clause, and both missed the cold cached `json_each` read, which led to the
"a cache does not excuse it" clause. Neither clause has been re-run yet. The two `bugs` lenses have not been re-run either.
