# coverage.json — schema 1

The coverage ledger, one per audited repo (or package) at `audits/coverage.json`. It records, per file and dimension, the content version an auditor last
read, at which tier, in which run and against which template, so the next deep run can prioritize its reads. `skills/audit/ledger.mjs` holds the shared
pieces (`readLedger`, `isValid`, `templateHash`, `serializeLedger`); `record.mjs` writes it at the end of a run (SKILL.md §6), through `evidence.mjs`
on a deep run with evidence; `scope.mjs` reads it at the start of the next (§2), `seed-ledger.mjs` can seed a first one and `merge-ledger.mjs` merges two
after a git merge (stopped on conflicts, or already a merge commit; `reconcile-land.mjs` does the same for a landing run). The board never reads it.

A field the skill needs and this page lacks is added here first, then to the code — never improvised in one place.

## Top level

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | Schema version (`SCHEMA` in `ledger.mjs`). Any other value makes the ledger unusable. |
| `scope` | string | Path of the audited package relative to the repo root, `.` for the whole repo. A ledger whose `scope` differs from the run's is unusable. |
| `lastFull` | `YYYY-MM-DD` \| null | Date of the last explicitly requested full run with no files deferred in any ledger dimension. Null until then. |
| `runs` | `{ [runId]: run }` | Every run some entry still references; a run no entry references is dropped on write. See *Runs*. |
| `entries` | `{ [path]: { [dim]: entry } }` | Repo-relative POSIX path → dimension → its coverage. See *Entries*. A path with no dimension left is dropped. |

## Runs

