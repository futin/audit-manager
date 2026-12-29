// cli.mjs — the entry guard and flag parser every skill CLI (and bin/'s three CLIs) share. Built-ins only.
// Library: import { isMain, parseCli } from "./cli.mjs"
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * True when the module whose `import.meta.url` is `metaUrl` is the script node was started with. False with no `argv[1]` (`node -e`, the REPL).
 *
 * import.meta.url is the realpath, argv[1] is whatever was typed — through the ~/.claude/skills symlink the two differ, and an unresolved compare made
 * the CLI a silent no-op that exited 0 (2026-10-31 backlog-manager audit). So argv[1] goes through realpath, falling back to path.resolve when it throws.
 * @param {string} metaUrl
 * @returns {boolean}
 */
export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  let resolved;
  try {
    resolved = fs.realpathSync(process.argv[1]);
  } catch {
    resolved = path.resolve(process.argv[1]);
  }
  return resolved === fileURLToPath(metaUrl);
}

/**
 * `node:util` parseArgs with `strict: true` and positionals allowed: `{ values, positionals }`, or null when it throws (an unknown flag, a missing
 * value, a boolean given a value) — the caller prints its own usage line for null. `values` is copied onto a plain object.
 * @param {string[]} argv
 * @param {Record<string, { type: "string" | "boolean", short?: string, multiple?: boolean }>} options
 * @returns {{ values: Record<string, string | boolean | undefined>, positionals: string[] } | null}
 */
export function parseCli(argv, options) {
  try {
    const { values, positionals } = parseArgs({ args: argv, options, strict: true, allowPositionals: true });
    return { values: { ...values }, positionals };
  } catch {
    return null;
  }
}
