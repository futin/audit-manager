# run.json — schema 1

One file per /audit run, written beside its markdown report as `audits/<date>-audit[-N].json`. `skills/audit/runjson.mjs` assembles it from the run's
`$STATE`; `skills/audit/render-report.mjs` renders the markdown report from it alone. The board reads this file, the registry
(`~/.audit-manager/registry.json`) and, from the same `audits/` folder, the `.md` report beside each record (served as is, never parsed) and the count of
markdown reports that have no record beside them. It treats a record whose `schema` is not 1, or that fails `validateRun`, as unreadable.
`validateRun` in `skills/audit/run-schema.mjs` checks the fields marked *checked*.

A field the report needs and this page lacks is added here first, then to the code — never improvised in one place.

## Header

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version; a reader refuses any other. |
| `imported` | `{ from, at }` | Only on a record `skills/audit/import-legacy.mjs` built from a legacy markdown report: `from` is that report's filename, `at` the ISO timestamp of the import. Absent on records `/audit` writes. |
| `runId` | string | *checked.* `YYYYMMDDTHHMMSS-<7-char commit>` (or `-nogit`), from `scope.json`. Also the prefix of new finding ids. |
| `repo` | string | Absolute path that was censused (`manifest.json` `repo`). The report title uses its basename. |
| `scope` | string | Path of the audited package relative to the repo root, `.` for the whole repo (`scope.json` `scopePath`). |
| `commit` | string \| null | `HEAD` sha the run audited; null outside git or before the repo's first commit. |
| `date` | `YYYY-MM-DD` | *checked.* UTC date of the run (`toISOString`); a run just after local midnight carries the previous day. The report filename carries the local date. |
| `tier` | `quick` \| `deep` | From `manifest.json`. |
| `serial` | boolean | The invocation used `serial` (`manifest.json` `serial`, default false). |
| `mode` | `{ [dim]: { mode, reason? } }` | Per dimension that ran: `delta` or `full`, and for `full` why — `requested`, `no coverage ledger`, `coverage ledger unreadable: <cause>`, `coverage ledger scope differs`, `quick tier`, `census unavailable for <dim>`. |
| `dims.run` | string[] | *checked.* Dimensions that ran, in the fixed dimension order. |
| `dims.skipped` | `[{ dim, reason }]` | *checked.* Dimensions recon skipped, with the census reason, and dimensions the user did not request (reason `not requested`) (`report-extras.json` `skippedDims`). |
| `priorReport` | string \| null | Path of the prior markdown report, null on a first audit. |
| `reportPath` | string | Path of this run's markdown report. |
| `overall` | `{ grade, bump, score, heldBy? }` | *checked:* `score` an integer 0–100 or null, `heldBy` a string when present. Overall grade (`A`–`F`, null when nothing ran) and score (integer 0–100, null when nothing ran); `heldBy` names the dimension whose cap held the score down, only when the cap applied. `bump` is kept for old records and is always `false` now (`grades.json`). |
| `census.files` | number | `inventory.fileCount`. |
| `census.loc` | `{ total, source, docs }` \| null | *checked:* an object or null; `total` a number ≥ 0, `source` and `docs` each a number ≥ 0 or null when present. `total` = sum of `inventory.locByLang`; `source` and `docs` are the grading denominators (census `loc`). |
| `census.topLanguages` | `[[lang, loc]]` | The five largest entries of `inventory.locByLang`, largest first. |
| `census.deadCode` | object \| null | `{ applicable: true, tools: { knip, jscpd } }` with each tool's status (`ran`, `failed`, `timed-out`, `not-installed`, `untrusted`); `{ applicable: false, reason }` without a `package.json`; `{ error }` when the section failed. |
| `census.stamps` | string[] | Header stamps the orchestrator set on `census.json`, e.g. `census unavailable — figures approximated`. |
| `notCovered` | string[] | The *Not covered* bullets of SKILL.md §6, markdown, without the leading `- `. |
| `unparsed` | string[] | Auditor lines step 4 could not parse, verbatim. Rendered under *Refuted*, marked `unparsed`. |
| `cost` | object | See *Cost*. |

An imported record holds only what its markdown report states. Its `runId` is `<YYYYMMDD>T0000<NN>-nogit`, `NN` being the report's 0-based position
among that day's reports. `commit` and `cost` are null, `mode` is `{}`, every dimension's `buckets` is null, `cited` entries carry no `v`, and
`census.loc` is null when the report gave no LOC total. A finding whose location has no line number has no `line` key. Because no cited file has a
version, the next `/audit` that reads the record as its prior routes every one of its findings to an auditor (`reconcile.mjs`), as it does for a
markdown prior.

## `dimensions`

`{ [dim]: { grade, score?, note?, C, I, M, summary?, buckets } }` for every dimension in `dims.run`. *checked:* an object.

