# When the census is unavailable

Reached from SKILL.md step 1 when `census.mjs` exits non-zero or its stdout does not parse, and from step 3 when a deep dimension's `shards` is null.

**Script failure** (non-zero exit, or stdout that will not parse as JSON): don't retry twice
and don't invent numbers. Dispatch **one** `Explore` agent to approximate the census — file
count, biggest files, FE/BE dirs, DB signals, test files and runners, docs, entry points —
run the pipeline off its answer and stamp the header `census unavailable — figures approximated`. Write its answer to `$STATE/census.json` as one
JSON object using the section names of SKILL.md step 1's table where it can, plus `"stamps": ["census unavailable — figures approximated"]` — the stamp list is where
`runjson.mjs` reads header stamps from — and **no** `scope` or `loc` key: without the census's per-dimension scope lists, `scope.mjs` (step 2) marks
every dimension `census unavailable for <dim>`, so they dispatch by directory as below, score on severity alone (no Minor term), and write no ledger.

**Deep tier, by directory** (a dimension whose `shards` is null: `census unavailable for <dim>`). The census emits no file list for it, so where a
deep rule says "every file under X" or "every file the census counted", hand over the census-named **directories** instead of
paths, plus this line: "Enumerate these yourself with Glob, skipping the census's own skip set
— `.git`, `node_modules`, `.next`, `.venv`, lockfiles and binary assets anywhere; a folder named `dist`,
`build`, `coverage`, `target` or `vendor` only when it stands directly beside a manifest (`package.json`,
`go.mod`, …) or git tracks no file in it — and treat that enumeration as your file list." Name whatever it
still excludes in *Not covered*. Shard a large scope — ~150 paths per agent when you hold
paths, else a split of the directory set — same dimension and template plus `Shard <k> of <m>`,
so the template's "treat your shard as complete" rule lands. All shards ride the one batch (under `serial`, one at a time).
Save the whole splice in `$STATE/lists/<dim>.txt` or one `$STATE/lists/<dim>-<k>of<m>.txt` per shard. Complete all `m` lists before running
`dispatch.mjs`. Each numbered list gives a matching `dispatch-<dim>-<k>of<m>.md` with the shard line in its frame.

**Size directory shards by source volume, not by directory count**. Measure each census-named
directory once (`git -C <repo> ls-files -- <dir> | xargs wc -c`, skip set excluded, tests
excluded for every dimension but `tests`) and pack directories into shards of roughly
**500 KB of source** each — a soft target, at most 6 shards per dimension, still inside the
20-agent wave cap. A shard's cost grows with the square of its context, because every tool
turn replays everything it has read: in the 2026-10-24 deep runs the 15 shards that ran 35+
tool turns spent 52% of all subagent context (44.5M of 85.7M) and peaked near 200k, so two
half-size shards cost less than one big one even after the second preamble (~17k) and the
extra hand-back turn here. The 500 KB figure is a first calibration for directory shards. Check it against the next deep run's tool-turn counts.
At about 0.5 tokens per byte, 500 KB is far past any one auditor's reading budget, so an auditor reads a directory shard only up to that budget.
Ledger shards use `SHARD_TARGET_LINES` in `budget.mjs` to match the auditor's reading budget: 4,000 lines (`agents/auditor.md` rule 7). The 2026-12-17
deep run measured about 28 tokens per line read on tests shards (22–24 elsewhere), so 6,000 lines meant ~170k of reading and a 206k peak; 4,000 lines
projects to ~131k for tests. `MAX_SHARDS` (nine) keeps the per-dimension ceiling at 36,000 lines: smaller shards, not less reading.
