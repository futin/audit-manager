# Runtime and security read coverage — design

Status: draft, 2026-12-28.

## Why

After five deep runs (2026-12-23 to 2026-12-27), lookout still shows runtime on 28% and security on 35% of files, both provisional. More runs will not fix it.
`runtime` and `security` are *grep dimensions*: an auditor must read only the files a keyword search matches, and the planner treats an unmatched file as
reviewed once it was listed (`scope-plan.mjs`, `agents/auditor.md`). The board still divides files read by **all** files in scope (`record.mjs`
`coverageStats`), so 80% is out of reach.

The keywords are too weak to decide what gets read:

- Both of lookout's security findings since 2026-12-23, and 4 of its 17 runtime findings, are in files with no keyword match. Missing authorization or a request
  to an attacker-chosen host contains no telltale word.
- No other dimension covers the gap. `bugs` reads most of those files, but looks for races, leaks and swallowed errors.
- The rules contradict each other. The runtime template says a deep run reads every backend file; the dispatch text says an unmatched file needs no read.

Two related gaps:

- The runtime checklist describes servers only. Nobody is asked to look for a blocked browser main thread or a client request with no timeout. In lookout,
  `fe-be` found one by chance: the client has no silence timeout on its live stream.
- Coverage drops when nothing changed. A re-check that the auditor does not get to replaces a valid `read` entry with `listed`. In lookout's four latest
  ledger updates every `read` → `listed` change in `architecture` (47), `fe-be` (54), `bugs` (25) and `tests` (19) was on a file with unchanged content.

## Goals

- Every file in the runtime or security scope is queued until an auditor has read it, within the existing line budget.
- A dimension's read share can reach the firm threshold, and "read" keeps its meaning: at least half of the file's lines.
- Runtime covers the browser as well as the server.
- Security's scope is the code an attacker can reach, not every UI component.
- A sampled re-check that the auditor does not get to does not erase a valid review.

## Non-goals

- `db`. It stays a grep dimension and has the same mismatch: backlog-manager has 17 matching files in a scope of 557. Its fix is probably a narrower scope, not
  more reading, so it needs its own decision.
- The score formula, the firm threshold, the line budget (nine shards of 4,000 lines per dimension) and the quick tier's reading rules.
- Pairing runtime or security with other dimensions (`pairs.mjs`). Their lists now say exactly what gets read, so it becomes possible as a later saving.
- Any board UI change. The numbers on the cards change by themselves, so no mock changes.

## Anti-goals

- Reaching 80% by counting skimmed files, or by shrinking a scope to what is already read.
- A file dropped from security's scope without a rule that says why.
- Invalidating the ledger of a dimension this spec does not change.

## Approaches

1. **Read everything in a scope that fits the dimension — picked.** Runtime keeps all source files; security drops unmatched frontend files. The share means
   what it says and unmatched files get reviewed. Costs more auditor reading until each repo has caught up.
2. **All source files for both.** Simplest rule, but most of the added security reading would be UI components.
3. **Keep reading matches only, and divide by matches.** Cheapest, but security would look firm after 6 of lookout's 158 files and miss both findings it has.

The user first accepted narrowing both dimensions to the backend, then pointed out that runtime problems also happen in the browser. Runtime therefore stays
wide.

## Design

### D1. Runtime and security stop being grep dimensions

`GREP_DIMENSIONS` (`skills/audit/dimensions.mjs`) becomes `["db"]`. Everything that asks this list then treats the two like `architecture` or `bugs`:

- a `listed` or missing entry is `unread`, whether or not a keyword matches, and is queued as backfill;
- every dispatched file is charged its lines, packed into shards by lines, and deferred when it does not fit;
- the board's estimate for the next deep run (`server/src/rows/repo-state.ts` `backfill`) counts every file without a read.

The existing order stays: `changed`, `dependents`, `unread`, `stale`, `sample`. The census no longer emits `hits` for the two dimensions. `security.grepHits`
stays, because the auditor gets it as a lead and D2 uses it. `RUNTIME_TOKENS` (`census.mjs`) has no other use and goes.

Existing ledgers need no migration: old `listed` entries become `unread` on the next deep run. `budgetPolicy()` (`plan-facts.mjs`) gains `grepDimensions`, so a
next-run preview saved under the old rule reads as stale, not as a mismatch.

### D2. Scopes

**Runtime:** unchanged. All source files, the entry points and the schema files.

**Security:** all source files, env files and keyword matches, **minus** a file for which all three hold:

1. it is under a folder in `boundary.feDirs`;
2. it is not under a folder in `boundary.beDirs` (a folder can be both, for example a full-stack package);
3. it is not in `security.envFiles` and matches no security keyword.

Three kinds of file are not removed either, because folder detection calls their folder a frontend although they can be server code:

- one whose nearest `package.json` (going up from the file to the audited root) lists a full-stack framework in `dependencies` or `devDependencies`: `next`,
  `nuxt`, `@sveltejs/kit`, `astro` by exact name, or any `@remix-run/` package. A manifest that exists but cannot be read counts as listing one;
