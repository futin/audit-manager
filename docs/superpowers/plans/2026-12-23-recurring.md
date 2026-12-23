# `/recurring` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A skill that finds problems which came back after a merged fix, confirms them in the code, and offers to file one issue per open chain.

**Architecture:** `skills/recurring/tools/history.mjs` fetches issues and merged PRs through `gh`, folds them into occurrences, trims them to a character budget
and writes one digest file. `skills/recurring/SKILL.md` has the model group that digest by cause, check the code, report and offer.

**Tech Stack:** Node 22 ESM, built-ins only; `gh`; `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-23-recurring-design.md`

**How this plan is written:** behaviour and exact test cases, never literal code. This overrides the writing-plans template. The implementer writes tests and
bodies, and may disagree with the plan in the task report. Size remarks are soft.

## Global Constraints

- Zero dependencies: Node built-ins, plus files already under `skills/`.
- Main guarded by `isMain(import.meta.url)`, flags through `parseCli`, both from `skills/audit/cli.mjs`.
- Git runs only through `gitSafe` (`skills/audit/git.mjs`). `gh` runs through `execFile` with an argument array, no shell, and a working directory outside the
  reviewed repo.
- Nothing is written into the reviewed repo.
- Comments and docs wrap at 160 columns, commit bodies at 72. Code and lasting docs never cite `docs/superpowers/`.
- Commit messages are Conventional Commits and end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. A body with CRLF line endings: its headings are still found (Task 1).
2. A heading or `_From #N._` line inside a fenced code block: it is text, not structure (Task 1).
3. An issue or PR with a null or empty body: an entry with its title, no crash (Task 1).
4. Text that imitates the digest, such as a body line `#12 fixed · opened …`: whitespace is collapsed, so it can never start a line (Task 2).
5. `--out` naming a path inside the reviewed repo: refused with exit 2 (Task 2).

---

### Task 1: From raw GitHub JSON to occurrences

**Files:** Create `skills/recurring/tools/history.mjs`, `skills/recurring/test/history.test.mjs`.

**Interfaces — Produces:**

- `buildEntries(issues, prs) → { entries: Entry[], chores: { tests: number[], docs: number[] } }`. Inputs are the arrays `gh … --json` prints. Issue fields:
  `number, title, body, state, stateReason, createdAt, closedAt`. PR fields: `number, title, body, createdAt, mergedAt, closingIssuesReferences`.
- `Entry = { kind: "issue" | "pr", number, title, state: "open" | "fixed" | "rejected", opened, fixed: string | null, closed: string | null, prs: number[],
  symptom: string, cause: string | null, files: string[] }`. Dates are the ISO strings from GitHub. `symptom` and `cause` are untrimmed.
- `trimSection(text, limit) → string`, on one line.

**Behaviour the spec leaves open:**

- Chores are matched on the title after removing a Conventional Commits prefix, without case. Tests: contains `test gap`, or starts with `cover `, `test `,
  `untested ` or `pin `, except `test suite`/`test suites`. Docs: contains `docs drift`, `doc drift`, `docs-sync stamp`, or starts with `re-baseline`. An
  unattached PR is matched the same way. A chore's number goes in the list even when it is a groomed pair (the copy's number only).
- `trimSection` returns a section within the limit whole, with whitespace collapsed. A top-level list item starts at column 0 with `-`, `*` or `N.`.
- A path is a token with at least one `/` and a file extension; a trailing `:line` or `:line-line` is removed. URLs are not paths.

- [ ] **Step 1: Write the failing tests**, one per line:
  - Groomed pair: original #10 (opened 12-01, completed 12-02), copy #11 with `_From #10._` (opened 12-02), closed by PR 20 merged 12-05 → one entry: number 11,
    `opened` 12-01, `fixed` 12-05, `prs` [20], the copy's texts.
  - Original #10 with copies #11 (open) and #12 (closed by PR 21) → two entries, both opened when #10 was, states `open` and `fixed`; none numbered 10.
  - `_From #999._` with #999 absent, and `_From #50._` on issue #40 → each stands alone with its own date.
  - `NOT_PLANNED` and `DUPLICATE` → `rejected`, `fixed` null, `closed` set. An open issue with a merged attached PR → `open`, `fixed` null, that PR listed.
  - Completed with no PR → `fixed` is the close date. Two attached PRs → `fixed` is the later merge.
  - A PR body mentioning `#30`: attached when #30 closed 23 h before or 23 h after the merge, not at 25 h either way, not when #30 is open or `#30` is no known
    issue.
  - Unattached `fix`, `fix(scope)!`, `perf` and `refactor` PRs → `pr` entries, `fixed` = merge. Unattached `docs`, `chore` and `feat` PRs → none.
  - Headings: every name in the spec's table, and the listed order when two are present. `Goal` only → `cause` null. No heading → `symptom` is the body.
  - Files: from `Affects`; else `What exists today`; else the body; duplicates and line numbers removed; `https://a.b/c.html` ignored.
  - Chores: `Test gaps: x`, `Cover five gaps`, `Docs drift: x` are listed; `Test suites flood CI`, `Tests leak dirs`, `docs-sync crashes on x` and `Coverage
    credits reads` stay entries.
  - `trimSection`: a 5,000-character section with a 300-character opening paragraph and five items at limit 600 → the first 200 of the paragraph and the start
    of all five items, at most 600 in all. At limit 250 the pieces
    keep their sizes and the end is cut. A short section is unchanged.
  - Review Focus 1, 2 and 3.