Keyed by the run id (`YYYYMMDDTHHMMSS-<7-char commit>` or `-nogit`, `makeRunId`; the same id as run.json's `runId`).

| Field | Meaning |
|---|---|
| `date` | UTC date of the run, `YYYY-MM-DD`. |
| `commit` | `HEAD` sha the run audited; null outside git or before the repo's first commit. |
| `dirty` | The audited directory had tracked edits outside `audits/` when the run started. A dirty run is no baseline: `scope.mjs` cannot tell what changed since it. |
| `snapshot` | Only when `commit` is null: `{ [path]: version }` of every captured file; outside git, the baseline `scope.mjs` diffs against in place of `git diff`. |

## Entries

| Field | Meaning |
|---|---|
| `v` | Content version of the file when it was audited: its git blob sha in a git work tree, else the sha1 hex of its bytes (`contentVersions`). A file that cannot be read gets no version: it stays in scope and is never recorded as read. |
| `tier` | `quick` \| `deep`. |
| `date` | The run's date. |
| `run` | The run id; a key of `runs`. |
| `tpl` | `templateHash` of `skills/audit/references/dimensions.md` for this dimension: sha256 of the *Severity rubric* section plus the dimension's own section, with CRLF read as LF, so a checkout's line endings do not change it. Editing either section makes same-version reviews stale. |
| `kind` | `read` means at least half the captured lines were read (`READ_THRESHOLD`). `listed` means dispatched but below threshold. Only a non-hit of the grep dimension `db` can reuse listed coverage. |

## Validity

`isValid` checks that `v` matches the current version, `tpl` matches the rubric and `tier` is at least as deep as requested.
A deep delta run uses these rules in order.

1. A planned doc outside `current` or over its prose budget is *changed* regardless of its entry.
2. Missing and `listed` entries are *unread*, even after a content change. For `db`, the one grep dimension, a current non-hit
   with a `listed` entry follows the same checks as a `read` entry.
3. A different version is *changed*. At the same version, a different template or shallower tier is *stale*.
4. In `db`, `runtime`, `tests`, `docs` and `bugs`, valid coverage goes to *dependents* when an import, tested file or documented target changed since the
   entry's run. If that baseline is unknown (dirty run, missing snapshot or unreachable commit), any edge into the repo qualifies. Every other valid file is
   sampled or skipped, in `architecture`, `fe-be` and `security` whatever changed around it: the changed file's own review covers what they look for.

A full deep run starts with every file *unread* in path order. Both modes cap each dimension at nine 4,000-line shards, charging only grep hits in `db`. A docs
file is charged by size, 52 bytes to a line, never less than its lines. *Deferred* paths remain in scope and retain their old entries and dates. They get no
new entries, even on incidental reads.

A qualifying read can update any other in-scope file. Below threshold, dispatched *unread*, *dependents* and *sample* files get `listed`.
An *unread* or *sample* file with a still-valid `read` keeps that review and its date, even on full runs. *Changed* and *stale* files below threshold keep
their old entries, except `db` grep non-hits and files over 8,000 lines. These get `listed` so a huge file that cannot reach threshold rotates behind older
backfill.
Files edited mid-run and dimensions without a ledger (`dependencies` never keeps one) get no new entries.

`readLedger` returns one of `{ ledger }`, `{ missing: true }` (no file), or `{ unusable: <cause> }` where the cause is exactly one of `merge-conflict
markers`, `invalid JSON` (also any JSON that is not an object), `unknown schema version <n>`, `scope differs`. A missing or unusable ledger makes every
dimension that keeps one run full, with reason `no coverage ledger`, `coverage ledger unreadable: <cause>` or `coverage ledger scope differs` (run.json
`mode`); the run then writes a fresh ledger over it. Never hand-repair a ledger.

Every write goes through `writeAuditsFile` (`audits-write.mjs`), the rule every write under `audits/` shares. It refuses an `audits` folder or a
`coverage.json` that is a symlink: the audited checkout is untrusted, git stores symlinks, and following one would overwrite a file outside the repo.
`record.mjs`, `evidence.mjs` and `seed-ledger.mjs` reach it through `writeLedgerFile` (`ledger.mjs`). The two that write a merged ledger, `merge-ledger.mjs`
and `reconcile-land.mjs`, call it directly, so a guard put in `writeLedgerFile` does not cover them.

`merge-ledger.mjs` writes only after both sides parse as JSON and share a `scope`, no run id is carried by two different records, and no report was changed on
both sides beyond its record's `state`, `reportPath` and `priorReport` (`sameRun` in `merge-rules.mjs`); each of these refuses with nothing written. What
`reconcile-land.mjs` checks first is in [run-json.md](run-json.md#reconcile).

On a deep run with evidence, `evidence.mjs` writes the ledger in place of `record.mjs` (`finalizeRun`). It saves the serialized ledger in the run's journal
first, and what it writes is always those saved bytes: in the run itself, in a re-run of `record.mjs` that resumes it, and after the run in
`evidence.mjs recover-ledger`, which finishes a write that failed. The last two write only while `audits/coverage.json` still holds the ledger the run started
from. So a change to the format or to `serializeLedger` does not reach a ledger that already waits in a journal.

## Writing

- **Folding a run in** (`applyRun` in `record.mjs`): each new entry replaces the old one for its (file, dimension), except that a `quick` entry never replaces
  a `deep` one that is still valid at the same version and template. Entries of a dimension that keeps a ledger are pruned to the files in its scope this run.
- **Merging two ledgers** (`mergeLedgers` in `merge-rules.mjs`): per (file, dimension), the entry whose `v` matches the merged tree wins, then the deeper
  tier, then the later run date, then the larger run id; `runs` are unioned and unreferenced ones dropped; `lastFull` is the later of the two.
- **Bytes** (`serializeLedger`): keys sorted at every depth, one line per `runs` id and per `entries` path, trailing newline — so a git diff or merge stays
  per file.

<!-- docs-sync:
  sources:
    - skills/audit/ledger.mjs
    - skills/audit/template-section.mjs
    - skills/audit/record.mjs
    - skills/audit/evidence.mjs
    - skills/audit/scope.mjs
    - skills/audit/scope-plan.mjs
    - skills/audit/seed-ledger.mjs
    - skills/audit/merge-ledger.mjs
    - skills/audit/merge-rules.mjs
    - skills/audit/reconcile-land.mjs
  kind: subsystem
  verified: 117a3ee60fa68d65bc2a86bdd4c73a088e4b945f
-->