- one whose nearest `package.json` is inside the frontend folder and lists a backend framework: a server package in a frontend workspace. The root's manifest
  does not count here, because in a single-package repo it lists the backend of the whole repo;
- one in a folder that has no frontend name (`client`, `frontend`, `web`, `ui`) and whose own `package.json` does not list a frontend framework by exact name.
  Folder detection searches the raw text, so a description or `eslint-plugin-react` is enough for it. This includes a folder named `app`: in Rails, Laravel
  or Flask that is the server.

(The second kind, the walk up from the file and the exact names were added after the branch review, which found server packages dropped without them.)

The check is local to the security scope. `boundary` itself does not change, because `fe-be` uses it. An entry point that leaves the scope can still be read on
the quick tier; that read earns no ledger entry.

If `beDirs` is empty or the census `boundary` section failed, nothing is removed. A failed `boundary` section must not make the security scope unavailable. The
scope is then wider for that one run and narrows again on the next good one, which is accepted.

*(My call.)* The chat agreed on "backend files plus matches". This rule also keeps files outside both folders, such as `shared/`, `scripts/` and `bin/`. Folder
detection goes by names and dependencies, so listing what is *removed* means a folder nobody detected is still reviewed. The cost in lookout is 9 files.

**Browser keywords.** `GREP_NEEDLES` (`census.mjs`) gains `innerHTML`, `insertAdjacentHTML`, `postMessage`, `localStorage`, `sessionStorage` and
`document.cookie`. They are literal and case-sensitive like the existing six, and appear as new `security.grepHits` keys.

Entries for files that leave the scope are pruned by the existing rule in `applyRun`. An open finding on such a file goes through the existing `recheck` route:
one skeptic re-check per deep run for as long as it stays open. That is accepted, also for new findings the auditor makes there (D4).

### D3. Runtime applies to frontend-only repos on the deep tier

On the deep tier `runtime` runs when `boundary.beDirs` **or** `boundary.feDirs` is non-empty, or `db` is applicable (SKILL.md §2). Today a frontend-only repo
skips it. The quick tier keeps today's condition, because its reading rule lists server files only. When that condition fails but `boundary.feDirs` is
non-empty, the quick run's skip reason is `not checked: runtime in a frontend-only repo needs a deep run`. The `not checked: ` prefix keeps the last measured
score standing; a plain reason would overwrite it with "not applicable".

### D4. The auditors' contract (`references/dimensions.md`)

Only the `runtime` and `security` sections change. The shared *Severity rubric* must not: every dimension's rubric hash includes it.

**`runtime`**

- *Role*: the running system is the server **and** the browser client. A client finding names the screen or interaction it hits, and the data size or duration
  at which it starts to hurt.
- *What to look for* gains:
  - **Blocked main thread:** heavy synchronous work during render or input, or a list rendered whole although it grows with stored data.
  - **Requests nobody controls:** no timeout, not cancelled when the user leaves or the input changes, retried without backoff or limit.
  - **Too much traffic:** polling that continues while the page is hidden or overlaps itself, request waterfalls, the same data fetched again on every render.
  - **Live connections:** a stream or socket that cannot notice a silent peer, or reconnects without backoff.
  - **Client growth:** state, caches or browser storage that grow for as long as the page stays open, with no cap.
- *What to look for* ends with the border to other dimensions: a swallowed error, a wrong fallback, an older response overwriting a newer one, or a listener
  never removed is `bugs`. A response shape the two sides disagree on is `fe-be`. Report it here only when the harm is time, load or growth.
- *Census fields* gain `boundary.feDirs`, also in `EXCERPT_FIELDS` (`dispatch.mjs`).

**`security`**

- *What to look for* gains: untrusted data written as HTML in the browser, a `message` handler that does not check the sender's origin, and credentials or
  tokens kept in browser storage or in cookies that scripts can read.
- *Census fields* lists the six new `grepHits` keys and gains `boundary.feDirs` and `boundary.beDirs`, also in `EXCERPT_FIELDS`.

**Deep tier rule, both sections:** read every file on your list whole. Grep to follow a pattern to its siblings. Never read files the dispatch says were
deferred. The quick-tier rules stay as they are. The runtime rule's keyword list goes, because every source file is on the list.

`security` also greps the frontend folders for sinks the census keywords miss and reads what it finds there, because unmatched frontend files are not on its
list. It skips this when either folder list is empty or absent, because then nothing was removed.
Only the auditor of an unsharded dispatch or of shard 1 does this; the rule says so by the frame's `Shard <k> of <m>` line. Those reads earn no ledger
entry, because the files are outside the scope.

Changing the two sections changes their rubric hash, so existing runtime and security reviews become `stale` in every repo. That is wanted: they were made
without the browser checks. Unread files still come first, and other dimensions are not affected.

### D5. Dispatch and auditor text

