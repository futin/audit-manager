# `/audit deep paired` — one auditor for two dimensions that read the same files — Design

**Status:** draft, 2026-12-26, written while grooming issue #360. Nobody but the author has approved it: every choice below is the author's call unless it is
marked *(from the issue)*.

## Why

Three deep runs of 2026-12-23 read the same lines 2.46, 2.21 and 1.81 times over *(from the issue)*. Much of that is by design: `architecture`, `fe-be` and
`bugs` each get their own auditor per shard, and their shard lists are often the same files. Every auditor pays for its own copy. If one auditor reads the files
once and judges them against both rubrics, the run reads less. What nobody knows is whether it finds as much.

Planned lines, computed with the rule in *Which shards pair* over the real censuses of three repos, `delta` against each repo's committed ledger:

| Repo | Mode | Auditors | Planned lines | Largest pair |
|---|---|---|---|---|
| audit-manager | full | 41 → 32 | 213,344 → 179,834 (-15.7%) | 3,970 |
| lookout | full | 26 → 22 | 116,497 → 102,845 (-11.7%) | 3,953 |
| backlog-manager | full | 57 → 48 | 441,331 → 406,488 (-7.9%) | 4,000 |
| audit-manager | delta | 38 → 30 | 202,168 → 171,876 (-15.0%) | 4,311 |
| lookout | delta | 22 → 19 | 88,101 → 79,617 (-9.6%) | 3,994 |
| backlog-manager | delta | 57 → 50 | 415,554 → 388,781 (-6.4%) | 3,983 |

These are listed lines, not tokens. The token saving is unknown until the comparison run below.

## Goals

