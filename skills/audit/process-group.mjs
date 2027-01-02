// process-group.mjs — ends the process groups of the children a skill spawned `detached`, each the leader of its own group, so one signal reaches a session's
// or a test runner's whole tree. Shared by /improve's runners (skills/improve/process.mjs), tests-sync's `runShell` and dependencies.mjs. Built-ins only.
//
// Why `release` sends SIGKILL: a leader can exit on SIGTERM while a child of its group ignores it and lives on. Once the leader has closed nobody is left
// waiting for that group, so whatever outlived a `terminate` is killed at that moment, not after the rest of the grace. A command that ended by itself was
// never terminated and gets no signal: what it left running it may have left on purpose.

/** The signals that ask a CLI to stop, each with the exit code a shell reports for it (128 + its number): Ctrl-C, a cancelled job, a closed terminal. */
const STOP_SIGNALS = Object.freeze({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 });

/** A signal to the whole group `pid` leads; a group that is already gone is no error. */
const signalGroup = (pid, signal) => {
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
};

/** An independent tracker of process groups: its `terminateAll` and `killAll` reach only the groups it was given. */
export function processGroups() {
  /** Leader pid → null while it runs undisturbed, or the pending grace timer once `terminate` was called for it. */
  const groups = new Map();
  /** What `emptied` callers wait on. */
  let waiting = [];

  /** SIGTERM to a tracked group now, SIGKILL after `graceMs` unless it is released first. A repeated call signals again and restarts the one timer. */
  const terminate = (pid, graceMs) => {
    if (!groups.has(pid)) return;
    clearTimeout(groups.get(pid));
    signalGroup(pid, "SIGTERM");
    // unref'd: the child's own handle is what keeps the event loop alive until it closes.
    groups.set(pid, setTimeout(() => signalGroup(pid, "SIGKILL"), graceMs).unref());
  };

  return {
    /** Remembers a group leader. A child that failed to start has no pid and is ignored: `-undefined` or `-0` must never become a signal to our own group. */
    track(pid) {
      if (pid) groups.set(pid, null);
    },
    terminate,
    /** `terminate` for every tracked group. */
    terminateAll(graceMs) {
      for (const pid of [...groups.keys()]) terminate(pid, graceMs);
    },
    /** SIGKILL to every tracked group at once: for a process that is about to exit itself. */
    killAll() {
      for (const pid of groups.keys()) signalGroup(pid, "SIGKILL");
    },
    /** The leader has closed, or never started: forgets the group, after a SIGKILL to what is left of it when it had been terminated. Harmless to repeat. */
    release(pid) {
      const timer = groups.get(pid);
      groups.delete(pid);
      if (timer) {
        clearTimeout(timer);
        signalGroup(pid, "SIGKILL");
      }
      if (groups.size > 0) return;
      for (const resolve of waiting) resolve();
      waiting = [];
    },
    /** Resolves once no group is tracked. */
    emptied() {
      return groups.size === 0 ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve));
    },
  };
}

/**
 * For a CLI that spawns `detached` children: such a child does not receive the signals its parent gets, so told to stop, this process kills `groups` itself,
 * runs `cleanup`, and exits as the signal would have made it. It exits even when `cleanup` throws, and `cleanup` must be synchronous.
 *
 * `finishing` tracks the groups that must not be killed outright, such as a git that holds a lock file: they get SIGTERM, and the exit waits for their release,
 * with SIGKILL after `graceMs`. A signal that comes again meanwhile changes nothing, since the wait ends by itself.
 */
export function endGroupsOnStop(groups, cleanup, { finishing = processGroups(), graceMs = 0 } = {}) {
  let stopping = false;
  for (const [signal, code] of Object.entries(STOP_SIGNALS)) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      try {
        groups.killAll();
        finishing.terminateAll(graceMs);
        await finishing.emptied();
        cleanup?.();
      } finally {
        process.exit(code);
      }
    });
  }
}