`SKILL.md` §3 and `agents/auditor.md` describe the grep rule for `db`, `runtime` and `security`. Both now name `db` only.

### D6. A skipped sample keeps its review

In `buildEntries` (`record.mjs`), a dispatched `sample` file that was not read to threshold keeps its prior entry when that entry is a `read` and still valid.
This is what `unread` files with a valid `read` already get. The old date stays, so the file is among the first of the next sample. The evidence batch already
has a reason for it, `prior_read_kept`. This applies to every ledger dimension.

`dependents` keep today's behaviour and become `listed`: something they rely on changed, so their review really is due. `architecture`, `fe-be` and `security`
have no dependents since #431, so for them this closes the whole gap. The other dimensions, runtime included, can still lose share to unfinished dependents.

### Docs to update in the same change

`docs/subsystems/coverage-json.md`, `docs/subsystems/run-json.md`, `skills/audit/references/scope-buckets.md`, `references/report.md`, and the census table and
paragraph in `SKILL.md` §1. The builder greps for "grep dimension", "non-hit" and "`db`, `runtime`" to find the rest.

## Cost

Measured on 2026-12-28 with today's census. "Full pass" is the fewest deep runs that can queue every line once at 36,000 lines per dimension. Changed files use
the same budget, so an active repo takes longer.

| Repo | Runtime files / lines | Full pass | Security files now → new | New lines | Full pass |
|---|---|---|---|---|---|
| lookout | 159 / 14,043 | 1 run | 158 → 90 | 8,155 | 1 run |
| ixray | 186 / 30,449 | 1 run | 185 → 83 | 19,792 | 1 run |
| audit-manager | 242 / 36,383 | 2 runs | 239 → 151 | 26,985 | 1 run |
| claude-agents-dashboard | 399 / 76,996 | 3 runs | 398 → 187 | 54,035 | 2 runs |
| backlog-manager | 558 / 113,820 | 4 runs | 557 → 260 | 68,594 | 2–3 runs |

While catching up, each of the two dimensions can use up to nine auditors per run. Afterwards a run reads changed files, runtime's dependents and the
15% sample.

The browser keywords also lengthen the quick tier's security list, which reads every keyword match: about 25 more files in backlog-manager.

**Scores will probably drop at first.** Newly read files and the browser checks bring new findings, and until then the score only knows findings from files
somebody read.

## Risks

- **Auditors may not finish their lists.** On 2026-12-27 lookout's architecture auditors were handed 81 files and left 45 below the read threshold. The cause is
  not known. Unfinished files are queued again, so the share still climbs, but in more runs than the table says. The acceptance check measures this.
- **A client security problem with no keyword** is outside the queued scope. The browser keywords and the auditor's own grep reduce this; they do not remove it.
- **Server code in a folder named like a frontend** (`web`, `ui`, `client`, `frontend`) with no framework from D2's list loses its unmatched files from
  security once the repo also has a separate backend folder.
- **A sample file that auditors keep skipping** is sampled again every run and uses up part of the 15%. Its review stays valid, so nothing is lost but rotation.
- **Old reviews still count as read.** `readShare` includes entries made under an older rubric, so runtime can look firm before every file has had the browser
  checks. This is how every rubric change works today.

## Tests

Behaviour to cover; the plan lists exact cases.

- **Planner:** an unmatched `listed` file is `unread` in `runtime` and `security` and is charged its lines; `db` keeps the grep rule. Existing tests that use
  `security` as their example of a grep dimension move to `db`.
- **Security scope:** an unmatched frontend file is out; a matched one is in; an unmatched env file in a frontend folder is in; a file in a folder that is both
  frontend and backend, or whose nearest `package.json` lists a full-stack framework, is in; a name-only `app/` is in; `shared/` and `scripts/` are in; with no
  `beDirs`, or with a failed `boundary` section, all source is in.
- **Census:** each new keyword is found, and `innerHTML` does not match `dangerouslySetInnerHTML`.
- **Record:** an unread sample with a valid `read` keeps its entry and date; in `db`, one with a `listed` prior stays
  `listed`; an unread dependent becomes `listed`.
- **Rubric hash:** only `runtime` and `security` change.
- **Quick run in a frontend-only repo:** a measured runtime entry survives a skip with the `not checked: ` reason.
- **Preview:** one saved before this change is stale.
- **Board:** the next-run estimate for `security` and `runtime` counts every file without a read; `db` counts only never covered files.

## Acceptance

1. Before any audit: run the census and the planner on lookout. No runtime or security file without a `read` entry may be in `sample` or `skipped`, and
   nothing is `deferred`. The rubric change makes every prior read `stale`, so `sample` and `skipped` are expected to be empty on this first plan.
2. By hand after merge, because it spends real tokens: one `/audit deep runtime,security` on lookout. Record the read share, files handed out against files
   read, and tokens per dimension. Target: both at 80% or more after at most two runs. If not, look at why auditors leave files unread before changing anything
   else.
