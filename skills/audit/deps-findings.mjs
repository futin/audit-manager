// deps-findings.mjs — turns pnpm's advisories, its latest versions and the lockfile into the `dependencies` dimension's keyed findings: one per vulnerable or
// deprecated package, and one for everything that is merely behind. Pure: dependencies.mjs runs pnpm and reads the files; census-findings.mjs files and merges
// the result. The same data gives the same bytes in whatever order pnpm prints it.

const SEVERITY_ORDER = ["Critical", "Important", "Minor"];
/** pnpm's severities, worst first, by the place they take in a list; one this script does not know comes right after `high` and is judged as `high`. */
const RAW_RANK = new Map([
  ["critical", 0],
  ["high", 1],
  ["moderate", 3],
  ["low", 4],
  ["info", 5],
]);
const UNKNOWN_RANK = 2;

const ADVISORIES_SHOWN = 5;
const PARENTS_SHOWN = 3;
const BEHIND_SHOWN = 10;
const MESSAGE_SHOWN = 200;

const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const rankOf = (raw) => RAW_RANK.get(raw) ?? UNKNOWN_RANK;
const uniq = (list) => [...new Set(list)];
const listed = (items, shown) => `${items.slice(0, shown).join(", ")}${items.length > shown ? ` (+${items.length - shown} more)` : ""}`;

/** Whether `value` is what `pnpm audit --json` prints: `advisories` by id, each with the package's name and its installed versions. */
export function isAuditShape(value) {
  return (
    isObject(value) &&
    isObject(value.advisories) &&
    Object.values(value.advisories).every((a) => isObject(a) && typeof a.module_name === "string" && Array.isArray(a.findings))
  );
}

/**
 * Whether `value` is what `pnpm outdated --format json` prints: rows by package name, each with its `latest`. `{}` means nothing is behind. pnpm leaves
 * `latest` out for a dependency the registry does not serve (git, tarball) when `node_modules` is missing or stale; its `wanted` tells such a row from
 * an unknown object.
 */
export function isOutdatedShape(value) {
  const isRow = (row) => isObject(row) && typeof (row.latest === undefined ? row.wanted : row.latest) === "string";
  return isObject(value) && Object.values(value).every(isRow);
}

// ── versions ────────────────────────────────────────────────────────────────

/** `{ core: [major, minor, patch], pre: [identifiers] }`, or null for what is not a semver version. */
function parseVersion(text) {
  const m = text.match(/^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/);
  return m && { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}

/** Semver precedence of two parsed versions. */
function comparePrecedence(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length; // a release outranks its own prereleases
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === y) continue;
    const [xNumeric, yNumeric] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return byCode(x, y);
  }
  return a.pre.length - b.pre.length;
}

function byVersion(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  return (x && y && comparePrecedence(x, y)) || byCode(a, b);
}

/** How far `installed` is behind `latest`: "major", "minor", "patch", or null when it is not. A prerelease difference alone is a patch. */
function gapOf(installed, latest) {
  const [a, b] = [parseVersion(installed), parseVersion(latest)];
  if (!a || !b || comparePrecedence(a, b) >= 0) return null;
  return ["major", "minor", "patch"].find((_, i) => a.core[i] !== b.core[i]) ?? "patch";
}

// ── locations ───────────────────────────────────────────────────────────────

const GROUPS = new Set(["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"]);

/** The line of a `package.json` text that declares the dependency `name`; 1 when no group has it. */
function lineOfDependency(text, name) {
  let depth = 0;
  let line = 1;
  let last = null; // the last string read: a key once its colon follows
  let section = null;
  for (const [token] of text.matchAll(/"(?:[^"\\\n]|\\.)*"|[{}[\]:\n]/g)) {
    if (token === "\n") line++;
    else if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (token !== ":") last = token.slice(1, -1);
    else if (depth === 1) section = last;
    else if (depth === 2 && GROUPS.has(section) && last === name) return line;
  }
  return 1;
}

/** Where the workspace `dir` declares `name`; the root manifest's first line when that workspace has no manifest. */
function locate(manifests, dir, name) {
  const text = manifests.get(dir);
  if (text === undefined) return { file: "package.json", line: 1 };
  return { file: dir === "." ? "package.json" : `${dir}/package.json`, line: lineOfDependency(text, name) };
}

/** Where a transitive package comes from: the direct parent on the first of its paths. pnpm writes a workspace there as its directory, `/` as `__`. */
function locatePath(manifests, importers, paths) {
  const [workspace, parent] = (paths[0] ?? "").split(">");
  const dir = [...manifests.keys()].find((key) => key.replaceAll("/", "__") === workspace);
  const deps = importers.find((importer) => importer.dir === dir)?.deps ?? [];
  const alias = deps.some((dep) => dep.name === parent) ? undefined : deps.find((dep) => dep.pkg === parent);
  return locate(manifests, dir, alias?.name ?? parent);
}