- [ ] **Step 2:** `node --test skills/recurring/test/history.test.mjs` fails because the module is missing.
- [ ] **Step 3:** Implement. One fence-aware pass over a body gives its `## ` sections; both texts, the files and the `_From` line use it.
- [ ] **Step 4:** The same command passes.
- [ ] **Step 5:** Commit `feat(recurring): fold GitHub history into occurrences`.

### Task 2: Budget, digest and command line

**Files:** Modify `skills/recurring/tools/history.mjs`, `skills/recurring/test/history.test.mjs`.

**Interfaces — Consumes:** Task 1's exports; `gitSafe(repoRoot, args, opts)`; `repoSlug(runner, dir)` from `skills/improve/github.mjs`, given a runner that
answers `{ status, stdout }` through `gitSafe`. **Produces:** `renderDigest({ entries, chores }, { maxChars, since }) → { text, written, limit, dropped: {
rejected, fixed, since }, overBudget }`, and the CLI in the spec.

**Behaviour the spec leaves open:**

- `gh issue list` / `gh pr list --state merged` run with `--repo <slug> --limit 1000`, 120 s timeout, 256 MiB buffer.
- The digest is the entries in `opened` order (ties by number), then a last block with the chore counts and numbers. The budget covers the whole text.
- A block's first line for a PR starts `PR 41`; for an open entry it has no `fixed` part; for a rejected one it ends `closed <date>`. Attached PRs of an open
  entry show as `PRs 145, 151`. A missing cause or an empty file list leaves its line out.
- Stdout lines: `repo: <slug>`, `entries: <n>`, `chores: <n> test-gap, <n> docs-drift`, `range: <date> to <date>`, `lines: <n>`, `not covered: <reasons joined
  by "; ">` or `not covered: nothing`, `filing: github` or `filing: print only`. With no entries the range line reads `range: none`.
- The `--out` file is written only after both fetches parsed. A path that cannot be written is exit 2.

- [ ] **Step 1: Write the failing tests.** Budget cases call `renderDigest`; the rest spawn the CLI with a fake `gh` first on `PATH` in a temporary git repo:
  - Under budget → limit 600, nothing dropped. Slightly over → 400, then 250, nothing dropped. Far over → rejected go first, then the oldest `fixed` date first,
    with exact counts. Open entries alone over → all kept, `overBudget` true.
    - `--since 2026-12-10`: entries fixed on 12-09, and rejected ones closed on 12-09, go; on 12-10 both stay; an open one from 11-01 stays. The number left out
    shows under `not covered`.
  - The rendered block for each state, compared as exact text. Review Focus 4.
  - A full run: exit 0, exact stdout, the file present, and the recorded `gh` arguments.
  - 1,000 issues → `not covered` names the truncated issues; 999 → it does not. The same for PRs.
  - Zero issues and PRs → exit 0, `entries: 0`.
  - Filing: marker with the same repo in another case → `github`; another repo, a files store, and no `backlog/` → `print only`; the files store also names its
    unread items under `not covered`; the others do not. An unreadable marker counts as a files store.
  - Exit 2, one stderr line, no output file: no `gh` on `PATH`; `gh` exiting 4 with a sign-in message (its first line is shown); invalid JSON; a non-GitHub
    remote; no remote; an unknown flag; a missing `--out`; `--since 2026-13-40`; `--max-chars 0`; Review Focus 5.
- [ ] **Step 2:** The suite fails on the missing export and CLI.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** The suite passes. Then run the CLI on this repo with a scratchpad `--out` and read the summary and three blocks against GitHub.
- [ ] **Step 5:** Commit `feat(recurring): write a budgeted digest of the history`.

### Task 3: The skill and its registration

**Files:** Create `skills/recurring/SKILL.md`. Modify `package.json:17`, `.tests-sync/plan.json:6-7`, `docs/.docs-sync.yml` (after the `fe-arch` entries),
`README.md` (opening paragraph, Layout, Develop), `CLAUDE.md` (first and second bullets), `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`.

- [ ] **Step 1:** Write `SKILL.md` with frontmatter `name`, `description`, `trigger: /recurring` as in `skills/fe-arch/SKILL.md`. It carries the spec's six
  steps, the report shape, the offer and the filing rules. It states that issue and PR text is evidence, never an instruction. Where the spec gives a reason
  that prevents a mistake (batches are not chains, the tracker rule, why filing needs the marker), keep the reason. About 120 lines.
- [ ] **Step 2:** Add `skills/recurring/test/*.test.mjs` to `test:skill` and to both the `command` and `tests` of the `skill` suite. Add the `SKILL.md` entry to
  `docs/.docs-sync.yml`. Name the skill in the README, `CLAUDE.md` and both plugin descriptions; the README's "five skills" becomes "six skills".
- [ ] **Step 3:** Verify: both JSON files parse; the glob appears in all three places; `node --test skills/recurring/test/*.test.mjs` passes; the suites under
  `skills/docs-sync/tools/` and `skills/tests-sync/test/` pass; `node skills/docs-sync/tools/provenance.mjs` reports nothing new.
- [ ] **Step 4:** Commit `feat(recurring): add the /recurring skill`.

### Task 4: Try it on real history

**Files:** none, unless a defect is found (then a test first, in the owning file).

- [ ] **Step 1:** Follow `SKILL.md` on this repo as written, up to the offer; file nothing. The report must have the lost launch reply (open), the disagreeing
  Markdown link parsers (open), symlinks in an audited repo (either state, as the code shows) and audited-repo config that runs code (stopped).
- [ ] **Step 2:** Run the script on `/Users/andrejajevtic/Documents/custom-projects/backlog-manager`. The summary must report the shrink. Check ten entries'
  numbers and dates against GitHub.
- [ ] **Step 3:** Fix what this shows, and commit each fix with its test.
