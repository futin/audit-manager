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

function realpathOrNull(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function holdsGit(dir) {
  try {
    fs.lstatSync(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/** The folder no tool may come from: the nearest one at or above `checkout`'s real path that holds a `.git` entry, else `checkout` itself. */
function refusedArea(checkout) {
  const start = realpathOrNull(checkout) ?? path.resolve(checkout);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (holdsGit(dir)) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/**
 * True when `file`, or a folder on its path, resolves to `area` or below it. Every step of the path is resolved, not only the whole: a link committed in
 * the checkout can lead out of it, and the checkout would still have picked what runs.
 */
function reaches(file, area) {
  const below = area.endsWith(path.sep) ? area : `${area}${path.sep}`;
  for (let step = file; ; step = path.dirname(step)) {
    const real = realpathOrNull(step);
    if (real === area || real?.startsWith(below)) return true;
    if (path.dirname(step) === step) return false;
  }
}

/**
 * Finds an installed `name` binary. The env seam `envVar` (AUDIT_KNIP_BIN, AUDIT_JSCPD_BIN, AUDIT_PNPM_BIN), when set, wins outright: a path → that
 * binary, "" → not installed. Then each PATH entry (source "path"); only an executable file counts. Returns null when nothing is found. Never a tool from
 * the audited checkout, its `node_modules` included: a checkout can commit an executable, and the audit would run it (#17). So a relative PATH entry is
 * skipped (it resolves against whatever folder the process or its child runs in), and so is a candidate whose path or real path lies in the checkout.
 * @param {string} name
 * @param {string} envVar
 * @param {string} checkout the audited directory
 * @returns {{bin: string, source: "path"|"env"} | null}
 */
export function findTool(name, envVar, checkout) {
  const seam = process.env[envVar];
  if (seam !== undefined) return seam === "" ? null : { bin: seam, source: "env" };
  const area = refusedArea(checkout);
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(entry)) continue;
    const candidate = path.join(entry, name);
    if (isExecutable(candidate) && !reaches(candidate, area)) return { bin: candidate, source: "path" };
  }
  return null;
}
