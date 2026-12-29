# Resuming a run

Reached from SKILL.md step 0 when the manifest matches this invocation, or `$STATE/publication.json` exists and is not `settled`. The destination claim it
names is step 6's, in `references/report.md`.

**Resuming is per-agent, not per-stage** — reuse everything already bought:

- `census.json` present and parses → skip step 1's census, and its freshness check: `freshness.json` stays as that run wrote it.
  `scope.json` present → keep it: `scope.mjs` itself exits at once when it finds one.
- `dependencies.json` present → keep it, whichever `status` it holds, and do not ask the registry again: findings must not change halfway through a run.
- `findings-raw.md` present → only the manifest dimensions with **no** `### <dimension>` block
  in it still need running (`dependencies` never does): dispatch the auditor, or re-file the census-derived finding. Each
  block already there is that reply, verbatim; reuse it as-is. Match the header line exactly — `### db · shard 1/3` is not `### db`.
- Keep `conventions.md` and every existing file in `lists/`. Supply only missing inputs and re-run `dispatch.mjs` (step 3). It writes only the missing
  dispatch files, even if the run stopped partway through a shard set. A sharded dimension is done when all `m` `### <dim> · shard <k>/<m>` blocks
  exist in `findings-raw.md`. Re-dispatch only the missing `k` from their saved files.
- Every auditor's block there → step 4 starts with `settle.mjs plan` (`merge.md`), whatever it had reached: the plan lists only the skeptics with no verdict
  line in `findings-verified.md` and only the questions with no answer in `settle-answers.json`.
- `report-path.txt` present → that run reached step 6. If the report at that path exists the
  run rendered its report: run the ledger and registration commands (step 6's fifth and sixth; the ledger writes the same entries again) and close the trace (its seventh), say the run
  had finished, and stop unless the user wants a fresh one. If it does not, redo step 6 from its first command at **that same path** — never re-derive a `-2`
  suffix.
- `publication.json` present and its `stage` is not `settled` → the deep run's evidence is half published (a crash or a failed staging during step 6's
  fifth command). Re-run only that command, `node "$CLAUDE_SKILL_DIR/record.mjs" <repo> --state "$STATE"`, under the destination claim — no auditor, no
  model work. It resumes from the journal: it never rewrites a ledger it already wrote and never recomputes the frozen facts. Until it settles, step 7's
  cleanup refuses (`unpublished`): the state is the last durable copy of the run's evidence. Give up publishing that run in two cases only: it refuses to
  resume (`refused to resume`: the dispatch facts or captured attempts changed since the run was finalized) and they cannot be restored, or re-running it
  keeps ending in `evidence: not staged` with the same error and that cause cannot be fixed. Then run
  `node "$CLAUDE_SKILL_DIR/evidence.mjs" abandon --state "$STATE" --token "$TOKEN"` (that Bash call starts with the claim line): it takes the state claim,
  refuses unless the resume really is refused or the last staging failed (a healthy resumable journal is never abandoned), stages nothing, keeps a ledger
  it had not written yet in the recovery journal (for `recover-ledger`), and settles the journal so step 7 can clean up. Say so in the summary.

Say in one line what you reused and what still has to run.
