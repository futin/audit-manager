#!/usr/bin/env node
// The typed /audit's trace (spec board-run §7.6): a launch record in <AM_HOME or ~/.audit-manager>/launches/ so the board can show an audit someone typed in a
// terminal. CLI:
//   node trace.mjs start --repo <dir> --depth quick|deep [--dims a,b] [--session <id>]   prints the launch id, or nothing
//   node trace.mjs beat --launch <id>
//   node trace.mjs end --launch <id> --outcome done|failed [--reason <line>] [--scored a,b]
// Never blocks a run: every failure is one `trace.mjs: ` line on stderr and the exit code is always 0. Writes only under AM_HOME, never into the repo.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { identityOf } from "./identity.mjs";
import { isRepoBusy, launchFile, LAUNCH_SCHEMA, newLaunchId, updateLaunch, writeLaunch } from "./launch-record.mjs";

const OPTIONS = {
  repo: { type: "string" },
  depth: { type: "string" },
  dims: { type: "string" },
  session: { type: "string" },
  launch: { type: "string" },
  outcome: { type: "string" },
  reason: { type: "string" },
  scored: { type: "string" },
};
const USAGE =
  "usage: trace.mjs start --repo <dir> --depth quick|deep [--dims a,b] [--session <id>] | beat --launch <id> | end --launch <id> --outcome done|failed [--reason <line>] [--scored a,b]";

const warn = (msg) => process.stderr.write(`trace.mjs: ${msg}\n`);
const list = (s) => s.split(",").map((d) => d.trim()).filter(Boolean);
// A launch id becomes a file name: refuse anything that is not one path segment.
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";

function start(v, home, now) {
  if (!v.repo) return warn(USAGE);
  if (v.depth !== "quick" && v.depth !== "deep") return warn("--depth must be quick or deep");
  const dims = v.dims ? list(v.dims) : null;
  const unknown = (dims ?? []).filter((d) => !DIMENSIONS.includes(d));
  if (unknown.length > 0) return warn(`--dims names an unknown dimension: ${unknown.join(", ")}`);
  const repo = identityOf(v.repo);
  if (isRepoBusy(home, repo, now, { dims: dims ?? DIMENSIONS }).busy) return warn("a board run is live on this repo; this audit is not shown on the board");
  const launchId = newLaunchId(now, crypto.randomBytes(3).toString("hex"));
  const stamp = now.toISOString();
  writeLaunch(launchFile(home, launchId), {
    schema: LAUNCH_SCHEMA,
    launchId,
    origin: "typed",
    kind: "audit",
    repo,
    depth: v.depth,
    dims,
    ...(v.session ? { sessionId: v.session } : {}),
    status: "started",
    startedAt: stamp,
    beat: stamp,
    updatedAt: stamp,
  });
  process.stdout.write(`${launchId}\n`);
}

function patchLaunch(v, home, now, patch) {
  if (!validId(v.launch)) return warn(USAGE);
  const out = updateLaunch(launchFile(home, v.launch), "skill", patch, now);
  if (out.error) warn(out.error);
}

/**
 * Runs the CLI. Always returns 0; every problem is a stderr warning.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {Date} [now]
 * @returns {number}
 */
export function main(argv, env = process.env, now = new Date()) {
  try {
    const parsed = parseCli(argv.slice(1), OPTIONS);
    if (!parsed) return warn(USAGE), 0;
    const v = parsed.values;
    const home = env.AM_HOME || path.join(os.homedir(), ".audit-manager");
    switch (argv[0]) {
      case "start":
        start(v, home, now);
        break;
      case "beat":
        patchLaunch(v, home, now, { beat: now.toISOString() });
        break;
      case "end":
        if (v.outcome !== "done" && v.outcome !== "failed") return warn("--outcome must be done or failed"), 0;
        patchLaunch(v, home, now, {
          outcome: v.outcome,
          ...(v.reason ? { reason: v.reason } : {}),
          ...(v.scored ? { scored: list(v.scored) } : {}),
        });
        break;
      default:
        warn(USAGE);
    }
  } catch (err) {
    warn(err.message);
  }
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
