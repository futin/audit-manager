# Auditor agent — batched reads, a reading budget, and run numbers that show the effect

Date: 2026-12-17. Status: draft, awaiting approval. No UI: nothing in `docs/design/mockups/` changes.

## Intent

A deep audit spends almost all of its tokens replaying context, not reading code. Measured on the last deep runs (2026-12-10 to 12-15, from each run's
record and its auditors' transcripts):

- 93% of auditor turns carry one tool call (backlog-manager 2026-12-15: 1,318 tool calls over 1,220 API messages, 1.08 per message). Each call adds about
  2.7k tokens, and every later turn replays everything read so far.
- In that run 101.5M of the auditors' 106.4M input tokens were cache reads. The 36 auditors together saw about 53k distinct source lines of 280k.
- 11 of 122 auditors over four runs reached the context limit and compacted mid-audit (5 of 36 in the run above). A compacted auditor writes its findings
  from a summary of code it no longer holds. `bugs` auditors peak at a median 205k tokens.
- Auditors grep, then read 30–70-line slices with `sed -n`. A file counts as `read` only at half its lines (`READ_THRESHOLD` in `skills/audit/reads.mjs`),
  so most dispatched files earn no coverage: architecture on backlog-manager read 29 of 516 dispatched files.

Auditors run as the built-in `Explore` agent (`skills/audit/SKILL.md` §3). The harness describes that agent as one that "reads excerpts rather than
whole files" and "doesn't review or audit", which is the behaviour the transcripts show. The audit asks it to do the opposite.

The user wants deep audits to cost less and to read more per token. This spec changes how an auditor reads: its own agent, told to batch reads, read
files whole, and report before its context fills. It also records three numbers per run so the next deep run shows whether the change worked, without
mining transcripts by hand again. `docs/superpowers/specs/2026-12-14-provisional-score-design.md` named "auditors read more" as a separate project; this
is its first step.

## Goals

- Auditors run as an agent this plugin ships, whose prompt carries the reading rules below.
- An auditor reads several files per turn and reads the files it reviews whole, in the order the ledger tagged them (a grep dimension reviews its hit
  files, not every listed file).
- An auditor stops reading and replies before its context fills, so no auditor compacts.
- Each run record says how many tool calls its auditors made, how large their context got, and how many compacted.
- Read coverage keeps its one crediting path (`reads.mjs`, `checkpoint.mjs --spans`, `record.mjs`). One rule in it tightens: a `Read` is credited by the
  lines its result shows, not by the lines the call asked for (section 5).

## Non-goals

- Shard sizing, and splitting "changed since last read" from "never read" in `skills/audit/scope.mjs`. That is the next spec; the budget below is what makes
  it measurable.
- Scoring, `/improve` round shape, the Measure flow's backlog offer, the driver's `git fetch`.
- The skeptic pass and the census-approximation agent (SKILL.md §1's script-failure fallback). Both stay `Explore`; skeptics cost 0.2–0.7M tokens per
  run.
- A board view of the new numbers. They are in the record for a person or a later spec to read.
- Code Mode (`REPL`) and a cheaper model for auditors. Both are later trials; this agent is where either would be switched on.

## Anti-goals

- **No edit to `skills/audit/references/dimensions.md`.** `templateHash` in `skills/audit/ledger.mjs` hashes each dimension's section and the severity
  rubric into every coverage entry, so one changed sentence there invalidates that dimension's whole ledger in every audited repo.
  `skills/audit/test/skill-doc.test.mjs` pins the file's hash for the same reason. The reading rules change how an auditor reads, not what it looks for, so
  they live in the agent's prompt and in SKILL.md.
- **No hard turn limit on the agent** (a `maxTurns`-style frontmatter key, if the harness has one). An auditor stopped by the harness returns no reply,
  `checkpoint.mjs` exits non-zero, and its files earn no coverage. The budget is a rule the auditor follows, checked afterwards by the run numbers.
- **No output contract in the agent's prompt.** Each dimension template ends with its own; SKILL.md §3 already forbids a rival one.
- A file the auditor's tools touched but the model did not see must never count as read. This rules out any helper that reads on the auditor's behalf and
  returns a digest.

## Constraints

- A plugin's agents are every `*.md` in the plugin root's `agents/` folder, addressed as `<plugin>:<name>`; no entry in `.claude-plugin/plugin.json` is
  needed (backlog-manager's `agents/backlog-reviewer.md` records how that was verified). The agent exists for a running Claude Code only after the change
  is pushed, `pnpm run plugin:sync` has reinstalled the plugin, and Claude Code has restarted.
- An install is a sparse checkout, and its paths are **not** taken from `PUBLISHED_PATHS` in `bin/plugin-sync.js`. They are declared per machine: by
  `claude plugin marketplace add --sparse …` (`README.md` §Install) or in user settings under
  `extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths`; `~/.claude/plugins/known_marketplaces.json` is a cache of that. `plugin-sync.js`
  only runs `marketplace update`, `uninstall`, `install`; `PUBLISHED_PATHS` feeds its digest, its dirty-tree check and its post-install comparison. On this
  machine the declaration is `[".claude-plugin", "skills"]`: it lacks `docs` already, and would lack `agents`. Until a machine's declaration names
  `agents`, the agent is never installed there and every audit falls back to `Explore`.
- A plugin agent starts with the user's and the project's CLAUDE.md in its context; `Explore` starts without them (measured on this machine: 0 of 40
  recent `Explore` agents carried CLAUDE.md, 40 of 40 backlog-manager plugin agents did). This user's global CLAUDE.md says to read narrowly with
  `grep`/`sed -n` first, the opposite of the rules below, and an audited repo's CLAUDE.md would become auditor instructions beside the conventions brief
  the dispatch already carries.
- `$STATE` lives under `${AM_HOME:-~/.audit-manager}/audit-state/` (SKILL.md §0), outside the audited repo. So do the files the harness saves an over-long tool
  result to, which `reads.mjs` credits once the agent reads them back.
- `validateRun` (`skills/audit/run-schema.mjs`) requires every key in `USAGE_KEYS` on `cost.auditors` and `cost.skeptics`. Records written before this
  change lack the new keys and must stay valid.
- `docs/subsystems/run-json.md` is the record's contract: a new field is added there first, then to the code.
- Scripts under `skills/` stay zero-dependency Node ESM.
- A Bash result is capped near 30k characters (largest seen in auditor transcripts: 29,380; 15 spilled to a file), while `Read` results ran to 73k
  characters and several `Read` calls fit in one message. Batching therefore means several `Read` calls per message, not one large Bash call.
- A `Read` returns up to 25,000 tokens, with or without a `limit`, not a fixed line count. For a larger file the harness does one of two things, by its
  own tool description: it refuses with an error that offers `offset`/`limit` or `allow_large: true`, or it returns only the file's first page without an
  error. A no-limit `Read` can also return more than 2,000 lines (seen: 2,549). `reads.mjs` credits by the request, not the result: a successful `Read`
  earns lines `offset` to `offset + limit − 1`, with `limit` defaulting to 2,000 (`WHOLE_READ_CAP`), capped at the file's line count; an errored one
  earns nothing. So a first-page result over-credits today, and a full read past 2,000 lines under-credits. The dispatch list carries no file sizes, so
  an auditor learns a file is too large only from the result.

## Approaches

- **A. A dedicated auditor agent (picked).** `agents/auditor.md` in the plugin, with the reading rules in its own prompt; SKILL.md §3 dispatches it and
  falls back to `Explore`. One new file and a dispatch change. The rules sit in a stable prompt and replace `Explore`'s excerpt-reading instructions
  instead of arguing with them. backlog-manager already ships agents this way.
- **B. Rule text in each dispatch file, auditors stay `Explore`.** Smallest change, but the rules would contradict what `Explore` is told about itself, so
  whether auditors follow them is uncertain, and the text is paid for in every dispatch.
- **C. A `read-batch.mjs` helper called through Bash, keeping its own read log.** The Bash output cap limits one call to about 7k tokens of code, less
  than one `Read`, and the log would be a second way to credit reads beside `reads.mjs`.

The user picked A on 2026-12-17, and chose to include the run numbers.

## Design

### 1. The agent: `agents/auditor.md`

Frontmatter: `name: auditor`, a one-line `description` saying it is dispatched by `/audit` with a dispatch file and is not for general use,
`tools: Read, Grep, Glob, Bash`, and `omitClaudeMd: true`. No `model` key: the auditor inherits the session's model, as `Explore` does today, so a board
launch's model choice still applies. The agent is addressed as `audit-manager:auditor`.

`omitClaudeMd: true` keeps today's behaviour: an auditor gets the repo's conventions from the dispatch's conventions brief, not from CLAUDE.md. *(My
call, after the builder check.)* The key is used by this machine's `~/.claude/agents/doc-reviewer.md`, a user agent; whether a plugin agent honours it is
not verified. The builder verifies it on a dispatched `audit-manager:auditor` (its first turn carries no CLAUDE.md text). If it is not honoured, the
prompt instead opens by saying that any CLAUDE.md it was given is not its instructions — the dispatch file and these rules are — and the PR's
Verification section says which of the two shipped.

The body is addressed to the auditor and states these rules. Their wording is the builder's; their content and numbers are fixed here.

1. **Read-only.** No writes of any kind, in or outside the repo; Bash is for reading and searching only.
2. **Stay inside the repo named in the dispatch frame.** No network, and nothing outside that path except two things: the dispatch file it was told to
   read, and a file the harness names when it saves an over-long tool result. *(My call.)*
3. **The dispatch file is the task.** Read it in full first and obey its output contract; these rules govern only how to read.
4. **Sizes first, then batch.** The first tool message includes one Bash `wc -l` over the files it will review (the listed files; for a grep dimension,
   the hit files once known), so the auditor knows every file's line count. After that, every message that reads or searches carries several
   independent tool calls — the next 3 to 6 files as separate `Read` calls, or several greps — never one small call per turn. One message reads at most
   about 2,000 lines in total: fewer files when they are long, and a file or window near 1,000 lines with at most one companion. A batch never reads past
   what is left of the budget (rule 7).
5. **Whole files.** A file the auditor reviews is read whole. Up to 1,000 lines: one `Read` with no `limit`. Longer: consecutive `offset`/`limit` windows of at
   most 1,000 lines from line 1. After every `Read`, compare the last line number shown with the file's count from `wc -l`: when it is lower, the next window
   starts at the line after it. A `Read` or window that is refused for size is halved and retried. Never `allow_large`. A grep hit followed by a short slice is
   a search, not a review, and leaves the file uncovered. Finishing a file beats sampling many.
6. **Order.** Known findings first, as the template says; then the files tagged `[changed]`, then `[dependents]`, then `[sample]`, each group in list
   order. On the quick tier and for an untagged list: list order.
7. **Budget.** Stop reading and write the reply at whichever comes first: about 30 messages that carry tool calls, or about 6,000 lines of file content
   read with `Read` (grep output does not count). Where the dispatch says to read every file, the budget still applies: files not reached are picked up
   by a later run, and that is expected. On the quick tier, which samples by its template's rule and has no ledger, the budget is simply where reading
   stops.
8. **Shell hygiene.** Quote every glob and `--include` pattern (the shell is zsh, where an unmatched bare glob is an error).

**The dispatch says which files; these rules say how.** *(My call.)* A grep dimension (`db`, `runtime`, `security`) keeps its template's rule: grep, read
every hit, and a listed file the grep does not hit needs no read. Rules 5 and 6 then apply to the hit files: read whole, changed hits first. No budget is
spent on non-hit files.

The window is 1,000 lines because 2,000 lines at 15 tokens a line is 30k tokens, over `Read`'s 25,000; 1,000 leaves room for dense files. The
per-message cap of about 2,000 lines keeps one batch near 30k tokens (50k at worst, two windows at `Read`'s cap), so an auditor at its budget cannot jump
from about 120k to the compaction point in one message; six uncapped whole-file reads could add 150k.

The budget's arithmetic, so it can be recalibrated: 6,000 lines at about 15 tokens a line (measured on whole-file reads) is 90k tokens; the first turn
(17.6k for `Explore`, about 7k for an agent without CLAUDE.md), the dispatch file and 30 messages of calls and reasoning bring the peak to roughly
120–130k. Compaction shows at about 215k (`compactMetadata.preTokens` in the transcripts). Both figures are a first calibration, to be checked against
section 4's numbers after the first deep runs.

### 2. Dispatch: SKILL.md §3

- **Agent type.** Use `audit-manager:auditor` when the Agent tool lists it. Otherwise `Explore`, otherwise `general-purpose` plus the existing read-only
  line — today's behaviour, unchanged. Quick and deep tiers, parallel and `serial` alike.
- **Which type ran is recorded, without an orchestrator step.** Each subagent's `agent-<id>.meta.json`, beside its transcript, already holds `agentType`.
  `runjson.mjs` reads it for the auditor ids in `agents.json` (section 4), so a run that fell back is visible in its record and SKILL.md §3c does not
  change. *(My call, after the builder check: a resumed run can dispatch its remaining shards as another type, which one orchestrator-written string
  could not say.)*
- **The paragraph after a deep shard's file list** (SKILL.md's own text, outside `templateHash`) gains one sentence: when the reading budget runs out
  first, stop there; unread files are picked up by a later run.
- **The skeptic pass (§4) keeps `Explore`.**
- The code index line §3 appends when the repo has `.codegraph/` stays as it is: it covers following a reference to a range already known, and rule 5
  covers the files under review.
- The instruction each Agent call carries (read the dispatch file in full, follow it, dispatch nothing, write nothing) does not change.

### 3. Publishing

- `PUBLISHED_PATHS` in `bin/plugin-sync.js` gains `agents`, so the drift digest, the dirty-tree check and the post-install comparison cover it.
- `plugin-sync.js` gains backlog-manager's hint (`missingSparsePaths` in that repo's `scripts/sync-plugin.mjs`, which solved the same problem for its
  agents): it reads `~/.claude/settings.json`'s `extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths` (path overridable by an environment
  variable, as `AM_INSTALLED_PLUGINS` is, so the suite uses a fixture), read-only, and names the published paths the
  declaration leaves out — as a warning before the sync, and again when the post-install comparison fails. No `sparsePaths` key (a whole-repo clone), or
  no readable declaration, means no hint. It never edits settings or the marketplace registration. A sync whose installed copy lacks
  `agents/auditor.md` exits non-zero; it must not report success.
