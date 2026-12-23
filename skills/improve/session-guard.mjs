// session-guard.mjs — runs one headless session for the /improve driver and ends it when the driver no longer can. realSpawnSession (process.mjs) spawns this
// script `detached`, so it leads the session's process group; the session is its child in that same group, with the same stdio.
//
//   node session-guard.mjs <deadlineMs> -- <command> [<arg>…]
//
// Exits with the child's exit code (128 + the signal's number for a child a signal ended). The group is killed, SIGTERM and then SIGKILL, when the deadline
// passes or when the guard's parent has gone. The driver's own timeout is a minute shorter, so the deadline only ends a session nobody waits for.
import { spawn } from "node:child_process";
import os from "node:os";
import { isMain } from "../audit/cli.mjs";

/** How often the guard looks for its parent. */
const PARENT_POLL_MS = 5000;
/** How long the group has between SIGTERM and SIGKILL. */
const GRACE_MS = 2000;

function main([deadline, dashes, command, ...args]) {
  const deadlineMs = Number(deadline);
  if (!(Number.isInteger(deadlineMs) && deadlineMs > 0) || dashes !== "--" || !command) {
    console.error("usage: session-guard.mjs <deadlineMs> -- <command> [<arg>...]");
    process.exit(2);
  }
  const parent = process.ppid;
  // The guard leads the group, so a signal to the group reaches it too. The child got the same signal and decides when to end; the guard waits for it, since
  // the driver takes the guard's exit for the session's and kills what is left of the group at that moment.
  process.on("SIGTERM", () => {});

  const child = spawn(command, args, { stdio: "inherit" });
  const signalGroup = (signal) => {
    try {
      process.kill(-process.pid, signal);
    } catch {
      child.kill(signal); // not a group leader (run by hand): the child is all there is to signal
    }
  };
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    signalGroup("SIGTERM");
    setTimeout(() => signalGroup("SIGKILL"), GRACE_MS);
  };
  setTimeout(stop, deadlineMs);
  // A dead parent's children are given a new one. Asking whether the old pid is alive would be fooled by its reuse.
  setInterval(() => process.ppid !== parent && stop(), PARENT_POLL_MS);

  child.once("error", (e) => {
    console.error(e.message);
    // The driver spawns the guard with an IPC channel, for this message alone: a session that never started is not one that exited 1.
    if (process.send) process.send({ error: e.message }, () => process.exit(1));
    else process.exit(1);
  });
  child.once("exit", (code, signal) => {
    if (stopping) signalGroup("SIGKILL"); // what ignored the SIGTERM, and the guard with it
    process.exit(code ?? 128 + os.constants.signals[signal]);
  });
}

if (isMain(import.meta.url)) main(process.argv.slice(2));
