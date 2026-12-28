# How `scope.mjs` picks and defers files

Reached from SKILL.md step 2 only when you must explain why a file was picked or deferred: `scope.mjs` computes all of this.

For deep ledger dimensions, classify each delta file by the first matching rule. The final lists are disjoint and sorted by path.

| Bucket | Rule |
|---|---|
| `changed` | A planned doc is not `current` or exceeds its prose budget, regardless of coverage. |
| `unread` | No entry, or only `listed` at any version, rubric or tier. |
| `changed` | The file's version differs from the reviewed version. |
| `stale` | Same version, different rubric hash or shallower tier. |
| `dependents` | Only `db`, `runtime`, `tests`, `docs` and `bugs`. Valid review, but an import, tested file or documented target changed. With an unknown baseline, any edge into the repo qualifies. |
| `sample` | Selected from the remaining valid reviews, including files with no edges and no baseline. |
| `skipped` | Remaining valid reviews outside the sample. |
| `deferred` | A file from changed, dependents, unread or stale that did not fit. Keep its old entry and date. |

For `architecture`, `fe-be` and `security`, `dependents` is always empty and such a file goes to the sample pool: a changed import does not move the
importer's place in the architecture, its side of the client/server contract or its own security, and the changed file is reviewed itself.

For `db`, `runtime` and `security`, treat a `listed` entry as a read when the file is a non-hit this run. Non-hits cost zero and never defer.
Dispatched non-hits ride in shard 1. Non-hits in the sample pool still count toward its line target.

A full ledger dimension starts with every file `unread` in path order. The same cap applies. Repeating `full` reads the same first files again.
Use `full` once, then plain deep runs to catch up. Delta picks within each priority bucket use oldest entry date first (missing first), then path.

`budget.mjs` caps each dimension at nine shards of 4,000 lines (36,000 total). Charge the smaller of captured lines and 4,000 per file.
A `docs` file is charged by size, 52 bytes to a line and never less than its lines; every line count below means charged lines there.
Stop each pass at the first file that would exceed its limit. Never jump ahead to a smaller file within a pass.

1. Take `changed` then `dependents` up to 30,000 lines if backfill waits, otherwise 36,000.
2. Take `unread` then `stale` up to 36,000 total.
3. Return unused space to pending files from pass 1 in order. Defer remaining pending files from all three passes.
4. Sample the remaining valid pool, listed first then oldest date and path, through the file reaching 15% of pool lines, within the ceiling.

Pack in path order. A file over 4,000 lines gets its own shard, counting only hits for grep dimensions. If packing needs a tenth shard,
return files in reverse pick order until nine suffice. Returned samples go to `skipped` and all other returns to `deferred`.
The reserve protects lines, not shard slots. Nine large changes can crowd out backfill even below the line limit. Repeatedly listed huge files
can also delay stale reviews indefinitely because unread files take priority.
