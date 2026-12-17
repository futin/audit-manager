# Auditor agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/audit` dispatches its auditors as a plugin agent that reads in batches, whole files and inside a budget; read coverage is credited from what a
`Read` result shows; and every run record says how many tool calls its auditors made, how large their context got, how many compacted and which agent
type ran.

**Architecture:** Five independent pieces on one branch. `skills/audit/reads.mjs` changes how one `Read` is credited and what `transcriptUsage` returns;
`runjson.mjs`, `run-schema.mjs` and `docs/subsystems/run-json.md` carry the new numbers into the record; `agents/auditor.md` is the new agent, pinned by a
node test; `skills/audit/SKILL.md` §3 dispatches it; `bin/plugin-sync.js` and `bin/ci-scope.js` learn the new top-level `agents/` folder.

**Tech Stack:** Node ESM (built-ins only) under `skills/` with `node --test`; `bin/` ESM tested through Jest (`test/bin/*.test.ts`); a markdown agent file.

**Spec:** `docs/superpowers/specs/2026-12-17-auditor-agent-design.md` (approved 2026-12-17, two review rounds). Read it before any task: every number
below comes from it.

**This plan specifies behaviour, signatures and exact test cases, never literal code.** Write the bodies yourself; where the plan and the code disagree,
the code's facts win and you say so in your report. Size: keep diffs proportionate — no size budget here is load-bearing. The one place the plan fixes
prose is copy that a test pins or that is pasted verbatim into a dispatch file; it is marked *exact copy*.

## Global Constraints

- `skills/` stays zero-dependency Node ESM; nothing under `skills/` imports `shared/`, `server/`, `client/` or `bin/` (CLAUDE.md).
- `skills/audit/references/dimensions.md` is not touched. `skill-doc.test.mjs` pins its hash; that test must stay green unedited.
- The agent file has no `model` key, no turn-limit key and no finding-line format (spec, Anti-goals).
- A file the model did not see never counts as read (spec, Anti-goals). No task may widen a credited span beyond what a result shows.
- The reading numbers are fixed: 3 to 6 reads per message, at most about 2,000 lines per message, windows of at most 1,000 lines, budget of about 30
  tool-call messages or about 6,000 lines read with `Read`.
- New record keys are optional to every reader: a record without them stays valid.
- Authored prose wraps at 160 columns; commit bodies at 72. Code comments cite `docs/subsystems/…` or `docs/*.md`, never `docs/superpowers/…`.
- Never run the whole `pnpm test` locally; run the suites each task names. Node suites: `node --test <file>`. Jest suites:
  `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest <file>`.
- Commits are Conventional Commits and end with the implementing session's own `Co-Authored-By` attribution line.

## Review Focus

Inputs the spec implies but does not list as test cases. Each has its test in the task named.

1. A `Read` result whose last numbered line is one past the file's line count (the harness prints the empty line after a final newline: a 448-line file
   read at `offset` 330 ends on `449\t`) — the span stops at the file's line count. *Task 1.*
2. A `Read` result whose `content` is an array of `{ type: "text", text }` blocks instead of a string — credited the same as the string form. *Task 1.*
3. A size refusal that arrives as plain text without `is_error` — no numbered line, so no span. *Task 1.*
4. An `agent-<id>.meta.json` that is malformed JSON, or whose `agentType` is missing, empty or not a string — treated as unreadable; `runjson.mjs` neither
   throws nor writes a wrong type. *Task 3.*
5. A settings file that is malformed, or whose marketplace entry has a `sparsePaths` that is not an array — no hint, and the sync goes on. *Task 5.*

## File map