1. A deep run started with `paired` sends one auditor for two shards that list nearly the same files, and gets one finding block per dimension back. 2.
Everything keyed by dimension and shard (findings blocks, resume, spans, attempts, ledger, reconcile, the board's coverage page) credits both dimensions. 3. A
run without `paired` behaves as it does today: same dispatch files, same prints, same evidence package. 4. The two kinds of run can be compared: the run record
and the report say which one it was.

## Non-goals

- Making `paired` the default. That waits for the comparison run.
- More than two dimensions per auditor.
- Pairing the grep dimensions (`db`, `runtime`, `security`), `tests` or `docs`: their file list does not bound what they read, or their input differs.
- A pairing choice in `/improve` or in the board's Run dialog. An `/improve` round audits one dimension, so it has nothing to pair.
- Any change to `skills/audit/references/dimensions.md`. Its text is hashed into every ledger entry, so an edit would make all repos' coverage stale.

**It has failed if** a paired run reports a file as read for a dimension that never judged it, or if turning the option off does not restore today's behaviour.

## Approaches

- **A. Pair existing shards at dispatch (picked).** The planner is untouched. After it has written the per-shard dispatch files, `dispatch.mjs` compares the
  shard lists, and where two are near-equal writes a small extra file that sends one auditor to both dispatch files. Every key stays as it is, so resume, ledger
  and reconcile keep working per dimension. It saves less than a planner built for sharing, because shards that overlap by half stay apart.
- **B. The planner builds shared shards** (files both dimensions want, then the rest). Saves more in theory. Simulated, it gave a dimension 10 shards, over
  `MAX_SHARDS` 9, and it changes what plan facts, `next-plan.mjs` and the board mean by a shard.
- **C. One merged dispatch file in place of the two.** Simple for the auditor, but it breaks resume by block, the kept-file rule and the stored digests, and a
  pair that half fails has no single file to send again.

Two smaller forks. *Identical lists only* pairs 4 of 8 `architecture`+`bugs` shards on audit-manager in delta mode, 1 of 3 on lookout and 1 of 9 on
backlog-manager, too little to be worth building. *A fixed pair* `architecture`+`bugs` is wrong for backlog-manager, where `architecture`+`fe-be` overlap most;
the issue already asks to decide from the resolved lists.

## Which shards pair

A pure function over `scope.json`, in its own module. `scope.json` is written once per run, so a resumed run computes the same pairs.

- Eligible: every shard of `architecture`, `fe-be` and `bugs` whose `shards` is not null, on the deep tier. Two shards of one dimension never pair.
- Two shards may pair when their lists hold the same files, or when the lines they share are at least 80% of the lines of both together and both together are at
  most 4,400 lines (1.1 × `SHARD_TARGET_LINES`). Lines come from `scope.json` `lines`. Empty lists never pair.
- Choose greedily: highest shared ratio first, then most shared lines, then dimension order, then shard number. Each shard is in at most one pair.

On the quick tier, or when nothing pairs, the run says so in one line and goes on as usual.

## What the auditor gets

The two dispatch files stay byte for byte what they are today. For each pair `dispatch.mjs` also writes `pair-<keyA>+<keyB>.md`, where a key is the dispatch
file's own `<dim>` or `<dim>-<k>of<m>` and A comes first in dimension order. It says:

- the repo, the tier, and the two dimensions with their shards;
- read these two dispatch files in full first, then each source file once, judging it against both rubrics;
- the files that are on one list only, by name: they are judged for that dimension only;
- when the two lists tag a file differently, the stronger tag (`[changed]`, `[dependents]`, `[backfill]`, `[sample]`) sets its place in the order;
- a defect that both rubrics cover goes in both blocks, as two auditors would report it, so scores stay comparable; the merge step already joins them;
- the reading budget: the lines of the two lists together, but never under the usual 4,000 (a pair of small shards still needs room for callers) and never over
  4,400 (one huge file must not become a huge budget); the limit of about 30 messages stays;
- the reply: exactly two blocks, each opening with its header line `### <dim>` or `### <dim> · shard <k>/<m>`, each obeying the output contract of its own
  dispatch file by itself, so 15 lines per dimension or `No findings.`, and nothing before, between or after them.

`agents/auditor.md` gains one rule for this: a pair file may name two dispatch files, both may be read although they are outside the repo, and the pair file's
budget and reply shape win over theirs. The orchestrator's prose goes to a new `references/pairs.md`, because `SKILL.md` is about 2,000 characters under its
size limit.

## Sending and resuming

A run sends the pair file when `findings-raw.md` holds neither block. When it holds one, the other dispatch file goes out alone, as today. Under `serial` a pair
takes its first dimension's place in the order. `paired` is stored in `manifest.json` like `serial`: not part of what identifies a resumable run, and set again
from the new invocation on a resume. Resumed without the word, `dispatch.mjs` names no pairs and what is left goes out one dimension at a time.

When a pair's reply cannot be taken apart (exit 3 below), each key it names is sent alone, once, in the same run. The pair is not sent a second time in that
run, and nobody writes the block by hand: `SKILL.md` allows a hand-written block when `checkpoint.mjs` finds no transcript or no reply (exit 1), and that stays
the only case.

## Taking the reply apart

`checkpoint.mjs` accepts `--dim <keyA>+<keyB>`. It splits the reply at the two exact header lines.

| Reply | Written | Exit |
|---|---|---|
| Both headers once, each with a body | two ordinary blocks, one spans file per dimension, one attempt with both halves accepted | 0 |
| One header missing, repeated, or with an empty body | the good block with its spans, one attempt with that half accepted and the partner's not | 3, naming the key to send alone |
| No usable header | no block, no spans, one attempt with neither half accepted | 3, naming both |

A guess is never made about which dimension an unheaded line belongs to. Text before the first header goes to stderr, not into a block, so it is not lost
silently.

The attempt always names both dimensions, also when one half failed. Otherwise nothing would later know that this auditor was told to read some files for the
partner only, and the good dimension would get credit for them.

## Which dimension gets credit for a read

One rule, on this machine and in the board's server: **a paired agent's read of a file counts for a dimension unless the file is only on the partner's list.** A
file on neither list (a caller it followed) counts for both, as a stray read does for a single auditor today. Without this rule the ledger would mark a file as
covered by a dimension that was told not to judge it.

`checkpoint.mjs` applies it when it writes the two spans files, from the lists in `scope.json`, so `record.mjs` and the ledger need no change. The server
applies it from the assignments it already stores.

## Evidence and the board

One transcript is one agent, so its tokens and its reads are stored once. `agents` gains three nullable columns for the second dimension: `pair_dim`, `pair_k`
and `pair_accepted`. `dim`, `k` and `accepted` keep the first; when only one half was accepted, that half is the first. Two rows for one transcript would count
every shared line as read twice, which hides the saving this is meant to show.

- `SCHEMA_VERSION` goes to 4 with a migration that adds the three columns at the end of the table. The first migration's table statements are frozen first, as
  the file's own comment demands.
- The columns are *optional*: a row where they are null is written without them and hashed without them. So `BATCH_SHAPE` stays 1, every stored digest and every
  waiting package stays valid, and the package of an unpaired run is the same bytes as today. Only a paired run needs a board that knows the columns; an older
  one rejects that package, keeps it, and takes it when moved back after an update.
- The server treats a paired agent as filling two shards, each with its own accepted flag. Its reads count in each dimension's rows under the rule above, and
  once in the totals. For the repeat figures it is a reader of its own, so its one read is not a repeat across dimensions.
- The coverage page shows the agent on both shard cards, each naming the other shard, with its tokens marked as shared. The agent filter lists it once. No mock
  shows this, so `docs/design/mockups/00-mock-audit.md` gets a row for it; the boards themselves stay.

The run record says what happened, not what was asked for: `run.json` gains `paired`, the number of auditors that filled two dimensions' shards, left out when
there were none. The report's tier line then reads `deep · 8 paired auditors`. A run started with `paired` where nothing paired is recorded as an ordinary run.
`seed-ledger.mjs`, which reads old transcripts, skips a pair's.

## Is it as good? The comparison run

By hand, after the merge, and only when the owner decides to spend the tokens. Two clones of one commit, each with its own `AM_HOME`, so neither run sees the
other's report as its prior: `/audit deep full architecture,fe-be,bugs` in one, the same with `paired` in the other. Compare findings per dimension and
severity, how many the skeptics refuted, reconcile counts, and tokens. One run of each is weak evidence, since two unpaired runs differ too; a clear loss
settles it, a tie calls for a second round. The default changes only on that.

## Left to the builder

Names inside modules, the wording of the pair file and of the one-line notices, how the card marks shared tokens within the existing look, and the order of
work.
