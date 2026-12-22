// find-tool.mjs — finds a command-line tool the audit may run (knip and jscpd for the census, pnpm for dependencies.mjs). Built-ins only.
import fs from "node:fs";
import path from "node:path";

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds an installed `name` binary. The env seam `envVar` (AUDIT_KNIP_BIN, AUDIT_JSCPD_BIN, AUDIT_PNPM_BIN), when set, wins outright: a path → that
 * binary, "" → not installed. Then each PATH entry (source "path"); only an executable file counts. Returns null when nothing is found. Never the audited
 * repo's own `node_modules`: a checkout can commit an executable there, and the audit would run it (#17).
 * @param {string} name
 * @param {string} envVar
 * @returns {{bin: string, source: "path"|"env"} | null}
 */
export function findTool(name, envVar) {
  const seam = process.env[envVar];
  if (seam !== undefined) return seam === "" ? null : { bin: seam, source: "env" };
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, name);
    if (isExecutable(candidate)) return { bin: candidate, source: "path" };
  }
  return null;
}