| File | Change | Task |
|---|---|---|
| `skills/audit/reads.mjs` | Modify: `readSpans` Read branch (lines 451–472), `transcriptUsage` (531–548), header comment | 1, 2 |
| `skills/audit/test/reads.test.mjs` | Modify | 1, 2 |
| `skills/audit/test/seed-ledger.test.mjs` | Modify: `transcript()` fixture (lines 22–31) | 1 |
| `skills/audit/runjson.mjs` | Modify: `sumUsage` (37–45), `agentCost` (118–131) | 2, 3 |
| `skills/audit/test/runjson.test.mjs` | Modify | 2, 3 |
| `skills/audit/run-schema.mjs` | Modify: `costErrors` (63–77) | 3 |
| `skills/audit/test/run-schema.test.mjs` | Modify | 3 |
| `docs/subsystems/run-json.md` | Modify: `cost` header row (line 41), §Cost (166–171) | 3 |
| `shared/types.ts` | Modify: `AgentUsage` (line 49), `cost` (line 110) | 3 |
| `test/server/reader.test.ts` | Modify: one case | 3 |
| `agents/auditor.md` | Create | 4 |
| `skills/audit/test/auditor-agent.test.mjs` | Create | 4 |
| `skills/audit/SKILL.md` | Modify: agent-type paragraph (338–340), paragraph after the deep list (448–452) | 4 |
| `skills/audit/test/skill-doc.test.mjs` | Modify: two new tests | 4 |
| `bin/plugin-sync.js` | Modify: `PUBLISHED_PATHS` (line 37), settings path, hint, post-install failure (249–253) | 5 |
| `test/bin/plugin-sync.test.ts` | Modify | 5 |
| `bin/ci-scope.js` | Modify: `SKILLS_PREFIXES` (line 30) | 5 |
| `test/bin/ci-scope.test.ts` | Modify | 5 |
| `README.md`, `docs/workflows/ci.md`, `CLAUDE.md` | Modify: name `agents/` | 5 |

Nothing is deleted.

---

### Task 1: `Read` crediting follows the result

**Files:**
- Modify: `skills/audit/reads.mjs` — the non-saved `Read` branch of `readSpans` (lines 460–472) and the file's header comment
- Modify: `skills/audit/test/reads.test.mjs`, `skills/audit/test/seed-ledger.test.mjs`

**Interfaces:**
- Consumes: nothing new.
- Produces: `readSpans(jsonl, opts)` keeps its signature and return type. Only the spans a successful `Read` of a repo file earns change.

**Behaviour.**

- A `Read` result's text is its `content` when that is a string, or the concatenation of the `text` of its `{ type: "text" }` blocks when it is an array.
- A numbered line is a result line that starts with optional spaces, digits and a tab (`N\t<content>`). `first` and `last` are the smallest and largest
  `N` among them.
- A successful `Read` (not `is_error`) of a file that maps into the repo adds one span `[lo, hi]` with `lo = max(first, offset)` and
  `hi = min(last, offset + limit − 1 when the call gave a positive limit, the file's line count)`. `offset` defaults to 1. No span when `lo > hi`, when
  the result has no numbered line, or when the file's line count is 0.
- `okReads` rises by one for every successful `Read`, with or without a span. `errored` and the `is_error` path do not change.
- The saved-tool-result branch (`creditSaved`, lines 453–459) and every Bash path are untouched. `WHOLE_READ_CAP` stays exported; only the saved branch
  still uses it. Update the header comment's description of what a `Read` earns, and `WHOLE_READ_CAP`'s own doc comment (line 19), which now
  describes only a `Read` of a saved tool-result file.

- [ ] **Step 1: Give the test helpers numbered results**

In `reads.test.mjs`, `read(file_path, extra)` currently answers every call with `"ok"`. It gains a way to say which lines the result shows. Its default
is the range the old rule credited before clamping — `offset` (default 1) to `offset + limit − 1`, with `limit` 2,000 when the call gives none — so every
existing assertion keeps its value. In `seed-ledger.test.mjs`, `transcript()` answers with `"..."`; it gets numbered lines by the same default. No
assertion in either file changes in this step, and both files pass before Step 2.

- [ ] **Step 2: Rewrite the one test that pins the old rule, and add the new cases**

Replace `"Read with no offset/limit of a 5000-line file covers [1,2000] = 0.4"` and add tests with these exact expectations (`spans`, then anything
else asserted):