// ── findings ────────────────────────────────────────────────────────────────

/** The audit severity of one advisory row, or of a deprecated dependency (judged as `high`). */
function judge(raw, dev) {
  const rank = rankOf(raw);
  if (rank === 0) return dev ? "Important" : "Critical";
  return rank <= UNKNOWN_RANK && !dev ? "Important" : "Minor";
}

/**
 * Package → its advisories. npm lists one GHSA once per vulnerable range (`<3.1.5`, `>=4.0.0 <4.1.2`), so a package installed twice can carry it twice: those
 * are one advisory here, with every row and every patched range; `unpatched` says that at least one of its vulnerable ranges came without a patched one.
 */
function advisoriesByPackage(audit) {
  const packages = new Map();
  for (const entry of Object.values(audit.advisories).sort((a, b) => a.id - b.id)) {
    const rows = entry.findings.map((f) => ({ version: String(f.version), dev: f.dev === true, paths: f.paths ?? [] }));
    if (rows.length === 0) continue;
    const id = entry.github_advisory_id || String(entry.id);
    const raw = String(entry.severity);
    if (!packages.has(entry.module_name)) packages.set(entry.module_name, new Map());
    const own = packages.get(entry.module_name);
    if (!own.has(id)) own.set(id, { id, raw, rows: [], patched: [], unpatched: false });
    own.get(id).rows.push(...rows.map((r) => ({ ...r, raw })));
    if (entry.patched_versions && entry.patched_versions !== "<0.0.0") own.get(id).patched.push(entry.patched_versions);
    else own.get(id).unpatched = true;
  }
  const worstFirst = (a, b) => rankOf(a.raw) - rankOf(b.raw) || byCode(a.raw, b.raw) || byCode(a.id, b.id);
  return new Map([...packages].map(([pkg, own]) => [pkg, [...own.values()].sort(worstFirst)]));
}

/** `1 critical, 2 high`: how many of each, in the order the sorted `names` come. */
const tally = (names) =>
  uniq(names)
    .map((name) => `${names.filter((n) => n === name).length} ${name}`)
    .join(", ");

/** The version of a range that is one `>=<version>` comparator, else null. */
function lowerBound(range) {
  const version = range.match(/^>=(\S+)$/)?.[1];
  return version && parseVersion(version) ? version : null;
}

/**
 * The version that closes every advisory of a package, when their ranges say one: the range they share, or the highest of single lower bounds. Otherwise the
 * worst advisory's range that is known, named as that advisory's alone, so nobody reads it as the fix for all of them; "part of" it when another of its
 * vulnerable ranges has no patched one.
 */
function patchedText(advisories) {
  const ranges = advisories.map((a) => uniq(a.patched));
  const first = ranges.findIndex((own) => own.length > 0);
  if (first === -1) return "patched version unknown";
  const quoted = `patched in ${ranges[first].join(" or ")}`;
  if (!advisories.some((a) => a.unpatched)) {
    const setOf = (own) => JSON.stringify([...own].sort(byCode));
    if (ranges.every((own) => setOf(own) === setOf(ranges[first]))) return quoted;
    const bounds = ranges.map((own) => (own.length === 1 ? lowerBound(own[0]) : null));
    if (bounds.every((bound) => bound !== null)) return `patched in >=${bounds.sort(byVersion).at(-1)}`;
  }
  return `${quoted} for ${advisories[first].unpatched ? "part of " : ""}${advisories[first].id} only`;
}

function vulnerableEvidence(advisories, paths) {
  const shown = listed(advisories.map((a) => `${a.id} (${a.raw})`), ADVISORIES_SHOWN);
  const parents = uniq(paths.map((p) => p.split(">")[1]).filter(Boolean)).sort(byCode);
  return `${shown}; ${patchedText(advisories)}${parents.length ? `; via ${listed(parents, PARENTS_SHOWN)}` : ""}`;
}

/** `message` is the lockfile's for an installed version; without one only the latest version is marked. */
function deprecatedEvidence(message, latest) {
  if (message === undefined) return `deprecated: latest ${latest} is deprecated`;
  return `deprecated: ${[...message].slice(0, MESSAGE_SHOWN).join("")}${latest === undefined ? "" : `; latest ${latest}`}`;
}

