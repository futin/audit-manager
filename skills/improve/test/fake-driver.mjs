// A stand-in `loop.mjs run` for the abandon tests: the real runLoop (and its SIGTERM handling) over a fake git/gh and a fake `claude` that only sleeps.
//   node fake-driver.mjs <loop dir> <fake claude command>
import fs from "node:fs";
import { realSpawnSession, runLoop } from "../loop.mjs";

const [dir, command] = process.argv.slice(2);
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const runner = (cmd, args) => {
  if (cmd === "gh") return ok(JSON.stringify({ defaultBranchRef: { name: "main" } }));
  if (args.includes("worktree") && args.includes("add")) fs.mkdirSync(args[5], { recursive: true });
  return ok(args.includes("rev-parse") ? "h0\n" : "");
};
const loop = await runLoop({ dir, runner, spawnSession: (o) => realSpawnSession({ ...o, command }), install: () => ok() });
process.exit(loop.outcome === "stopped" ? 0 : 1);
