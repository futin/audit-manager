// am-home.mjs — the one place under skills/ that decides where audit-manager keeps its files. A leaf with built-ins only: the board's modules and the
// /improve driver load it too. server/src/paths.ts `amHome` is the server's own copy (called synchronously, where no skill module can be imported);
// test/server/paths.test.ts pins the two to the same answers.
import os from "node:os";
import path from "node:path";

/**
 * `AM_HOME`, else `~/.audit-manager`; an empty `AM_HOME` counts as unset. Read per call, never cached.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export const amHome = (env = process.env) => env.AM_HOME || path.join(os.homedir(), ".audit-manager");