- `README.md` gains `agents` in three places: §Install's `--sparse` command, the line at the end of §Board that names what to push before a sync, and
  §Layout's folder list. `docs/workflows/ci.md` §Scoped checks names `agents/**` in its skills row. `docs/subsystems/run-json.md`'s `cost` header row
  mentions the optional keys beside §Cost.
- The installed copy on this machine already lacks `docs/`, so the post-install comparison fails there today, before this change. The hint firing on the
  first sync after this change is that existing gap being named, not a regression.
- **Per-machine step, outside this repo and this PR:** each machine's declaration gains `docs` (missing today) and `agents`. On this user's machines that
  is one line in `~/claude-global/settings/base.json` followed by `~/claude-global/bootstrap.sh`, never an edit to `~/.claude/settings.json`. The user
  does it or approves it; the acceptance run below cannot start before it.
- `bin/ci-scope.js` treats a change under `agents/` as a skills change, so a PR that edits only the agent file still runs the node suite that pins it.
- `CLAUDE.md`'s *Folders* line names `agents/`.

### 4. Run numbers

Three keys on `cost.auditors` and `cost.skeptics`, and one on `cost`:

| Field | Meaning |
|---|---|
| `toolCalls` | Tool calls the side's agents made: `tool_use` blocks across their transcripts, each `tool_use` id counted once. |
| `peakContext` | The largest input one API message of any of the side's agents carried: the maximum over messages of `input` + `cacheRead` + `cacheCreation`. 0 with no transcript. |
| `compacted` | How many of the side's agents compacted at least once: transcripts holding a `system` record with `subtype` `compact_boundary`. |
| `cost.auditorAgent` | The `agentType` in the auditors' `agent-<id>.meta.json` files: that type when every auditor with a readable meta file shares it, `mixed` when they differ, absent when none is readable. |

