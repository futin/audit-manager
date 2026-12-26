// process-identity.mjs — is the process at a pid still the one a record names? The one home of that question, for the audit's claims (state-owner.mjs) and the
// /improve driver (improve/loop-state.mjs). Built-ins only.
//
// The OS reuses pids, so a record keeps when its process started. On Linux that date is not fixed: `ps` adds the process's start, counted in ticks since boot,
// to a boot time the kernel derives from the current wall clock, so a clock step (NTP, a WSL2 resync after sleep) moves the `lstart` of every running process.
// The ticks and the boot id do not move, and together they are the `startId`. `lstart` stays in the records for people, for macOS (which stores the start time
// once, when the process is created) and for records written before `startId` existed.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * `linux:<boot id>:<start ticks>`, which no clock step moves, or null where it cannot be read (macOS, no such pid, an unexpected line). Never throws.
 * The ticks are field 22 of `<procRoot>/<pid>/stat`, counted from the last `)`: field 2 is the process name, which may itself hold spaces and `)`.
 */
export function startIdOf(pid, procRoot = "/proc") {
  try {
    const boot = fs.readFileSync(path.join(procRoot, "sys", "kernel", "random", "boot_id"), "utf8").trim();
    const stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    const ticks = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19]; // the first one after the name is field 3
    return boot && /^\d+$/.test(ticks ?? "") ? `linux:${boot}:${ticks}` : null;
  } catch {
    return null;
  }
}

/**
 * One process from `ps -o ppid=,lstart=,comm=`: null when it does not exist, a throw when `ps` itself fails. `lstart` is printed in UTC (TZ=UTC), so a start
 * time is the same string whatever time zone the invoking session runs in; `startedMs` is the same instant for age comparisons. `startId` is there only when
 * startIdOf gives one.
 * @returns {{ ppid: number, lstart: string, comm: string, startedMs: number, startId?: string } | null}
 */
export function readProcess(pid) {
  const r = spawnSync("ps", ["-o", "ppid=,lstart=,comm=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  if (r.error) throw r.error;
  const line = r.stdout.split("\n").find((l) => l.trim());
  if (!line) {
    // "no such process" is status 1 with nothing on either stream; status 1 with a message (a denied or sandboxed table read) is a failure, not an absence.
    if (r.status === 0 || (r.status === 1 && !r.stderr.trim())) return null;
    throw new Error(`ps exited ${r.status}: ${r.stderr}`);
  }
  const m = line.trim().match(/^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/);
  if (!m) throw new Error(`unparseable ps line: ${line}`);
  const startId = startIdOf(pid);
  return { ppid: Number(m[1]), lstart: m[2], comm: m[3], startedMs: Date.parse(`${m[2]} UTC`), ...(startId ? { startId } : {}) };
}

/**
 * Whether `live`, the process now at the recorded pid (null = none), is the one `recorded` names. Two `startId`s decide alone: neither a clock step nor a pid
 * reused within the same second fools them. Without them equal start dates are the same process. Otherwise a record written before `startId` existed holds
 * while the live process started before `seenAt`, the last time (ISO) the record was known to be true: the recorded process held the pid then, and a process
 * that reused it started later. Where the live process has no `startId` (macOS) the exact date stays the rule.
 * @param {{ lstart: string, startId?: string }} recorded
 * @param {{ lstart: string, startId?: string, startedMs?: number } | null} live
 * @param {string} [seenAt]
 */
export function sameProcess(recorded, live, seenAt) {
  if (!live) return false;
  if (recorded.startId && live.startId) return recorded.startId === live.startId;
  if (recorded.lstart === live.lstart) return true;
  return Boolean(live.startId) && !recorded.startId && live.startedMs < Date.parse(seenAt);
}