/** The finding of one vulnerable or deprecated package. `deprecatedDeps` are its direct entries that count as deprecated. */
function packageFinding(pkg, { advisories, deprecatedDeps, direct, outdatedRow, lock, manifests }) {
  const rows = advisories.flatMap((a) => a.rows);
  const judged = [...rows, ...deprecatedDeps.map((dep) => ({ raw: "high", dev: dep.dev, version: dep.version }))];
  const versions = uniq(judged.map((r) => r.version)).sort(byVersion);
  const paths = rows.flatMap((r) => r.paths).sort(byCode);

  const deprecation = outdatedRow?.isDeprecated === true ? "deprecated, no supported version" : "deprecated";
  const claims = [];
  const evidence = [];
  if (advisories.length) {
    claims.push(`has known vulnerabilities: ${tally(advisories.map((a) => a.raw))}`);
    evidence.push(vulnerableEvidence(advisories, paths));
  }
  if (deprecatedDeps.length) {
    claims.push(advisories.length ? `also ${deprecation}` : `is ${deprecation}`);
    const message = versions.map((version) => lock.deprecated.get(`${pkg}@${version}`)).find((text) => text !== undefined);
    evidence.push(deprecatedEvidence(message, outdatedRow?.latest));
  }

  const declared = direct.find((dep) => versions.includes(dep.version));
  return {
    key: `deps:${pkg}`,
    severity: SEVERITY_ORDER[Math.min(...judged.map((r) => SEVERITY_ORDER.indexOf(judge(r.raw, r.dev))))],
    ...(declared ? locate(manifests, declared.dir, declared.name) : locatePath(manifests, lock.importers, paths)),
    claim: `${pkg} ${versions.join(", ")} ${claims.join("; ")}${judged.every((r) => r.dev) ? " (dev-only)" : ""}`,
    evidence: `deps: ${evidence.join("; ")}`,
  };
}

/** The one finding for every direct package that is only behind; `behind` rows are `{ pkg, version, latest, gap }`, sorted by package. */
function behindFinding(behind) {
  const sizes = ["major", "minor", "patch"].filter((size) => behind.some((b) => b.gap === size)).map((size) => `${behind.filter((b) => b.gap === size).length} ${size}`);
  const subject = behind.length === 1 ? "1 direct dependency is behind its" : `${behind.length} direct dependencies are behind their`;
  return {
    key: "deps-behind",
    severity: "Minor",
    file: "package.json",
    line: 1,
    claim: `${subject} latest version (${sizes.join(", ")})`,
    evidence: `deps: ${listed(behind.map((b) => `${b.pkg} ${b.version} → ${b.latest}`), BEHIND_SHOWN)}`,
  };
}

/**
 * The dimension's findings. Pure.
 * @param {{ audit: object, outdated: object, lock: object, manifests: Map<string, string> }} input  the two parsed pnpm outputs (they pass the shape guards),
 *   `parsePnpmLock`'s result, and each workspace directory's `package.json` text
 * @returns {{ findings: { key: string, severity: string, file: string, line: number, claim: string, evidence: string }[], notCovered: string[] }}  `file` is
 *   relative to the audited directory
 */
export function buildDepsFindings({ audit, outdated, lock, manifests }) {
  const rowOf = (pkg) => (Object.hasOwn(outdated, pkg) ? outdated[pkg] : undefined);
  /** Package → its direct registry entries over all workspaces, in directory order. */
  const direct = new Map();
  for (const { dir, deps } of lock.importers.toSorted((a, b) => byCode(a.dir, b.dir))) {
    for (const dep of deps) {
      if (dep.version === null) continue;
      if (!direct.has(dep.pkg)) direct.set(dep.pkg, []);
      direct.get(dep.pkg).push({ dir, ...dep });
    }
  }

  const vulnerable = advisoriesByPackage(audit);
  const findings = [];
  for (const pkg of uniq([...vulnerable.keys(), ...direct.keys()])) {
    const own = direct.get(pkg) ?? [];
    const outdatedRow = rowOf(pkg);
    const deprecatedDeps = own.filter((dep) => outdatedRow?.isDeprecated === true || lock.deprecated.has(`${pkg}@${dep.version}`));
    const advisories = vulnerable.get(pkg) ?? [];
    if (advisories.length || deprecatedDeps.length) {
      findings.push(packageFinding(pkg, { advisories, deprecatedDeps, direct: own, outdatedRow, lock, manifests }));
    }
  }
  findings.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || byCode(a.key, b.key));

  const filed = new Set(findings.map((f) => f.key));
  const behind = [];
  for (const pkg of [...direct.keys()].sort(byCode)) {
    const latest = rowOf(pkg)?.latest;
    if (latest === undefined || filed.has(`deps:${pkg}`)) continue;
    const version = direct.get(pkg).map((dep) => dep.version).sort(byVersion)[0];
    const gap = gapOf(version, latest);
    if (gap) behind.push({ pkg, version, latest, gap });
  }
  if (behind.length) findings.push(behindFinding(behind));

  const isDirect = (id) => direct.get(id.slice(0, id.lastIndexOf("@")))?.some((dep) => id.endsWith(`@${dep.version}`)) ?? false;
  const transitive = uniq([...lock.deprecated.keys()].filter((id) => !isDirect(id)).map((id) => id.slice(0, id.lastIndexOf("@")))).length;
  return {
    findings,
    notCovered: transitive ? [`dependencies: ${transitive} deprecated transitive package${transitive === 1 ? "" : "s"} not filed`] : [],
  };
}