`toolCalls` over the existing `messages` is the batching figure (1.08 today). An agent whose transcript cannot be found adds nothing to any of them, as
for tokens today.

All four are optional to a reader: `validateRun` accepts a record without them and, when one is present, requires `toolCalls`, `peakContext` and
`compacted` to be numbers of at least 0 and `auditorAgent` to be a non-empty string. `shared/types.ts` gains them as optional. The board shows none of
them. `docs/subsystems/run-json.md` §Cost documents them before the code writes them.

### 5. Read crediting follows the result

`reads.mjs` credits a successful `Read` of a repo file from the line numbers in its result. A `Read` result is one `N\t<content>` line per file line
(`N` unpadded; checked on transcripts from 2026-08 and 2026-12). The span runs from the first such `N` to the last, inside the range the call asked for.
This replaces "requested range, default 2,000", for windowed and no-limit reads alike, so a first page or a cut-short window earns only what the auditor
saw, and a full read past 2,000 lines earns all of it.

- A successful result with no numbered line adds no span but still counts in `okReads`. `coveredFraction` credits an empty file through `okReads > 0`,
  and that must keep working.
- Errored reads still earn nothing and set `errored`.
- Reads of a harness-saved tool-result file (`creditSaved`) and Bash reads do not change. The saved-file branch keeps using `WHOLE_READ_CAP`, so the
  constant stays; that branch's own first-page over-credit is not fixed here.

