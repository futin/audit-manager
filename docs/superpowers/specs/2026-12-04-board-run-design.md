# Board Run — start audits and `/improve` loops from the State page, and follow them on their cards

Status: draft, 2026-12-04. Mocks: [`State.dc.html`](../../design/mockups/State.dc.html) and
[`StateRunModal.dc.html`](../../design/mockups/StateRunModal.dc.html)
(canvas "Audit Manager", page `Audit board — current`, boards State and StateRunModal). Where this spec and a mock disagree, the spec wins; every known
difference is a `BR` row in [`00-mock-audit.md`](../../design/mockups/00-mock-audit.md).

Depends on the `/improve` loop ([its spec](2026-12-04-improve-loop-design.md), branch `docs/improve-loop-spec`; code on `claude/improve-loop-952bff`). This
spec is built **after** `/improve` merges, and its driver additions (§7) are changes to that code.

## 1. Intent

Today the State page tells you where a repo stands and gives each dimension a `/audit <dim>` chip to copy. Everything after that happens in a terminal:
type the command, wait, commit the `audits/` files, open a PR, merge it, pull. The `/improve` loop automates the "raise a score" half of that, but it is
still typed. The owner wants the board to be where this starts and where it is watched: pick a dimension (or the whole repo), choose a quick or deep
measurement or an improve loop, press Run, and see on the dimension's own card what is happening — which step, which round, which PR — until it lands.