| Case | File lines | Call | Result shows | Expected |
|---|---|---|---|---|
| no-limit, first page | 5,000 | no offset/limit | 1–1,400 | `[[1, 1400]]`; `coveredFraction` 0.28 |
| no-limit, partial | 1,500 | no offset/limit | 1–800 | `[[1, 800]]` |
| window to the end | 1,500 | offset 801, limit 1,000 | 801–1,500 | `[[801, 1500]]` |
| window cut short | 1,500 | offset 1, limit 1,000 | 1–600 | `[[1, 600]]` |
| past the old cap | 2,549 | no offset/limit | 1–2,549 | `[[1, 2549]]`; `coveredFraction` 1 |
| size refusal as error | 1,500 | no offset/limit, `is_error` | refusal text | `{ spans: [], okReads: 0, errored: true }` |
| refusal as plain text | 1,500 | no offset/limit, not an error | `File content (27710 tokens) exceeds maximum allowed tokens (25000).` | `spans` `[]`, `okReads` 1, `errored` false |
| no numbered line | 1,500 | no offset/limit | `ok` | `spans` `[]`, `okReads` 1 |
| trailing empty line | 448 | offset 330, limit 140 | 330–449 | `[[330, 448]]` |
| result beyond the request | 500 | offset 101, limit 100 | 90–250 | `[[101, 200]]` |
| array content | 500 | offset 101, limit 100 | 101–150, as one `{ type: "text" }` block | `[[101, 150]]` |
| partial then window | 1,500 | the "no-limit, partial" call, then offset 801 limit 700 showing 801–1,500 | — | `[[1, 1500]]` after the union; `okReads` 2 |

Keep the existing empty-file test and check it still says: one successful read of a 0-line file → `coveredFraction(entry, 0)` is 1; an errored-only read
→ 0.

- [ ] **Step 3: Run both files and see the new cases fail**

Run: `node --test skills/audit/test/reads.test.mjs skills/audit/test/seed-ledger.test.mjs`
Expected: seven Step 2 cases fail, because the old rule credits the requested range — no-limit first page, no-limit partial, window cut short, past
the old cap, refusal as plain text, no numbered line, array content. The other five (window to the end, size refusal as error, trailing empty line,
result beyond the request, partial then window) pass already: they are guards on the new code, which must not credit past the file's line count or
outside the request. Everything else passes, including every persisted-output test and the `checkpoint CLI with --spans` test (`[[1, 2]]`).

- [ ] **Step 4: Implement the behaviour above in `readSpans`**

- [ ] **Step 5: Run both files again**

Run: `node --test skills/audit/test/reads.test.mjs skills/audit/test/seed-ledger.test.mjs skills/audit/test/checkpoint.test.mjs skills/audit/test/record.test.mjs`
Expected: all pass, with every expected ledger in `seed-ledger.test.mjs` unchanged from before this task.

- [ ] **Step 6: Commit** — `fix(skill): credit a Read by the lines its result shows`

---

### Task 2: Transcript activity numbers

**Files:**
- Modify: `skills/audit/reads.mjs` — `transcriptUsage` (lines 531–548)
- Modify: `skills/audit/runjson.mjs` — `sumUsage` (lines 37–45)
- Modify: `skills/audit/test/reads.test.mjs`, `skills/audit/test/runjson.test.mjs`

**Interfaces:**
- Produces: `transcriptUsage(jsonl)` returns its six keys plus
  `toolCalls: number`, `peakContext: number`, `compacted: 0 | 1`.
  `sumUsage(jsonls)` returns the same nine keys: every key summed, except `peakContext`, which is the maximum. Task 3 and the record rely on these names.

**Behaviour.**

- `toolCalls`: the number of distinct `id`s over all `tool_use` blocks in `assistant` records.
- `peakContext`: over the per-`message.id` usage the function already keeps (last record of a message wins), the largest
  `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`; 0 with no usage.
- `compacted`: 1 when any record has `type` `"system"` and `subtype` `"compact_boundary"`, else 0.
- The empty string (how `agentCost` passes a missing transcript) gives zeros for all nine keys.

- [ ] **Step 1: Write the failing tests**

In `reads.test.mjs`:

- The existing `"transcriptUsage counts each message.id once"` literal becomes
  `{ inputTotal: 116, input: 11, cacheRead: 100, cacheCreation: 5, output: 9, messages: 2, toolCalls: 0, peakContext: 115, compacted: 0 }`.
- One message written as three records, two of them carrying one `tool_use` block each (ids `t1`, `t2`) → `messages` 1, `toolCalls` 2.
- The same `tool_use` id `t1` in two records → `toolCalls` 1.
- Two messages with input totals 115 and 300 → `peakContext` 300.
- Two `compact_boundary` system records in one transcript → `compacted` 1; none → 0.
- `transcriptUsage("")` → all nine keys 0.

In `runjson.test.mjs`:

- `sumUsage` over a transcript with `toolCalls` 2, `peakContext` 300, `compacted` 1 and one with 3, 120, 0 → `toolCalls` 5, `peakContext` 300,
  `compacted` 1. With both compacted → `compacted` 2.