`readSpans` has two callers, and both get the new rule because it lives in the function: `checkpoint.mjs` (each run's spans) and `seed-ledger.mjs` (a
ledger rebuilt from old transcripts). A re-seed after this change can therefore give some files a different `read`/`listed` result than a seed made
before it, in the honest direction. No stored ledger entry is rewritten by this change, and nobody is asked to re-seed.

Existing fixtures carry results without line numbers (`"ok"` in `reads.test.mjs`, `"..."` in `seed-ledger.test.mjs`) and would earn nothing under the
new rule. They gain numbered results that match the spans they assert. The test that pins a no-limit `Read` of a 5,000-line file to `[1, 2000]` is
rewritten around what its result shows.

## Tests

Cases, not code; the builder may add to them.

- **Agent file** (a node test beside `skill-doc.test.mjs`): frontmatter parses; `name` is `auditor`; `tools` is exactly `Read, Grep, Glob, Bash`; `omitClaudeMd`
  is `true`; there is no `model` key and no turn-limit key; the body states each numbered rule, with the numbers 3 to 6, 1,000, 2,000 (per message), 30 and
  6,000 pinned so they change on purpose; the body names `wc -l`; the body forbids `allow_large` by name; the body contains no finding-line format.
- **SKILL.md** (`skill-doc.test.mjs`): §3 names `audit-manager:auditor` before `Explore` and `general-purpose`; the paragraph after a deep shard's list
  names the reading budget; the skeptic pass still says `Explore`; the pinned `dimensions.md` hash is unchanged.
