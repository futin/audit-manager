# coverage.json — schema 1

The coverage ledger, one per audited repo (or package) at `audits/coverage.json`. It records, per file and dimension, the content version an auditor last
read, at which tier, in which run and against which template, so the next deep run re-reads only what changed. `skills/audit/ledger.mjs` holds the shared
pieces (`readLedger`, `isValid`, `templateHash`, `serializeLedger`); `record.mjs` writes it at the end of a run (SKILL.md §6), `scope.mjs` reads it at the
start of the next (§2), `seed-ledger.mjs` can seed a first one and `merge-ledger.mjs` merges two after a git merge (stopped on conflicts, or already a merge
commit; `reconcile-land.mjs` does the same for a landing run). The board never reads it.

A field the skill needs and this page lacks is added here first, then to the code — never improvised in one place.

## Top level

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | Schema version (`SCHEMA` in `ledger.mjs`). Any other value makes the ledger unusable. |
| `scope` | string | Path of the audited package relative to the repo root, `.` for the whole repo. A ledger whose `scope` differs from the run's is unusable. |
| `lastFull` | `YYYY-MM-DD` \| null | Date of the last run that audited every dimension in full (`record.mjs` moves it only on a `full` run); null until one has. |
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
| `v` | Content version of the file when it was audited: its git blob sha in a git work tree, else the sha1 hex of its bytes (`contentVersions`). |
| `tier` | `quick` \| `deep`. |
| `date` | The run's date. |
| `run` | The run id; a key of `runs`. |
| `tpl` | `templateHash` of `skills/audit/references/dimensions.md` for this dimension: sha256 of the *Severity rubric* section plus the dimension's own section. Editing either invalidates every entry of that dimension. |
| `kind` | `read` — an auditor read at least half the file's captured lines (`READ_THRESHOLD` in `reads.mjs`), wherever it sat in scope; `listed` — it was dispatched to an auditor that read less of it. A *changed* file that is not read gets no entry, except a non-hit file of a grep dimension (`db`, `runtime`, `security`), which is `listed`. A file edited after the run captured it, and every file of a dimension that keeps no ledger (census unavailable), gets nothing. |

## Validity

An entry is **valid** for a run — the file needs no re-read on its own account — when all three hold (`isValid`):

- `v` equals the file's current content version;
- `tpl` equals the dimension's current template hash;
- `tier` is the run's tier or deeper (`deep` satisfies `quick`, never the reverse).

A file with no valid entry is *changed*. In the `docs` dimension, so is a doc the docs-sync plan lists that is not `current` or is over its prose-line budget,
whatever its entry says. A file with a valid entry is a *dependent* when something it imports, tests or documents changed since its entry's run, else it
goes to the *sample* or is
*skipped* (`scope.mjs`). When the entry's run gives no baseline (unknown run, dirty, no commit or snapshot), a file
with any edges is treated as *changed*.

`readLedger` returns one of `{ ledger }`, `{ missing: true }` (no file), or `{ unusable: <cause> }` where the cause is exactly one of `merge-conflict
markers`, `invalid JSON` (also any JSON that is not an object), `unknown schema version <n>`, `scope differs`. A missing or unusable ledger makes every
dimension run full, with reason `no coverage ledger`, `coverage ledger unreadable: <cause>` or `coverage ledger scope differs` (run.json `mode`); the run
then writes a fresh ledger over it. Never hand-repair a ledger.

Every write goes through `writeLedgerFile` (`record.mjs`, `seed-ledger.mjs`), which refuses an `audits` folder or `coverage.json` that is a symlink: the
audited checkout is untrusted, git stores symlinks, and following one would overwrite a file outside the repo. It is built on `writeAuditsFile`
(`audits-write.mjs`), the rule every write under `audits/` shares; `merge-ledger.mjs` writes its merged ledger through that too, and only after both
sides parse as JSON, share a `scope` and no run id is carried by two different records (each refuses with nothing written).

## Writing

- **Folding a run in** (`applyRun` in `record.mjs`): each new entry replaces the old one for its (file, dimension), except that a `quick` entry never replaces
  a `deep` one that is still valid at the same version and template. Entries of a dimension that keeps a ledger are pruned to the files in its scope this run.
- **Merging two ledgers** (`merge-ledger.mjs`): per (file, dimension), the entry whose `v` matches the merged tree wins, then the deeper tier, then the later
  run date, then the larger run id; `runs` are unioned and unreferenced ones dropped; `lastFull` is the later of the two.
- **Bytes** (`serializeLedger`): keys sorted at every depth, one line per `runs` id and per `entries` path, trailing newline — so a git diff or merge stays
  per file.

<!-- docs-sync:
  sources:
    - skills/audit/ledger.mjs
    - skills/audit/record.mjs
    - skills/audit/scope.mjs
    - skills/audit/seed-ledger.mjs
    - skills/audit/merge-ledger.mjs
  kind: subsystem
  verified: 84036a8bd295abe307e6c256df00614b002cceab
-->
