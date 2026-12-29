# An outdated checkout — before the census, and before filing

Reached from SKILL.md step 1 when `freshness.mjs check` printed `freshness: behind: …` or `freshness: not saved …`, and from step 7 before anything is filed to
the backlog. On `behind`, the checked-out commit lacks commits of the remote's default branch, so some of what the audit reports may already be fixed there.

## Before the census

**Nobody can answer** (an `/improve` round, a headless Measure, no question tool): audit this commit anyway. Never stop and never wait; `runjson.mjs` puts the
script's answer in *Not covered*.

Otherwise repeat the script's line and ask **one** question, with two options:

- **Stop, so I can update the checkout** (recommended).
- **Audit this commit anyway.** Run step 1's `freshness.mjs check` once more, then go on with the census: the user may have updated the checkout while the
  question was open. This check's lines replace the first one's, *Not saved* included. Never ask a second time; the report says what the commit lacks.

When HEAD moves after the last check, `runjson.mjs` reports that instead of an answer about the other commit.

On stop, in this order, then end the run:

1. When `TRACE` is set, `<remote>/<branch>` being what the script's line names:

       node "$CLAUDE_SKILL_DIR/trace.mjs" end --launch "$TRACE" --outcome failed --reason "stopped: the checkout is behind <remote>/<branch>"

2. Drop the run state. Like every Bash call that uses `"$TOKEN"`, this one starts with step 0's claim line:

       node "$CLAUDE_SKILL_DIR/state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"

3. Say how to update: `git pull` when the default branch is checked out, otherwise merge the default branch or rebase onto it. Then `/audit` again.

Never pull, merge, rebase or switch for the user.

## Not saved

`freshness: not saved (<code>): …` means the check has its answer but could not write it to `$STATE/freshness.json`, so `runjson.mjs` cannot report it and you
do. It never stops the audit.

- `add to notCovered: <bullet>` → when step 6 writes the report's extras, put `<bullet>` verbatim into `notCovered` of `$STATE/report-extras.json`.
- `nothing to report` → the checkout is current; add nothing.
- `an earlier freshness.json could not be removed` on the next line → run `rm -f "$STATE/freshness.json"` before step 6 runs `runjson.mjs`, which would report
  that earlier check's answer as this one's.

## Before filing

The default branch may have moved while the audit ran, or the user chose to audit an older commit. So once the user has picked what to file, and before the
first `backlog-capture`, compare again. `<repo>` is the audited directory, `<run.json>` the record this run wrote, and `--trusted` follows step 1's answer. The
run state is already gone by now, so nothing here reads `$STATE`:

    node "$CLAUDE_SKILL_DIR/freshness.mjs" moved <repo> --record <run.json> [--trusted]

Give that Bash call an explicit `timeout` of 120000 ms: it may fetch. It prints one JSON object:

- `"status": "same"` → file what was picked.
- `"status": "not-checked"` → say its `reason` in one line, then file what was picked.
- `"status": "moved"` → re-check the findings that are both picked and in `recheck`, then file. A picked finding outside `recheck` is filed as it is: the
  default branch changed none of the files it cites.

**Re-check** each one against the files as they are on the default branch, `<to>` being the answer's `to` and `<path>` each path the finding cites (`changed`
holds the ones that moved):

    git -C <repo> cat-file blob <to>:<path>

From a package audit, whose paths are relative to the package, write `<to>:./<path>` (`<to>:./../server/x.ts` for a cited `../server/x.ts`). A path that is gone there is part of the evidence, not proof of a fix: the
code may have moved, so look for it (`git -C <repo> grep -n <text> <to>`). Each finding ends as one of:

| Verdict | Do |
|---|---|
| fixed | leave it out |
| still there | file it, with the line number it has on the default branch |
| cannot tell | file it, and say in the item that the default branch changed the file and the re-check could not settle it |

Up to 20 findings: re-check them yourself, one file at a time. More: read-only agents, picked by step 3's agent-type rule, at most 40 findings each, grouped by
file. Give each agent the commands above, `<to>`, and its findings' `id`, `file`, `line` and `claim`; it returns one verdict per id with the line it read.

Then say in one line how many findings were left out as fixed, with their ids. **Never edit the report or the record**: they describe the commit
that was audited.

When the checkout lacks the default branch's commits, `moved` fetches them. That adds objects under the audited repo's `.git/objects` and nothing else: no
branch, tag, remote-tracking ref, `FETCH_HEAD`, index or work-tree file changes. It is the one thing this skill writes under that repo's `.git`.