- **Transcript numbers** (fixture JSONL): one message written as three records with two `tool_use` blocks counts 1 message and 2 tool calls; a repeated
  `tool_use` id counts once; `peakContext` is the largest message, not the sum; two `compact_boundary` records in one transcript count that agent once; an
  empty transcript gives zeros.
- **`runjson`**: two auditor transcripts sum `toolCalls`, take the larger `peakContext`, and count `compacted` per agent; a missing transcript changes
  none of them. `auditorAgent`: two auditors whose meta files both say `audit-manager:auditor` give that string; one `Explore` and one
  `audit-manager:auditor` give `mixed`; one readable and one missing meta file give the readable one's type; no readable meta file omits the key;
  skeptics' meta files never count.
- **`validateRun`**: a record without the new keys is valid; a negative or non-numeric `toolCalls`, `peakContext` or `compacted` is an error naming the
  field; an empty `auditorAgent` is an error.
- **`plugin-sync`** (`test/bin/plugin-sync.test.ts`): `PUBLISHED_PATHS` includes `agents`; a change to `agents/auditor.md` changes the repo digest. The
  hint: a declaration of `[".claude-plugin", "skills"]` names `docs` and `agents` as missing; one that lists every published path names none; a source
  with no `sparsePaths` key names none; absent, unreadable or malformed settings name none. An installed copy without `agents/` fails the post-install
  comparison and the failure names the missing path.