Why now: the docs run on 2026-12-04 (D 52 → A 100 over PRs #100–#107) was done by hand and showed the shape; `/improve` turns it into a loop; this puts a
button on it. The board stays the read-only window it is today, plus the one action of asking the machine to start a run.

### Goals

- A **Run** button on every dimension card and one on the State summary, opening one modal with two tabs: **Measure** (an audit) and **Improve** (a loop).
- Measure takes any set of dimensions (or all, recon picks), Quick or Deep, and the `serial` / `full` options; the result lands on `main` through an
  audits-only PR, merged when green.
- Improve takes one dimension, a target (letter or score, default 100) and a round budget (1–5, default 3), and starts `/improve` as typed.
- Pick where it runs: **Dashboard** (headless, in claude-agents-dashboard) or **Desktop** (the Claude desktop app, as backlog-manager launches). Model and
  effort are picked on Dashboard (the desktop app uses its own). Loops are Dashboard only.
- Follow it on the card: a live box above the card's Run button with the head ("Improving · 2 of 5", "Auditing · deep"), elapsed time, the score trail
  across rounds, the running round's steps, a **Session** button and a **PR** button. A whole-repo or several-dimension run shows one box under the summary facts and none on
  the cards (changed 2026-12-10: eight copies of one session read as eight sessions).
- Say why a run cannot start **before** the click (auto-merge off, a run already going, the dashboard not answering), not after.
- After a merge, the new record is visible on the board without the owner pulling by hand, when that is safe.

### Non-goals

- Several dimensions in one improve loop (the `/improve` spec's non-goal stands).
- A Stop button. The owner decided (2026-12-04) the board shows no Stop anywhere. A loop, and a Measure once its driver ships, is stopped from a
  terminal with the loop's own stop command, `node <installed skill dir>/loop.mjs abandon --loop <loop dir>` with both paths in full, which the driver
  records in `loop.json` as `stopCommand` and the box's Session hover shows (§7.7): the dashboard stops only sessions it spawned and still
  holds, and the round sessions and the detached driver are not those. A Measure still auditing is stopped in its own session.
- `/docs-sync` or `/tests-sync` as their own board actions; they run inside a docs or tests improve round when the specialist calls them.
- Starting runs on another machine, or from the Overview. One repo, from its State page, on this Mac.
- A history of launches. The board shows the running run and each dimension's last ended run until dismissed; the record of what happened is the run
  records and PRs, as today.
- Resolving PR conflicts from the board.

### Anti-goals — failure even if it works

- The board writing into an audited repo, or running `git` / `gh` itself. It stays read-only over `AM_PROJECTS_ROOT`; every write to a repo is the host
  side's (the session or the driver).
- A free-text prompt or any user string reaching the session. The prompt is composed server-side from validated choices only.
- An audit result that does not land on `main` (a record left on a branch commit is orphaned by the squash: see `/improve` §3). Measure must end in a
  merged audits-only PR, or in an open one the owner merges.
- Two runs on one repo at once. One run per repo, enforced before the spawn and again by the skill's preflight.
- A box that lies: a run the board can no longer see (driver gone, session ended without a result) must read as lost, never as still running.

## 2. Constraints

- **The board is in Docker** with the projects tree mounted read-only and `AM_HOME` read-write (`docs/subsystems/board.md` §Invariants). It cannot start
  a host process, see host pids, or reach GitHub. Whatever it learns about a run comes from files under `AM_HOME` and from the dashboard's HTTP API.
- **claude-agents-dashboard** is the only way the board starts anything. Its `POST /api/spawn` takes `project` (a dashboard project `dirName`, a membership
  check against its recent/pinned list, never a path), `prompt` (≤ 4000 chars), `model`, `effort`, `permissionMode`, `surface` (`dashboard` | `desktop`), and
  answers with the session id; a desktop launch runs a short first turn headless, then hands over to the app with `claude://resume?session=<id>`
  (dashboard `docs/subsystems/spawn.md` §Launching in the desktop app). `GET /api/health` publishes `spawnAvailable` and `desktopAvailable`.
  backlog-manager reaches it from Docker at `http://host.docker.internal:4173` (`BM_AGENTS_URL`).
- **`/improve`'s rules hold**: headless sessions never push; the driver does every push, PR and merge; preflight refuses before anything is spent; the loop
  state is `$AM_HOME/improve/<loopId>/loop.json`.
- **`skills/` rules** (`CLAUDE.md`): zero-dependency Node ESM, `isMain`, `parseCli`. The board imports skill modules only through `server/src/skill/skill.ts`.
- **The repo squash-merges**; `main` is PR-only with required checks; PR bodies come from `.github/pull_request_template.md`.
- **Host guard, loopback, tailnet**: a new write route sits behind the same Host guard as every route. Anyone who can reach the board can now spend
  tokens; that is the same exposure backlog-manager's dispatch already has, and the dashboard's own write gate still applies to the spawn.

## 3. Approaches

| | How a click becomes a run | Trade-off |
|---|---|---|
| **A — a dashboard session types the command** (picked) | Board API → dashboard `POST /api/spawn` with a slash command; the session runs the skill, whose preflight refuses or starts the work | backlog-manager's proven pattern, smallest build, Desktop comes free; costs one short session per start |
| B — the dashboard runs the driver | A new dashboard endpoint starts `node loop.mjs …` directly | No starter session, but a "run this process" HTTP endpoint in another project: new security surface and cross-repo coupling |
| C — audit-manager's own host runner | A small always-on host process watches `AM_HOME/requests/`; the board drops a file | Works without the dashboard; a new daemon to install and keep alive; biggest build; Desktop still needs the dashboard |

The owner picked **A** (2026-12-04): same pattern as backlog-manager, and the refusals stay in one place, the skill's preflight.

## 4. What the owner decided

From the canvas rounds and questions of 2026-12-04, as decided:

1. **Measure result**: a fresh worktree at `origin/<default>`, the audit there, an audits-only PR, squash-merged when every check is green. With auto-merge
   off for the repo, the PR stays open for the owner to merge (the modal says so before the click).
2. **Surface is picked at launch**: Dashboard | Desktop. Loops are Dashboard only (Desktop is shown disabled on the Improve tab).
3. **The modal has two tabs**, Measure and Improve, plus Model and effort pickers. `/docs-sync` alone is not started from the board.
4. **Tracking lives on the dimension card**: a box above the card's Run button. Every card keeps its Run button; while any run goes on the repo, every Run
   button is greyed (the running card's too). A loop of N rounds keeps the same box: head "Improving · 2 of 5", the steps of the running round
   repeat each round in the driver's order — audit + fix › audits PR › fix PR, each PR step covering its checks and its merge — and the score trail
   grows. *(Owner, after the builder check: one session audits and fixes, so the track follows the driver rather than the first draft's
   audit › PR › fix › PR › merge.)*
5. **Buttons, not links**: everything clickable in the box is a button. **Session** opens the run where it was started — the dashboard for a Dashboard run,
   the desktop app for a Desktop run — so a box has one Session button, never both. **PR #n** (with an arrow) opens the PR on GitHub, beside Session on
   the same line.
6. **No Stop anywhere.** A loop is stopped from a terminal (`loop.mjs abandon --loop <dir>`, §7.7); `board.md` and the Session button's hover say so. *(Owner,
   after the builder check showed the dashboard cannot stop the driver's round sessions: terminal only, no stop file.)*
7. **Whole-repo (or several-dimension) Measure**: started from the summary's Run; it draws no box on the cards (changed 2026-12-10: eight copies of one
   session read as eight sessions), only one box under the summary facts: "Auditing the whole repo · deep", how many dimensions, "one PR", steps, elapsed, Session, PR.
8. **Improve is one dimension per loop.**
9. **Pull gap**: after a merge the host side fast-forwards the checkout's local default branch when that is safe; otherwise the box says
   "merged · pull to see it".
10. **Desktop launch**: as on backlog-manager, the session starts at once and its first turn ends with a short plan; the owner says go in the app.
11. **Runs typed in a terminal show too.** A typed `/improve` already leaves `loop.json`; a typed `/audit` leaves a small trace record in `AM_HOME`
    (§7.6), so the board draws its box and greys the Run buttons while it runs, instead of seeing nothing until the record lands.
12. **Sequencing**: the driver additions (§7) belong to this spec and are built after `/improve` merges; the `/improve` draft is not touched.

## 5. How a run starts

```
State page ─Run─▶ modal ─Run─▶ POST /api/rows/:row/launches ─▶ dashboard POST /api/spawn ─▶ session types the command
                                     │ writes AM_HOME/launches/<launchId>.json            │ improve skill: preflight
                                     ▼                                                     ├─ refused → writes the reason into the launch record
                               box: "Starting…"                                            └─ starts the work → writes loopId into the launch record
```

**The routes.** `/api/rows/:row/runs` already serves audit records, so launches get their own paths:

| Route | Answers | Errors |
|---|---|---|
| `POST /api/rows/:row/launches` (body below) | 200 `{ launchId }` | 400 a field outside its vocabulary; 404 unknown row; 409 with a code (below); 502 the dashboard refused the spawn |
| `GET /api/rows/:row/live` | 200 the run view: `{ live: boolean, repo: Box \| null, dims: { <dim>: Box }, allowAutoMerge: boolean \| null }` | 404 unknown row |
| `POST /api/rows/:row/live/dismiss`, body `{ launchId }` or `{ loopId }` | 204 | 400; 404 unknown row or id; 409 `run-live` when that run is still live, except a Desktop launch at `starting` and an audit with no beat for 5 minutes (§6) |
| `GET /api/agents/health` | 200 `{ reachable, spawnAvailable, desktopAvailable }` (all false when unreachable) | — |

`Box` is the §6 table's row as data (`state`, `head`, `sub`, `steps`, `stepAt`, `trail`, `elapsedFrom`, `reason`, `session`, `prs`). The launch body
`{ kind: 'measure' | 'improve', surface, model, effort, … }`:

- Measure: `dims` (`null` = all, recon picks, or a non-empty list of `DIMENSIONS` names, none `not-applicable` in the row's state), `depth`
  (`quick` | `deep`), `serial` (boolean), `full` (boolean, only with `deep`).
- Improve: `dim` (one `DIMENSIONS` name, applicable, score below 100), `target` (1–100, above the current score), `rounds` (1–5); `surface` must be
  `dashboard`.
- `model` and `effort` from a fixed list in `shared/` (the dashboard's own vocabulary); anything outside it is a 400. On `desktop` both are absent
  (the desktop app uses its own); a value there is a 400.

Every field is checked against a closed vocabulary; the row id is matched against the registry as today, never turned into a path. Refusals, each a 409
with a code the client branches on (`shared/errors.ts`) and the message the modal shows:

| Code | Message |
|---|---|
| `run-live` | "<what> is running on this repo: one run at a time" |
| `agents-down` | "The dashboard on this machine did not answer, so nothing can be started from here. Copy the command and type it instead." |
| `desktop-unavailable` | "The desktop app is not available to the dashboard: run on Dashboard" |
| `project-unknown` | "open this repo once in Claude Code, or pin it in the dashboard" |
| `permission-ceiling` | "The dashboard's permission ceiling is below auto: raise it in the dashboard to run from the board" |

`<what>` names the live run as the mock's greyed Run does: the dimension (`tests`) for a loop or a one-dimension Measure, "An audit of the whole
repo", "An audit of <n> dimensions", or "An audit typed in a terminal". `spawnAvailable: false` answers
`agents-down`. The server then:

1. Writes `AM_HOME/launches/<launchId>.json` (temp file + rename, as settings): `schema` 1, `launchId` (`<YYYYMMDDTHHMMSS>-<6 hex>`), `row`, `repo` (the
   registry path), `kind`, the validated choices, `surface`, `command` (the exact prompt), `status: 'starting'`, `startedAt`, `updatedAt` (set again by
   every writer on every write, §7.5).
2. Composes the prompt server-side (§5.1) and calls `POST /api/spawn` with the row's dashboard project, the prompt, model, effort, surface, and the
   permission mode `/improve` already uses for its sessions (`auto`).
3. On success records `sessionId` in the launch record; on any dashboard refusal deletes nothing, sets `status: 'failed'` with the dashboard's reason, and
   answers 502 with that reason in plain words (backlog-manager's `desktopSpawnError` is the model).

### 5.1 The commands the session types

- Measure: `/improve measure [deep] [serial] [full] [<dims>] --launch <launchId>` — the `/audit` grammar's words, in its order, behind a new `measure`
  form of the improve skill (§7.1). *Author's call:* a form of `/improve`, not a new flag on `/audit`, because the PR and merge are the driver's and
  `/improve` owns the driver; `/audit` stays a local, read-only measurement.
- Improve: `/improve <dim> to <target> max <rounds> --launch <launchId>`, the `/improve` grammar plus the launch id.

`--launch <id>` is how the session reports back: the skill writes `status: 'refused'` with its preflight line, or `status: 'started'` with the `loopId`,
into that launch record. A typed `/improve` without `--launch` behaves exactly as the `/improve` spec says.

The modal's command chip shows the command without `--launch` (the copy for typing it by hand when the dashboard is down). A typed `/improve measure`
without `--launch` makes its own record (`origin: 'typed'`, `kind: 'measure'`) once its preflight passes and from then on uses that id as its
`--launch`, so the board sees it and the one-run gate holds while it audits; tested with the Measure form cases (§9).

## 6. What the board reads

The server builds a **run view** per row from two places under `AM_HOME`, and nothing else:

- `launches/*.json` — the board's own launch records (the only files this spec lets the board write, besides `settings.json` and `registry.json`).
- `improve/<loopId>/loop.json` — the driver's state, found through the launch record's `loopId`, or for a loop typed by hand, by `repo`.

**Liveness.** The board cannot see host pids. Liveness is the one thing the server computes against its own clock (the container shares the host's):
it compares `beat` and `startedAt` to now, and stamps `startedAt` and the launch id. `board.md`'s "The server computes nothing against its own clock"
gains that exception (§12). The driver rewrites `loop.json`'s `beat` (ISO time) at least every 60 s while it runs (§7.3). A run is
**live** while its launch record is `starting` or `started`, has no `outcome` and no `dismissedAt`, and, once a `loopId` is known, its `loop.json` has
no `outcome` and a `beat` younger than 5 minutes (a `loop.json` without `beat` — written by a driver older than §7.3, or before its first beat — is aged
from its `startedAt`). A launch record or loop with an `outcome` is ended: never live, never lost. A record that does not parse or has another
`schema` is skipped (the run view logs it once). A loop whose beat is older than 5 minutes is **lost**: the box reads "Lost" with the reason "no word from the
run for N min" and Session, and the repo's Run buttons come back.

Before its driver exists a Measure has no `loop.json`, so its launch record carries the beat: the session writes `started` with `phase: 'audit'` as soon as its
preflight passes, and the audit rewrites the record's `beat` at every step boundary and checkpoint (§7.6), with the typed audit's 30-minute window. A Measure
still auditing, or a typed audit, whose `beat` is older than 5 minutes stays live, but its box adds "no word from the run for N min" and a ×: the terminal may
be closed, so the owner can release the repo at once instead of waiting out the window. A Dashboard launch still `starting` after 10 minutes is lost. A Desktop
launch still `starting` is never lost — the session waits for the owner's go — and its box reads "Waiting for you in the app" with Session and ×; dismissing it
releases the repo, and a later go in that session is refused by the skill ("this launch was dismissed on the board"), which starts nothing when its launch
record has `dismissedAt`. *(Author's calls: the windows, tune at build; the Desktop wait.)* The skill's own "no live run" preflight reads the same launch
records, not only `loop.json` pids, so a Measure still auditing or a typed audit blocks a typed `/improve` too; it skips the record named by its own `--launch`.
The server creates launch records under a per-repo lock (one process serves the board): of two simultaneous `POST`s the first to take the lock writes its record
and spawns, the second sees it live and gets the 409.

**One run per repo.** A repo has at most one live run: a live launch record (the board's, or a typed `/audit`'s trace, §7.6), or a live `loop.json` for
the repo however it was started (a loop or an audit typed in a terminal greys the board's Run buttons too).

**Typed `/audit`.** A trace record (`origin: 'typed'`, §7.6) draws one more row of the box model: head "Auditing · quick" / "Auditing · deep" with "typed
in a terminal" as its sub line, elapsed, no steps (it ships nothing), Session when the trace carries a session id. Ended: "Audited" with the reason "new
record on the checkout, not committed", or "Failed" / "Lost". Its liveness window is 30 minutes since the trace's last `beat`, not 5: the audit beats at
step boundaries and checkpoints, and a deep fan-out can run that long between them. *(Author's call: the window; the mock has no drawing of this row, see
`00-mock-audit.md`.)*

**The box model** the client draws, per dimension and for the summary:

| Run | Head | Mid row | Steps | Buttons |
|---|---|---|---|---|
| starting | "Starting…" (Desktop: "Waiting for you in the app") | elapsed | — | Session (once the id is known) |
| Measure, live | "Auditing · quick" / "Auditing · deep" | elapsed | audit › PR › merge | Session; PR #n once open |
| Improve, live | "Improving · r of N" | trail of scores per round, elapsed | the running round's: audit + fix › audits PR › fix PR | Session; PR #n of the round's open PR |
| Improve, final audit (`step.final`) | "Improving · final audit" | trail, elapsed | audit › audits PR | Session; PR #n once open |
| Summary box (whole-repo or several-dimension Measure) | "Auditing the whole repo · quick/deep" (all) or "Auditing <n> dimensions · quick/deep"; sub "<n> dimensions · one PR" | elapsed | audit › PR › merge | Session; PR #n once open |
| measured (Measure merged, outcome `merged`) | "Measured" (green) | total time | — | Session; PR #n |
| reached | "Reached <score>" | trail, total time | — | "<k> PRs" (the loop's PRs) |
| stopped (abandoned) | "Stopped" (grey) | trail, total time | — | Session; "<k> PRs" when any |
| needs-human | "Needs you" | trail, total time | — | Session |
| budget / stalled | "Stopped at <score> · budget" / "· stalled" | trail, total time | — | Session; "<k> PRs" |
| opened (Measure, auto-merge off) | "PR open · merge it" (amber) | total time | — | Session; PR #n |
| failed / lost / refused | "Failed" / "Lost" / "Refused" | — | — | Session (when there is one) |

"<k> PRs" opens a short list of the loop's PRs, one "PR #n" button each, from `rounds[].prs` (`{ number, url }`). A lost box's reason is always
"no word from the run for <N> min", N from the last `beat` (or from the record's `updatedAt` when it has none).

Each ended box carries the driver's or the preflight's one-line `reason`, a dismiss ×, and the tone of the mock (green reached, amber needs-human, red
failed). After a merge whose fast-forward did not happen, the reason line reads "merged · pull to see it". The current step comes from `loop.json` `step.at`:
`session` → audit + fix, `pr-audit` → audits PR, `pr-fix` and `ci-fix` → fix PR (hover "fixing a red check" on `ci-fix`). A Measure is on `audit`
until its `loopId` exists, then on PR, then merge once the PR is green and merging. An `opened` box does not count as live: Run comes back. A Measure with no
dimension list (recon picks) draws its box on every applicable card until `loop.json` `dims` is known, then only on those.

An ended box stays until dismissed (× writes `dismissedAt` into the launch record; a hand-typed loop gets a small launch record written on dismiss) or until
the next run on that dimension starts.

**Session.** Dashboard: the dashboard's page for `loop.json` `step.session` (the round's session, §7.2) or, before the loop starts and for Measure's audit
step, the launch record's `sessionId`. Desktop: `claude://resume?session=<sessionId>`. On a loop the hover adds "To stop it, run:" and
`loop.json` `stopCommand` (§7.7). The server sends `AM_AGENTS_TOKEN` as `Authorization: Bearer` on
every dashboard call: from Docker the dashboard sees the board as a LAN peer and refuses writes without it (backlog-manager's `BM_AGENTS_TOKEN` is the
model). The dashboard's base URL as the browser sees it is a setting
(`AM_AGENTS_PUBLIC_URL`, default `http://localhost:4173`), separate from the URL the server calls (`AM_AGENTS_URL`, default
`http://host.docker.internal:4173`).

**Refresh.** While the open repo has a live run, the State view refetches its run view every 5 s; otherwise on the existing triggers (route change,
tab visible). Rows refetch as today, so a merged record appears with the next refresh once it is on the checkout.

## 7. Driver and skill additions (`skills/improve/`)

Built on the merged `/improve` code; each is a task of this spec's plan.

### 7.1 Measure form

`/improve measure …` parses the `/audit` words (`deep`, `serial`, `full`, a dimension list; `full` without `deep` refused: "full needs deep: only a deep audit reads the coverage ledger").
Preflight is `/improve`'s minus the parts that only matter to a fix loop: GitHub remote and `gh` auth, the repo registered, no live run on the repo, and
for a dimension list each name known and applicable. `allow_auto_merge` is **read, not required**: off means the PR is opened and left for the owner.

Then the session (not the driver) runs the audit, so it is the session the owner watches, on either surface. It first runs `loop.mjs measure-id --repo <dir>`,
which mints the `loopId` and the worktree path as `start` does and writes nothing; then a fresh worktree at that path on `origin/<default>` (dependencies
installed as `/improve` §5 does), `/audit` with the given words inside it (`--trusted`, as `/improve` round step 1), the `audits/` files committed on
`measure/<loopId>`. Once its preflight passes it writes `started` with `phase: 'audit'` into the launch record, and the audit beats that record (`/audit --trace
<launchId>`, §7.6). It then writes `<AM_HOME>/improve/<loopId>/measure.json` (`prs.audit { title, body }`, title `docs: add the <day> audit report`, body from
the template, validated as `round.json`'s `prs` is), runs `loop.mjs measure --repo <dir> --loop-id <id> --launch <launchId> <dims…>`, which writes `loop.json`
and spawns the driver detached as `start` does, writes `loopId` into the launch record, and ends its turn. A typed `/improve measure` passes the id of the
record it made (§5.1). The driver's Measure path is the audits-PR path alone: push, open the PR from `measure.json`, wait for every
check, squash-merge when green and auto-merge is allowed, then the fast-forward (§7.4), then `outcome: 'merged'` *(author's call: a new outcome value)*. With
auto-merge off it ends with the PR left open, outcome `opened` *(author's call: a new outcome value)*. A red check ends `failed` (an audits PR has nothing to
fix). `loop.json` gets `kind: 'measure'` and `dims` (the dimensions the record measured); `rounds` holds the one audit.

On Desktop the session's first turn is the dashboard's short kickoff; the audit starts when the owner says go in the app. The box reads "Waiting for you
in the app" until the skill writes `started`. A headless Measure pre-answers `/audit`'s monorepo workspace question as `improve-round` does.

`loop.json` for a Measure: `validateLoop` branches on `kind` (absent = `improve`). A `measure` loop has `schema`, `loopId` (`measure` where an Improve
loop carries the dimension), `kind: 'measure'`, `dims` (a non-empty array), `status` (`merging` from the push until the merge or the open PR is
settled, then `done`), `step` `{ at: 'pr-audit', prs: { audit } }` while it waits, `rounds` with the one audit, `beat`, `pid`, `launch` when
launched, `allowAutoMerge`, and at the end `outcome` (`merged`, `opened`, `failed`, `stopped`) and `reason`; no `dimension`, no `target`. The box is on
PR while the PR's checks run and on merge once they are green and the driver is merging (`step.merging: true`). `findLoops` and resume treat a Measure
loop like an Improve one. *(Author's call.)*

### 7.2 Session id in `loop.json`

`step.session`: the id of the headless session the driver is waiting on (read from `claude -p`'s stream-json `init` event), cleared between sessions.
Each `rounds[]` entry keeps its `session` too, so an ended box's Session opens the last one.

### 7.3 Heartbeat

`beat`: rewritten with `loop.json` at least every 60 s while the driver runs, including while it waits on a session or a check. `validateLoop` accepts it;
readers that do not know it ignore it.

### 7.4 Fast-forward of local main

After each merge the driver fast-forwards the registered checkout's default branch — only when that checkout has the default branch checked out, its tree
is clean, and `git merge --ff-only origin/<default>` succeeds after a fetch. Otherwise it leaves the checkout alone. Either way it records `pulled: true |
false` on the merged PR in `loop.json`; the board's "merged · pull to see it" reads that.

### 7.5 Launch record write-back

`--launch <id>`: the skill never asks under a launch — the unfinished-loop case (`/improve`'s exit 3) writes `refused` with its `unfinished loop …`
line instead of asking. Otherwise it writes `refused` + reason, or `started` (Measure: then `loopId` once the driver starts; Improve: with `loopId`), into
`AM_HOME/launches/<id>.json` (atomic, the board's schema), with `allowAutoMerge` as its preflight read it, on pass and on refuse alike (the preflight reads it
before it can refuse on it); the driver copies the launch id into `loop.json` as `launch`, and `allowAutoMerge` too, so a typed loop carries it. The run view's
`allowAutoMerge` is the newest value among the repo's launch records and loops; none means unknown and no note. The skill starts nothing on a launch record with
`status: 'failed'` ("the board marked this launch failed") or with `dismissedAt` ("this launch was dismissed on the board"). A launch id that does not name an
existing file is ignored (a typed command never fails on it).

Each writer re-reads the record just before its rename, changes only its own fields, and sets `updatedAt`. The board owns the create, `sessionId`, `status:
'failed'` and `dismissedAt`; the skill (and `trace.mjs`) own `status` `refused` / `started`, `phase`, `loopId`, `beat`, `allowAutoMerge`, `outcome` and
`reason`. Status moves only forward: `starting` → `refused` | `started` | `failed`; `refused` and `failed` are never overwritten, and `started` replaces only
`starting`.

The stop file the earlier draft listed is **dropped**: stopping is `loop.mjs abandon` from a terminal (decision 6, §7.7).

### 7.7 Abandon a running loop

The driver writes `stopCommand` into `loop.json` at start: `node <absolute path of its own loop.mjs> abandon --loop <absolute loop dir>`, the host's
paths, so it runs as typed in any terminal (`$CLAUDE_SKILL_DIR` exists only inside a skill, and `AM_HOME` may be unset). Today
`loop.mjs abandon --loop <dir>` refuses a running loop ("loop … is running (pid …)", exit 1) and only closes a dead one. It now also takes a
running one: it sends SIGTERM to the recorded driver pid; the driver, on SIGTERM, kills the session or `gh` wait it is running (its child process
group), writes `outcome: 'stopped'` with the reason "abandoned while running" (plus the kept worktree, as today), and exits. If the pid is still alive
after 30 s, `abandon` writes that outcome itself and says the driver did not answer. Branches, PRs and worktrees are left as they are, as today. The same
holds for a Measure's driver. Tests: a running fake driver ends `stopped`; a driver that ignores SIGTERM still ends `stopped` with the "did not answer"
line; a dead loop behaves as today.

### 7.6 Typed `/audit` trace

The audit skill, when it runs on its own (not inside an `/improve` round or a Measure session — those already have `loop.json` and a launch record; the
improve skill passes a new internal word `--no-trace` to the round's `/audit`; a Measure session passes `--trace <launchId>` instead, so the audit beats
the board's own launch record rather than making a second one), keeps a trace record in `AM_HOME/launches/<launchId>.json`, written by a new
zero-dependency `skills/audit/trace.mjs` (atomic temp file + rename, the board's launch schema plus `origin: 'typed'`):

- **Step 0**, once the run state exists: `status: 'started'`, `kind: 'audit'`, `repo` (the same path `register.mjs` gets), the tier and dimension words,
  `startedAt`, `beat`, and `sessionId` when the skill can learn its own session id. The launch id is stored in the run state, so a resumed run (Step 0's
  resume) keeps the same trace instead of starting a second one.
- **Every checkpoint and step boundary** (Steps 1–6): rewrites `beat`. Under `--trace <launchId>` this is all it writes, plus `outcome: 'failed'`
  with the line when the audit stops on an error; the Measure session, not the trace, writes `loopId` after a good audit.
- **End of Step 6**: `outcome: 'done'` with the scored dimensions; a run that stops on an error it reports writes `outcome: 'failed'` with that line.

A typed `/audit` started while another run is live on the repo writes no trace and warns at Step 0 ("a board run is live on this repo; this audit is
not shown on the board") — it is a local, read-only measurement, so it is not refused, and the board keeps drawing the live run. *(Author's call.)*

The trace never blocks the audit: any error writing it (no `AM_HOME`, read-only home, bad JSON) is a warning on stderr and exit 0, as `register.mjs`
does. Nothing goes into the audited repo.

## 8. The board UI

Draw from the mocks; this section only says what they cannot.

**Cards and summary** ([`State.dc.html`](../../design/mockups/State.dc.html)): the copy-command chip becomes the icon-only copy button beside the Run button
(the mock's bottom row); Run opens the modal with that dimension. The summary gets Run on the right of its facts, and while a whole-repo or multi-dimension
Measure runs, its own box under the facts. Greyed Run buttons carry the hover of the `run-live` message (§5).

**Modal** ([`StateRunModal.dc.html`](../../design/mockups/StateRunModal.dc.html)):

- Opened from a card: Measure with that dimension selected; Improve with that dimension. From the summary: Measure with **All**; Improve on the weakest
  scored dimension. Improve needs a score: a dimension never scored is disabled with "measure it first", and when no applicable dimension has a score
  below 100 the Improve tab shows "Nothing to improve: no scored dimension is below 100" with Run disabled. The route answers 400 for an Improve on a
  dimension with no score or a score of 100.
- Measure: Dimensions chips (All + each dimension; `not-applicable` disabled with the reason), Quick | Deep, "One agent at a time" (`serial`), "Ignore the
  ledger" (`full`, Deep only), the tiles "files to read", "est. tokens", "changed".
- Improve: dimension chips with their scores (100 and not-applicable disabled), Target (letters whose band floor is at or below the current score disabled;
  a score field 1–100), Rounds 1–5, Desktop disabled with the title "A loop runs one headless session per round" and the hint "a loop is headless: one
  session per round". A dimension at 100 is disabled with "Already at 100", a not-applicable one with its reason.
- Run on Dashboard | Desktop (Desktop only when the dashboard's health says `desktopAvailable`), hint "headless · follow it from the card" /
  "opens in the desktop app · you steer it"; Model + effort, disabled on Desktop with "the desktop app uses its own".
- Notes before the click, from what the board knows, word for word:
  - a live run on the repo (red, Run disabled): the `run-live` message (§5);
  - the dashboard not answering (red, Run disabled): the `agents-down` message (§5);
  - auto-merge off, when known (§7.5), on Measure (amber): "Auto-merge is off for this repo: the audit PR stays open for you to merge.";
  - auto-merge off, when known, on Improve (red): "A loop needs auto-merge: every round must land on main before the next one measures. Turn it on in
    the repo settings. (as last seen; the session checks again)". Run stays enabled: the value is a past preflight's, so a stale `false` never
    blocks, and the session's preflight refuses if it is still off.
- The command chip is the exact command, as §5.1.
- Run posts the route; the modal closes on 200 and the card shows "Starting…"; a 4xx/5xx keeps the modal open with the reason.

**Estimates.** "files to read" for Deep is the state's changed-since count plus importers plus the 15% sample the skill would take, from what the state
block and the newest record's buckets already carry; for Quick it is the dimensions' in-scope count; "est. tokens" is a per-file constant times that. Both are labelled
estimates. *(Left to the builder: the constant, from the records' `cost` fields.)*

## 9. Invariants and tests

- **The board never writes into an audited repo** — unchanged, and the e2e that lists a repo's files before and after every route gains the new
  route (a launch against a stub dashboard).
- **The board writes only `AM_HOME/launches/`** besides `settings.json` and `registry.json`; launch records go through temp file + rename.
- **No user string reaches the prompt**: a test sends every field with a hostile value (a dimension named `--x`, a model `"; rm"`) and gets a 400; the
  composed prompt for every valid body matches its grammar.
- **One run per repo**: a second `POST` while the first is live is a 409, whether the live run came from the board or from a typed `/improve`.
- **Liveness**, per kind: a loop's `beat` older than 5 minutes is lost; a Measure `started` with no `loopId` yet, or a typed trace, is lost 30 minutes
  after its last `beat`; an Improve `started` whose `loop.json` never appears is lost 5 minutes after the record's `updatedAt`; a Dashboard `starting` after 10.
- **Desktop and Improve**: `surface: 'desktop'` with `kind: 'improve'` is a 400.
- **A Measure still auditing and a typed audit are live**: a launch record at `started` with `phase: 'audit'`, or a typed trace, with a `beat` under 30 minutes
  greys Run and makes a second `POST` a 409; a Desktop launch at `starting` stays live at any age until dismissed, and the dismiss route takes it (204, not
  409).
- **Ended and dismissed records**: a launch record or `loop.json` with an `outcome` is never live and never lost, whatever its `beat`; a record with
  `dismissedAt` is never live. A Measure at `phase: 'audit'` or a typed trace with no beat for 5 minutes stays live, shows "no word from the run",
  and the dismiss route takes it (204); with a beat under 5 minutes the dismiss is a 409.
- Trace (`trace.mjs`, `node --test`): created at Step 0, the same id on resume, beat rewritten, `done` / `failed` written, `--no-trace` writes nothing,
  `--trace <id>` beats that record instead of creating one, and an unwritable `AM_HOME` warns and exits 0.
- Driver additions get `node --test` cases beside `/improve`'s: measure form parse and refusals, `measure-id` (writes nothing) and `measure` (refuses a missing
  or invalid `measure.json`), the Measure path with auto-merge on and off, `step.session` set and cleared, `beat` cadence (fake clock), fast-forward taken and
  skipped (dirty tree, other branch, diverged), launch write-back for refused, started and unknown id, and nothing started on a `failed` or dismissed record.
- Client: the box model's rows (§6 table) as unit tests on the mapper; the modal's choices produce the commands of §5.1.

## 10. Left to the builder

- The dashboard project for a row: match the registry path against the dashboard's project list (`GET` the same list its launch form reads) by the
  project's `cwd`; no match → the 409 "open this repo once in Claude Code, or pin it in the dashboard". backlog-manager's `agents/` code is the model.
- The dashboard's session page URL shape, and what `claude://resume` does for a session the app already holds (focus it is the hope; verify on the app).
- The trail's ellipsis for the round in progress, the exact elapsed format, the 5 s refresh.
- Model and effort lists, mirrored from the dashboard's launch form.
- Starter-session options: `oneShot: true` on Dashboard launches (the starter must not wait in the Stop hook's reply window); refuse with a 409 when the
  dashboard's health reports a `spawnMaxPermission` below `auto`.
- How the audit learns its own session id for the trace (no id means no Session button on a typed audit's box).
- The dashboard's web port and whether `AM_AGENTS_PUBLIC_URL` should follow the tailnet host when the board is opened from another device.

## 11. Calls made without the owner — check these

1. Measure is a form of `/improve` (`/improve measure …`), not a new `/audit` word; the modal chip shows that command, not the mock's `/audit …`.
2. In a Measure run the **session** runs the audit and the driver only ships it, so Session on a Desktop run is the session doing the work.
3. A new loop outcome `opened` for a Measure PR left open because auto-merge is off.
4. The board writes launch records under `AM_HOME/launches/`, and the skill writes back into them; a typed loop gets a record only when dismissed; a
   typed `/audit` writes its own trace record there (§7.6).
5. Liveness by heartbeat: a loop beats every 60 s and is lost after 5 minutes; an audit (typed, or a Measure before its driver) beats at its steps and is
   lost after 30; a Dashboard launch stuck `starting` is lost after 10; a Desktop launch waiting for go is never lost, only dismissed.
6. Three dashboard settings: `AM_AGENTS_URL` (the server's), `AM_AGENTS_PUBLIC_URL` (the browser's), `AM_AGENTS_TOKEN` (bearer, needed from Docker).
7. Permission mode `auto` for the spawned session, as `/improve` uses.
8. A Measure `loop.json`: `kind: 'measure'`, `dims`, no target, `measure` in the `loopId` (§7.1); an `opened` box is amber, not live.
9. The fast-forward (§7.4) applies to typed loops too, which ends `/improve`'s "nothing is written into the main checkout"; its doc says so.
10. The typed-audit box (§6) and the Desktop "Waiting for you in the app" box are not drawn in the mock; they reuse its box with the words of §6.

## 12. Docs that change

- `docs/subsystems/board.md`: the launch routes, the run view, the launch records, the new invariant line, the clock invariant's liveness exception,
  the dashboard settings.
- `docs/subsystems/improve.md` (or wherever `/improve` documents its driver once merged): measure form, `step.session`, `beat`, `pulled`, `launch`,
  `opened`.
- `README.md` § Board: the three new `.env` keys; that Run needs claude-agents-dashboard running; how to stop a loop from a terminal (the
  `stopCommand` the box's Session hover shows, §7.7).
- `skills/audit/SKILL.md`: the trace (§7.6) and the internal words `--no-trace` / `--trace <launchId>`; the audit subsystem doc likewise.
- `docs/design/mockups/`: `State.dc.html`, `StateRunModal.dc.html`, their renders, and the `BR` rows of `00-mock-audit.md`; `.claude/rules/design.md` lists
  the StateRunModal board.

## 13. Plan notes

- Every task that draws a view cites its mock file: `docs/design/mockups/State.dc.html` (cards, summary, boxes; Tweak `running` shows each state) and
  `docs/design/mockups/StateRunModal.dc.html` (modal; Tweaks `openedFrom` and `situation`).
- Order: driver additions (§7) → server route + run view (§5, §6) → client modal → client boxes → docs.
- The last task is `/ui-verify` against those two mocks, with a stub dashboard and fixture `loop.json` files for every row of the §6 table.