- `sumUsage([A, ""])` equals `sumUsage([A])`.
- The CLI test at line 87 builds its expected `auditors` with a local `sum` that adds every key; switch it to `sumUsage([AUD1, AUD2])`, or it will
  expect a summed `peakContext`.
- The two six-key literals of the existing `sumUsage` test (lines 32–33) gain the new keys: `sumUsage([AUD1, AUD2])` →
  `toolCalls: 0, peakContext: 115, compacted: 0` beside its six values; `sumUsage([])` → all three 0.

- [ ] **Step 2: Run and see them fail**

Run: `node --test skills/audit/test/reads.test.mjs skills/audit/test/runjson.test.mjs`
Expected: the new assertions fail on the missing keys.

- [ ] **Step 3: Implement `transcriptUsage` and `sumUsage` as specified**

- [ ] **Step 4: Run again**

Run: `node --test skills/audit/test/reads.test.mjs skills/audit/test/runjson.test.mjs`
Expected: all pass. `validateRun` still accepts the CLI's record: extra numeric keys on `cost.auditors` are not rejected today.

- [ ] **Step 5: Commit** — `feat(skill): count tool calls, peak context and compactions per transcript`

---

### Task 3: The record — `auditorAgent`, validation, contract doc, types

**Files:**
- Modify: `docs/subsystems/run-json.md` (first), `skills/audit/run-schema.mjs`, `skills/audit/runjson.mjs`, `shared/types.ts`
- Modify: `skills/audit/test/run-schema.test.mjs`, `skills/audit/test/runjson.test.mjs`, `test/server/reader.test.ts`

**Interfaces:**
- Consumes: Task 2's nine-key usage objects; `findTranscript(agentId)` from `skills/audit/checkpoint.mjs` (returns the path of `agent-<id>.jsonl` or
  null).
- Produces: `auditorAgentOf(types: Array<string | null>): string | undefined`, exported from `runjson.mjs`. `cost` in a new record is
  `{ agents, auditors, skeptics }` plus `auditorAgent` when it is defined.

**Behaviour.**

- An agent's type is the `agentType` string in `agent-<id>.meta.json`, the file beside its transcript (same name, `.jsonl` replaced by `.meta.json`). A
  missing transcript, a missing or malformed meta file, or an `agentType` that is not a non-empty string all give `null`.
- `auditorAgentOf`: the distinct non-null types — none → `undefined`; one → that string; more → `"mixed"`.
- `agentCost` reads the types of the **auditor** ids only and sets `cost.auditorAgent` when `auditorAgentOf` returns a string; it omits the key
  otherwise. Skeptic ids are never read for this.
- `costErrors`: for each of `auditors` and `skeptics`, each of `toolCalls`, `peakContext`, `compacted` that is not `undefined` must pass the file's
  `isCount`, else `cost.<side>.<key> must be a number of at least 0`. `cost.auditorAgent`, when not `undefined`, must be a non-empty string, else
  `cost.auditorAgent must be a non-empty string`. The six existing keys stay required.
- `shared/types.ts`: `AgentUsage` gains optional `toolCalls`, `peakContext`, `compacted` (numbers); `cost` gains optional `auditorAgent: string`.

- [ ] **Step 1: Document the fields in `docs/subsystems/run-json.md`**

§Cost gains the four fields with the meanings in the spec's Design §4 table, says all four are optional and absent on records written before them, and
says `toolCalls / messages` is the calls-per-message figure. The `cost` header row keeps its `*checked:*` mark and adds that the optional keys are
checked when present. Do not add or remove a `*checked*` mark anywhere: `contract-docs.test.mjs` pins the list.

- [ ] **Step 2: Write the failing tests**

`run-schema.test.mjs`:

- The fixture record with no new key → `[]` (already true; assert it by name).
- `cost.auditors.toolCalls = -1` → errors include `cost.auditors.toolCalls must be a number of at least 0`; same for `peakContext = "9"` on `skeptics`
  and `compacted = null` on `auditors`, each naming its field.
- `cost.auditorAgent = ""` and `= 5` → `cost.auditorAgent must be a non-empty string`; `= "mixed"` and `= "audit-manager:auditor"` → `[]`.

`runjson.test.mjs` — unit:

- `auditorAgentOf(["audit-manager:auditor", "audit-manager:auditor"])` → `"audit-manager:auditor"`.
- `auditorAgentOf(["Explore", "audit-manager:auditor"])` → `"mixed"`.
- `auditorAgentOf(["Explore", null])` → `"Explore"`.
- `auditorAgentOf([null, null])` and `auditorAgentOf([])` → `undefined`.

