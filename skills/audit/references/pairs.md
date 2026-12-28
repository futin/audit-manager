# Paired auditors

Reached from SKILL.md step 3 when this invocation said `paired`. One auditor then reads two dimensions' shards that list the same or nearly the same files, so
each file is read once instead of twice. `dispatch.mjs` picks the pairs. Never pair two shards yourself and never edit a pair file.

## What `dispatch.mjs` adds

After its usual lines it prints one of:

- `pair none`: no two shards share enough files, always so on the quick tier. Tell the user in one line that nothing paired, and go on as SKILL.md says.
- `pair <keyA>+<keyB> <path> <bytes>`, once per pair. A key is a dispatch file's own suffix, such as `bugs-2of3`.

The dispatch files are written as always, also for the shards of a pair.

## What to send

For each `pair` line, look in `$STATE/findings-raw.md` for the two blocks its keys own:

| Blocks there | Send |
|---|---|
| neither | the pair file, with the same one instruction as for a dispatch file, and neither of its two dispatch files |
| one | the other shard's dispatch file alone, as usual |
| both | nothing |

A shard in no `pair` line goes out as usual. In a wave a pair counts as one Agent call. Under `serial` a pair takes its first dimension's place in the order.

## Checkpoint a pair's reply

The command of step 3c takes a pair's agent beside any other; it finds the pair key in the agent's own prompt:

    node "$CLAUDE_SKILL_DIR/collect.mjs" --state "$STATE" --repo <manifest repo> --trace "$TRACE" auditor <the pair's agentId> <any other agentId> …

It writes the two ordinary blocks and the evidence of both shards, adds the agent id to `$STATE/agents.json` once, and beats the trace. Go by what it prints:

- **`saved` or `kept`, no `send alone:` line**: both shards are done.
- **`send alone: <key>`** (exit 3 when nothing else is wrong, but look for these lines on exit 1 too): that half could not be told apart. For every such line,
  send `dispatch-<key>.md` alone, once, in this same run, and checkpoint it like any other auditor. Never send the pair again, and never write a block by hand
  here: which dimension an unheaded line belongs to would be a guess. A `bad reply` is a pair with neither half usable, so it has two such lines.
- **`no transcript` or `no reply`** (exit 1): when the Agent result holds both header lines, each once and with text below it, write both blocks by hand from it
  and record the agent with step 3c's `attempt.mjs` command for a hand-written reply, giving it `--dim <keyA>+<keyB>`. Otherwise write no block, run that
  command without `--accepted`, and send both dispatch files alone. Add the id to `agents.json` either way.
- **`wrong key` or `failed`** (exit 1), **exit 2**: as in step 3c.

The single-agent form takes the pair key and no `--header`:

    node "$CLAUDE_SKILL_DIR/checkpoint.mjs" <agentId> "$STATE/findings-raw.md" --spans "$STATE/spans" --dim <keyA>+<keyB> --repo <manifest repo> --state "$STATE"

It exits 3 with the same `send alone:` lines and 1 with no transcript or no reply. The agent id and the trace beat are then yours to add.

## A usage limit

Step 3's stop rule holds for a pair as for any auditor: no block, no `checkpoint.mjs` (`collect.mjs` skips such an agent by itself). When the Agent
result names an id, save its evidence under the pair key:

    node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role auditor --attempt <n> --dim <keyA>+<keyB> --repo <manifest repo>

A resume that says `paired` again gets the same pairs and sends what is still missing by the table above. A resume without the word gets no `pair` line, and each
shard that is left goes out alone.
