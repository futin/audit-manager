// transcript-path.mjs — where a subagent's own transcript lives. A leaf with built-ins only, so checkpoint.mjs and attempt.mjs both reach it without
// importing each other. checkpoint.mjs re-exports `findTranscript`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/** Path of `agent-<agentId>.jsonl` under any `<projects>/<project>/<session>/subagents/`, or null. */
export function findTranscript(agentId, projectsDir = path.join(os.homedir(), ".claude", "projects")) {
  const name = `agent-${agentId}.jsonl`;
  for (const project of safeReaddir(projectsDir)) {
    for (const session of safeReaddir(path.join(projectsDir, project))) {
      const p = path.join(projectsDir, project, session, "subagents", name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}