`runjson.test.mjs` — CLI, on `stateFixture()` (auditors `aud1`, `aud2`, skeptic `sk1`), writing meta files into the fixture's `subagents` folder:

- `aud1` and `aud2` both `{ "agentType": "audit-manager:auditor" }`, `sk1` `{ "agentType": "Explore" }` → `run.cost.auditorAgent` is
  `"audit-manager:auditor"` (the skeptic's type does not make it `mixed`), and `validateRun(run)` is `[]`.
- `aud1` `Explore`, `aud2` `audit-manager:auditor` → `"mixed"`.
- Only `aud1` has a meta file, `{ "agentType": "Explore" }` → `"Explore"`.
- `aud1` `{ "agentType": "Explore" }`, `aud2` `{}` → `"Explore"`; the same with `aud2` `{ "agentType": "" }` → `"Explore"`.
- No meta files (the fixture as it is today) → `run.cost` has no `auditorAgent` key; the existing `deepEqual` on `run.cost` at line 95 keeps passing.
- `aud1`'s meta file is `{not json`, `aud2`'s is `{ "agentType": 7 }` → no `auditorAgent` key, exit 0, nothing on stderr about meta files.

`test/server/reader.test.ts`: a record whose `cost.auditors` and `cost.skeptics` carry the three new keys and whose `cost.auditorAgent` is `"mixed"`
reads as a readable row (same assertion shape as the file's existing happy-path case).

- [ ] **Step 3: Run and see them fail**

Run: `node --test skills/audit/test/run-schema.test.mjs skills/audit/test/runjson.test.mjs`
Run: `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/server/reader.test.ts`
Expected: the new node cases fail; the Jest case may already pass (extra keys are accepted today) — it is a regression guard.

- [ ] **Step 4: Implement `costErrors`, `auditorAgentOf`, the `agentCost` change and the type additions**

- [ ] **Step 5: Run the suites this touches**

Run: `node --test skills/audit/test/run-schema.test.mjs skills/audit/test/runjson.test.mjs skills/audit/test/contract-docs.test.mjs skills/audit/test/render-report.test.mjs`
Run: `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/server/reader.test.ts`
Run: `pnpm typecheck`
Expected: all pass.

- [ ] **Step 6: Commit** — `feat(skill): record auditor tool calls, peak context, compactions and agent type`

---

### Task 4: The agent and its dispatch

**Files:**
- Create: `agents/auditor.md`, `skills/audit/test/auditor-agent.test.mjs`
- Modify: `skills/audit/SKILL.md` (lines 338–340 and 448–452), `skills/audit/test/skill-doc.test.mjs`

**Interfaces:**
- Produces: the agent type `audit-manager:auditor`. Task 6 dispatches it once to check `omitClaudeMd`.

**The agent file.** Frontmatter, exactly these keys: `name: auditor`; `description:` one line saying it is dispatched by `/audit` with a dispatch file and
is not for general use; `tools: Read, Grep, Glob, Bash`; `omitClaudeMd: true`. The body is addressed to the auditor and states the eight rules of the
spec's Design §1 plus its "the dispatch says which files; these rules say how" paragraph for grep dimensions. Wording is yours; the content and numbers
are the spec's. The body must contain these strings, which the test pins: `3 to 6`, `1,000 lines`, `2,000 lines`, `30 messages`, `6,000 lines`,
`wc -l`, `allow_large`, and the three tags `[changed]`, `[dependents]`, `[sample]` in that order. It must say that grep output does not count toward the
6,000 lines, that the dispatch file and a harness-saved tool-result file are the only paths outside the repo it may read, and that globs and `--include`
patterns are quoted. It contains no finding-line format and no severity names as an output contract.

**SKILL.md.**

- The agent-type paragraph (line 338) now says: use `audit-manager:auditor` when the Agent tool lists it — it carries the reading rules; otherwise
  `Explore`; otherwise `general-purpose` plus the existing read-only line. Quick and deep tiers, parallel and `serial` alike. Keep the paragraph's
  `**Agent type:` opening so the test can find it.
- The verbatim paragraph after a deep shard's file list gains one sentence at its end, *exact copy*, on a `> ` line of its own and unwrapped (the
  test looks for it as one string):
  `When your reading budget runs out first, stop there: files you did not reach are picked up by a later run.`
- Nothing else in SKILL.md changes: §1's census fallback (line 185) and §4's skeptic pass (line 621) keep `Explore`; the code index line (378–382) and
  §3c stay as they are.

- [ ] **Step 1: Write the failing tests**

`skills/audit/test/auditor-agent.test.mjs` (new; reads `agents/auditor.md` from the repo root, three levels above the test file; no dependency):

- The file starts with a `---` frontmatter block; its keys are exactly `name`, `description`, `tools`, `omitClaudeMd`.
- `name` is `auditor`; `tools` is `Read, Grep, Glob, Bash`; `omitClaudeMd` is `true`; `description` is one non-empty line.
- The body contains each pinned string above; `[changed]` comes before `[dependents]`, which comes before `[sample]`.
- The body matches none of: a line starting with `Critical |`, `Important |` or `Minor |`; the string `<file>:<line>`.
- No body line is longer than 160 characters.

`skills/audit/test/skill-doc.test.mjs` (two new tests, using the file's `section()` helper):

- In `section("3.")`, the paragraph that starts with `**Agent type:` names `audit-manager:auditor` before `Explore`, and `Explore` before
  `general-purpose`.
- `section("3.")` contains the exact sentence above; `section("4.")` still contains `` `Explore` again ``; `section("1.")` still contains
  `` **one** `Explore` agent ``.

- [ ] **Step 2: Run and see them fail**

Run: `node --test skills/audit/test/auditor-agent.test.mjs skills/audit/test/skill-doc.test.mjs`
Expected: the new file fails on the missing agent file; the two new skill-doc tests fail; the pinned `dimensions.md` hash test passes.

- [ ] **Step 3: Write `agents/auditor.md` and make the two SKILL.md edits**

- [ ] **Step 4: Run again**

Run: `node --test skills/audit/test/auditor-agent.test.mjs skills/audit/test/skill-doc.test.mjs`
Expected: all pass, the hash test included.

- [ ] **Step 5: Commit** — `perf(skill): dispatch auditors as a batching, budgeted plugin agent`

---

### Task 5: Publishing — `agents/` in plugin-sync, ci-scope and the docs

**Files:**
- Modify: `bin/plugin-sync.js`, `bin/ci-scope.js`, `test/bin/plugin-sync.test.ts`, `test/bin/ci-scope.test.ts`
- Modify: `README.md` (lines 24, 36–46, 85), `docs/workflows/ci.md` (line 46), `CLAUDE.md` (*Folders* bullet)

**Interfaces:**
- Produces, exported from `bin/plugin-sync.js`:
  `missingSparsePaths(settings: unknown, marketplace = MARKETPLACE): string[]` and `readSettings(settingsPath = SETTINGS): unknown | undefined`.
  The settings path is `process.env.AM_CLAUDE_SETTINGS`, else `~/.claude/settings.json` — the same override pattern as `AM_INSTALLED_PLUGINS`.

**Behaviour — `plugin-sync.js`.** This ports the hint backlog-manager's `scripts/sync-plugin.mjs` already has; it is read-only and never edits settings
or the marketplace registration.

- `PUBLISHED_PATHS` becomes `['.claude-plugin', 'skills', 'docs', 'agents']`; its comment says why `agents` is there and that the list is only this
  script's half — each machine's sparse declaration is the other.
- `missingSparsePaths`: the entries of `PUBLISHED_PATHS`, in that order, that
  `settings.extraKnownMarketplaces[marketplace].source.sparsePaths` does not include. `[]` when that value is not an array (no key means a whole-repo
  clone) or anything on the way to it is missing.
- `readSettings`: the parsed file, or `undefined` when it is absent, unreadable or not JSON.
- Before the three `claude` commands are run or printed, when `missingSparsePaths` is not empty, three lines on **stderr** (*exact copy*, `<p>` the
  settings path, `<list>` the paths joined by `, `):

      warning: <p> declares this marketplace without <list> —
        extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths
        the install will come up short of the repo until those are added there.

  It only warns. `--dry-run` prints it too; stdout stays exactly the three command lines.
- When the post-install comparison fails (line 249), after its two existing lines: if any `PUBLISHED_PATHS` entry is not a directory under the
  installed copy, four more lines on stderr (*exact copy*, `<list>` those entries, `is`/`are` and `it`/`them` by count):

      <list> is absent from the install entirely, which is the sparse checkout, not this sync. Add it here:
        <p> → extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths
      Not known_marketplaces.json — that file is a cache reconciled from the above on the next session start.
      Then start a Claude Code session so the marketplace clone is re-sparsed, and run this again.

  The exit code stays 1. This second message names what is missing from the installed copy, on purpose: it is the observed result, and it also
  covers a machine whose settings could not be read; the warning before the sync is the one that names what the declaration leaves out.

**Behaviour — `ci-scope.js`.** `SKILLS_PREFIXES` becomes `['skills/', 'agents/']`, with a comment on that line saying a plugin agent is pinned by a node
suite under `skills/`.

**Docs.**

- `README.md`: the §Install command becomes `claude plugin marketplace add futin/audit-manager --sparse .claude-plugin skills docs agents`; the sentence
  at line 85 names `agents/` beside `skills/` and `docs/`; §Layout gains one bullet for `agents/` — `auditor.md`, the agent `/audit` dispatches its
  auditors as.
- `docs/workflows/ci.md` line 46: the skills row reads `skills/**` and `agents/**`.
- `CLAUDE.md` *Folders*: adds `agents/` (plugin agents; `auditor.md`).

- [ ] **Step 1: Write the failing tests**

`test/bin/plugin-sync.test.ts` — fixture changes first:

- `run()` drops an inherited `AM_CLAUDE_SETTINGS` and defaults it to a path that does not exist, so no test reads this machine's
  `~/.claude/settings.json` (two existing tests assert `stderr` is `''`); a test that wants a declaration passes its own file.
- `staleFixture()` gains an `agents/file.txt` beside the other three and adds it to the commit.
- The two places that build an in-sync install by copying three named folders — `inSyncFixture()` (line 105) and the
  `exits before any claude call when the installed copy already matches HEAD` test (line 225) — copy `agents` too.
- The two existing install stubs that copy `.claude-plugin`, `skills` and `docs` by name (the `prunes the older version folder…` and
  `syncs and prunes the user install…` tests) copy `agents` too; their `stderr` `''` and exit 0 assertions stay.
- Both `--published-paths` assertions (lines 146 and 217) expect `['.claude-plugin', 'skills', 'docs', 'agents']`.
- `missingSparsePaths` and `readSettings` are loaded the way `readInstall` is, through the server's `import-esm.cjs` bridge.

New cases:

- `missingSparsePaths({ extraKnownMarketplaces: { 'audit-manager-marketplace': { source: { sparsePaths: ['.claude-plugin', 'skills'] } } } })` →
  `['docs', 'agents']`.
- The same with all four paths → `[]`; with `source: { source: 'github' }` (no `sparsePaths`) → `[]`; with `sparsePaths: 'skills'` → `[]`; with
  `undefined`, `{}`, and a settings object naming only another marketplace → `[]`.
- `readSettings` of a path that does not exist → `undefined`; of a file holding `{not json` → `undefined`; of a valid file → its object.
- Digest: `hashPublished` of the fixture repo changes after `agents/file.txt` is rewritten.
- `--dry-run` on the stale fixture with `AM_CLAUDE_SETTINGS` pointing at a file that declares `['.claude-plugin', 'skills']`: stdout is exactly the
  three `claude …` lines; stderr contains `declares this marketplace without docs, agents —`.
- The same run with `AM_CLAUDE_SETTINGS` pointing at a missing file, and at a malformed one: stderr has no `warning:` line; stdout unchanged.
- Real run (stub `claude` whose `onInstall` copies only `.claude-plugin`, `skills` and `docs` from the fixture repo into the install path), settings as
  above: exit status 1; the stub's log holds the three commands in order; stderr contains
  `agents is absent from the install entirely, which is the sparse checkout, not this sync. Add it here:` and the
  `→ extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths` line.
- Real run where `onInstall` copies all four folders: exit status 0 and no `absent from the install` line.

`test/bin/ci-scope.test.ts`:

- `classify('agents/auditor.md')` → `'skills'`.
- `scopeOf(['agents/auditor.md'])` → `'skills'`; `scopeOf(['agents/auditor.md', 'docs/workflows/ci.md'])` → `'skills'`;
  `scopeOf(['agents/auditor.md', 'bin/ci-scope.js'])` → `'full'`.

- [ ] **Step 2: Run and see them fail**

Run: `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/bin/plugin-sync.test.ts test/bin/ci-scope.test.ts`
Expected: the new cases and the two list pins fail.

- [ ] **Step 3: Implement the `plugin-sync.js` and `ci-scope.js` changes**

- [ ] **Step 4: Make the three doc edits**

- [ ] **Step 5: Run again**

Run: `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/bin/plugin-sync.test.ts test/bin/ci-scope.test.ts`
Expected: all pass, including `publishes every path a skill reaches through ${CLAUDE_PLUGIN_ROOT}`.

- [ ] **Step 6: Commit** — `feat(board): publish agents/ and name a sparse checkout that leaves it out`

---

### Task 6: Check `omitClaudeMd` on a dispatched agent, then open the PR

**Files:**
- Possibly modify: `agents/auditor.md` (one opening sentence), `skills/audit/test/auditor-agent.test.mjs` (pin it)

No installed plugin has the agent yet, so the check loads the plugin from this worktree for one headless session (`claude --plugin-dir`, listed by
`claude --help`).

- [ ] **Step 1: Dispatch the agent once**

From the worktree root, run one headless session that loads the plugin from `.` and asks, in its prompt, for exactly one `audit-manager:auditor` agent
told to reply with the single word `ready` and read nothing. Use `--output-format stream-json --verbose --permission-mode auto`, as
`skills/improve/loop.mjs` does. Record the session id it prints.

- [ ] **Step 2: Read the subagent's first turn**

Find the new `agent-*.jsonl` and `agent-*.meta.json` under `~/.claude/projects/<this worktree's project dir>/<session id>/subagents/`. Check three
things: the meta file's `agentType` is `audit-manager:auditor`; the first `user` record does not contain the string `zero-dependency Node ESM` (a
sentence of this repo's `CLAUDE.md`); the first assistant message's input total is noted.

- [ ] **Step 3: Act on what it shows**

| Result | Action |
|---|---|
| `agentType` matches and no CLAUDE.md text | Nothing to change. |
| CLAUDE.md text is present | Keep the key. The body's first paragraph becomes a statement that any CLAUDE.md the agent was given is not its instructions — the dispatch file and these rules are. Pin a phrase of it in `auditor-agent.test.mjs`; re-run that test; commit `fix(skill): auditor disowns a CLAUDE.md it was handed`. |
| The agent type is not found, or the session cannot run | Same change as the row above *(plan's call: unverified is treated as not honoured)*, and say in the PR that the check could not run and why. |

- [ ] **Step 4: Run the scoped suites one last time**

Run: `pnpm run test:skill`
Run: `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/bin/plugin-sync.test.ts test/bin/ci-scope.test.ts test/server/reader.test.ts`
Run: `pnpm typecheck`
Expected: all pass. Do not run the whole `pnpm test`; CI is the full gate.

- [ ] **Step 5: Check the stamped docs**

`README.md`, `CLAUDE.md`, `docs/workflows/ci.md` and `docs/subsystems/run-json.md` are tracked by `/docs-sync` (`docs/.docs-sync.yml`). Run the
`docs-sync` skill's check on them; if it reports drift caused by this branch's source edits, let it re-baseline those docs and commit
`docs: re-baseline docs touched by the auditor agent`.

- [ ] **Step 6: Push and open the PR**

Title: `perf(skill): auditors read in batches as their own agent`. Build the body from `.github/pull_request_template.md`.

- `## What's new`: deep audits dispatch a dedicated auditor that reads several whole files per turn and stops before its context fills; read coverage
  counts only the lines a read returned; each run record shows auditor tool calls, peak context, compactions and agent type.
- `## Verification`: the suites run and their results; the Step 2 findings (agent type, CLAUDE.md present or not, first-turn input) and which row of
  Step 3 applied.
- A `## After merge` section with the two things this PR cannot do: (1) each machine's sparse declaration needs `docs` and `agents`
  (`extraKnownMarketplaces.audit-manager-marketplace.source.sparsePaths`), then `pnpm run plugin:sync` and a Claude Code restart; (2) the acceptance
  deep run and its expected numbers, from the spec's *Acceptance on a real run* table.

End the body with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`. Do not merge.

---

## Not in this plan

- The per-machine settings edit and the acceptance deep run: the user's, after merge (spec, Design §3 and *Acceptance on a real run*).
- Shard sizing and the changed/never-read split, scoring, `/improve` rounds, the driver's `git fetch`: separate work (spec, Non-goals).