| Field | Meaning |
|---|---|
| `grade` | `A`–`F` read off `score` (SKILL.md §5); records from before the health score carry the old severity/density grade. |
| `score` | *checked* when present. Integer 0–100 health score from `grades.json`; absent on records from before the health score. |
| `note` | `severity only: no denominator` when the density ladder had no denominator. |
| `C`, `I`, `M` | Critical, Important and Minor counts over graded statuses (`new`, `still-open`, `carried-unchanged`); a finding with several dimensions counts in each. |
| `summary` | The orchestrator's one-line report-card note (`report-extras.json` `cardNotes[dim]`). |
| `buckets.inScope` | Files in the dimension's scope this run: the four buckets' union, or on the quick tier the dimension's census scope (scope.json `inScope`). |
| `buckets.changed`, `dependents`, `sample`, `skipped` | Bucket sizes from `scope.json` (spec D4). Zero when the dimension has no buckets (quick tier, census unavailable). |
| `buckets.dispatched` | Files handed to the dimension's auditors (`coverage-stats.json`); null on the quick tier and for a dimension without a ledger. |
| `buckets.read`, `listed` | Files that got a `read` / `listed` coverage entry this run. |
| `buckets.changedNotRead` | *Changed* files (and grep-dimension hits) dispatched but not read — they stay uncovered. |
| `buckets.neverCovered` | In-scope files with no coverage entry after this run. |
| `buckets.oldestCoverage` | Oldest coverage date among in-scope entries after this run. |
| `buckets.readShare` | Share of in-scope files holding `read` coverage, 0–1, three decimals. |
| `buckets.sampleOldest` | Oldest coverage date among this run's *sample* files, null with an empty sample. Feeds the Mode header. |

Every `buckets` field from `dispatched` on is null for a dimension that keeps no ledger (census unavailable).

## `findings`

Array in report order — *checked:* an array. Each:

| Field | Meaning |
|---|---|
| `id` | *checked.* Stable id: the prior finding's id when the orchestrator matched it (§4 Reconcile, `priorId` in `findings.json`), else `F-<runId>-<n>` from 1 in report order. Never matched by position. |
| `severity` | *checked.* `Critical` \| `Important` \| `Minor` — for a prior finding, its restored severity. |
| `dimensions` | *checked.* Non-empty; two after a cross-dimension dedupe (`["db", "bugs"]`). |
| `file`, `line` | Where the defect is. |
| `claim`, `evidence` | The auditor's line fields, verbatim. |
| `failureScenario` | Concrete inputs or state that go wrong. |
| `verification` | The skeptic's verdict text (`UPHELD` reason, refutation, or `census-verified`). |
| `status` | *checked.* `new` \| `still-open` (re-checked) \| `carried-unchanged` (every cited file skipped and unchanged; for a keyed finding, the census could not re-check it this run) \| `carried-not-run` \| `resolved` \| `refuted`. |
| `reason` | *checked* for `carried-not-run`: `dimension not run` \| `auditor at line cap`. |
| `firstSeen` | Date the defect was first reported: the routed prior's `firstSeen` (`priors-routed.json`), else this run's date. |
| `cited` | `[{ path, v? }]` — every file the finding cites, with its content version (git blob sha) at this run; no `v` for a file this run did not capture (deleted, outside scope). |
| `fix` | The auditor's suggested fix, when it gave one. |
| `key` | Present only on a finding the census script filed: `docs-sync:<doc path>`, stable across runs for the same doc. |

Report placement: `new` findings go to Critical / Important / Minor by severity; `still-open`, `carried-unchanged` and `carried-not-run` to *Still open
from last audit* (Status `re-checked`, `not re-checked — file unchanged`, `not re-checked — <reason>`); `resolved` to *Resolved since last audit*;
`refuted` to *Refuted*. A keyed `carried-unchanged` finding is one the census could not re-check this run, and its Status cell is its `verification` text.

## Cost

`{ agents, auditors, skeptics }`. `agents` counts the agent ids in `$STATE/agents.json`. `auditors` and `skeptics` each sum their agents' transcripts:
`{ inputTotal, input, cacheRead, cacheCreation, output, messages }`, counted once per `message.id` (a transcript repeats a message's usage on every
content-block record). `inputTotal` = `input` + `cacheRead` + `cacheCreation`. An agent whose transcript cannot be found is counted in `agents` but adds
no tokens; `runjson.mjs` says so on stderr.

## `$STATE` inputs

| File | Written by | Used for |
|---|---|---|
| `scope.json` | `scope.mjs` (§2) | header ids, `mode`, buckets, cited versions |
| `coverage-stats.json` | `record.mjs --dry-run` (§6) | buckets from `dispatched` on |
| `priors-routed.json` | `reconcile.mjs` (§3b) | `firstSeen`; every routed id must appear in `findings`, or `runjson.mjs` refuses to write |
| `findings.json` | orchestrator (§4) | `findings`, counts |
| `grades.json` | `grade.mjs` (§5) | `score`, `grade`, `note`, `overall`, `overallScore`, `heldBy` |
| `census.json` | `census.mjs` (§1) plus the orchestrator's `stamps` | `census` |
| `manifest.json` | orchestrator (§2) | `repo`, `tier`, `serial` |
| `report-extras.json` | orchestrator (§6) | `{ reportPath, priorReport, notCovered, unparsed, skippedDims: { [dim]: reason }, cardNotes: { [dim]: string } }` |
| `agents.json` | orchestrator (§3c, §4) | `{ auditors: [agentId], skeptics: [agentId] }` for `cost` |

<!-- docs-sync:
  sources:
    - skills/audit/runjson.mjs
    - skills/audit/run-schema.mjs
    - skills/audit/render-report.mjs
    - skills/audit/import-legacy.mjs
    - server/src/records/
    - server/src/rows/
    - shared/types.ts
  kind: subsystem
  verified: bbe22ed62bec006d81c733ceaa50fc9a115d1efd
-->