- **Read crediting** (`skills/audit/test/`, existing `reads` suite), on a 1,500-line fixture file unless said otherwise: a no-limit `Read` whose result
  is the size refusal earns nothing; a no-limit `Read` whose result shows lines 1–800 earns 1–800, not 1–1,500; a window `offset` 801 `limit` 1,000 whose
  result shows 801–1,500 earns 801–1,500; a window `offset` 1 `limit` 1,000 whose result stops at line 600 earns 1–600; a no-limit `Read` of a 2,549-line
  file whose result shows all of it earns 1–2,549; a successful result with no numbered line adds no span and raises `okReads` by one; an empty file with one
  such read still has `coveredFraction` 1, and with only an errored read 0; a `Read` of a saved tool-result file is credited as before. The existing
  `seed-ledger` suite passes with numbered fixture results and unchanged expected ledgers.
- **`ci-scope`** (`test/bin/ci-scope.test.ts`): a diff of only `agents/auditor.md` selects the skills scope.
- **Board**: a record carrying the new keys still loads through the server's reader.

## Acceptance on a real run

Not testable in CI: it needs one deep run after the change is merged, synced and Claude Code restarted. The user decides when to spend it; the result
goes in a follow-up note, not in this branch's PR. Baseline is backlog-manager's 2026-12-15 run (`audits/2026-12-15-audit.json` there).

| Number | Baseline | Expected |
|---|---|---|
| `cost.auditorAgent` | — | `audit-manager:auditor` |
| `auditors.toolCalls / auditors.messages` | 1.08 | 2 or more |
| `auditors.compacted` | 5 of 36 | 0 |
| `auditors.peakContext` | 216k | under 150k |
| `auditors.inputTotal` per agent | 3.0M | lower; no fixed target |
| architecture `buckets.read` | 29 of 516 dispatched | higher; no fixed target |

Two things to watch, because the rules trade exploration for reading: the count of new findings per dimension, and how many Importants the skeptics
refute. A clear drop in the first or rise in the second means the budget or the whole-file rule is too strict and gets recalibrated.

## Left to the builder

- The agent prompt's wording and the `description` line.
- Where the transcript numbers are computed (`transcriptUsage` extended, or a function beside it) and how `runjson.mjs` folds them.
- How `ci-scope.js` expresses the `agents/` rule.
- Whether `/docs-sync` needs a pass for the docs whose stamped sources this touches.
- How the `omitClaudeMd` check on a dispatched agent is done and recorded in the PR's Verification section.

## Calls made after the builder check

A fresh reviewer read this document as its builder and raised four gaps; none needed the user. Decided here, marked *(My call)* above where they sit:

1. Sparse paths are per machine, not driven by `PUBLISHED_PATHS`: port backlog-manager's read-only hint, fix README, name the per-machine step.
2. The auditor starts without CLAUDE.md (`omitClaudeMd: true`), as `Explore` does, with a stated fallback if a plugin agent does not honour the key.
3. The two out-of-repo paths an auditor may read: its dispatch file and harness-saved tool results.
4. `Read`'s real cap is 25,000 tokens: read whole, window after a refusal, never `allow_large`; budget lowered from 7,000 to 6,000 lines at 15 tokens a
   line. `auditorAgent` comes from the agents' own meta files, not from the orchestrator.

## Calls made after review round 1

`docs/superpowers/reviews/2026-12-17-auditor-agent-design-review-1.md`. Two Important findings, both fixed: `Read` crediting now follows the result
(section 5), which this document first left conditional; windows are 1,000 lines, not 2,000, with a rule for a refused window.

## Calls made after review round 2

`docs/superpowers/reviews/2026-12-17-auditor-agent-design-review-2.md`. Four Important findings, all fixed: an unnumbered result keeps counting in
`okReads` so empty files stay covered; `seed-ledger.mjs` and the existing fixtures are named as affected by section 5; the auditor learns file sizes from
one `wc -l`, so it can tell a first page from a whole file; one message reads at most about 2,000 lines, so a batch cannot overshoot the budget into
compaction.

