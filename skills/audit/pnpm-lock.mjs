// pnpm-lock.mjs — reads what the `dependencies` dimension needs from a `pnpm-lock.yaml` 9.x: each workspace's direct dependencies with their installed
// version, and which installed versions are deprecated. Pure, no imports.
//
// A line scanner by indentation, not a YAML parser: pnpm writes this file itself, always two spaces a level, one key a line and lists inline, so the three
// levels read here (importer → group → dependency, and package → `deprecated:`) need nothing more.

/** The lockfile cannot be read as 9.x. `message` is the bare version found, or a short cause. */
export class UnsupportedLock extends Error {}

/** The dependency groups that count, and whether each one is dev. Any other group (`packageManagerDependencies`, …) is not the project's. */
const GROUPS = new Map([
  ["dependencies", false],
  ["optionalDependencies", false],
  ["devDependencies", true],
]);

/** `<key>:` or `<key>: <value>`, the key bare or quoted. A bare key may hold a colon (`x@https://…`), so it ends at the first colon before a space or the end. */
const KEY_LINE = /^( *)('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^\s'"#].*?):(?: +(.*))?$/;

const REGISTRY_VERSION = /^\d+\.\d+\.\d+/;
const ALIAS = /^((?:@[^/@]+\/)?[^/@:]+)@(\d+\.\d+\.\d+.*)$/;

function unquote(scalar) {
  const text = scalar.trim();
  if (text.length > 1 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}

/** The scalar that starts as `value` on line `at` and may go on below, deeper than `indent`: any YAML style, as one line of text. */
function oneLine(lines, at, indent, value) {
  const parts = /^[|>][-+\d]*$/.test(value) ? [] : [value];
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    if (lines[i].search(/\S/) <= indent) break;
    parts.push(lines[i].trim());
  }
  return unquote(parts.join(" ")).replace(/\s+/g, " ").trim();
}

/** A lockfile `version:` value → `{ pkg, version }`: the peer suffix dropped, an alias split, and `version` null for what is not from a registry. */
function resolved(name, raw) {
  const value = raw.replace(/\(.*$/, "");
  if (REGISTRY_VERSION.test(value)) return { pkg: name, version: value };
  const alias = value.match(ALIAS);
  return alias ? { pkg: alias[1], version: alias[2] } : { pkg: name, version: null };
}

function parseDocument(lines) {
  const doc = { version: null, importers: [], deprecated: new Map(), hasGroup: false };
  /** The keys the current line is nested in, by level: `keys[0]` the section, `keys[1]` the importer or package, … */
  const keys = [];
  for (const [i, line] of lines.entries()) {
    const m = line.match(KEY_LINE);
    if (!m) continue;
    const indent = m[1].length;
    const level = indent / 2;
    const value = m[3] ?? "";
    keys.length = Math.min(keys.length, Math.ceil(level));
    if (keys.length !== level) continue; // deeper than its parent allows: the text of a block scalar
    keys.push(unquote(m[2]));
    const [section, entry, field, name, attr] = keys;
    if (level === 0 && section === "lockfileVersion") doc.version = unquote(value);
    if (section === "importers") {
      if (level === 1) doc.importers.push({ dir: entry, deps: [] });
      if (level >= 2 && GROUPS.has(field)) {
        doc.hasGroup = true;
        if (level === 4 && attr === "version") {
          doc.importers.at(-1).deps.push({ name, ...resolved(name, unquote(value)), dev: GROUPS.get(field) });
        }
      }
    }
    if (section === "packages" && level === 2 && field === "deprecated") doc.deprecated.set(entry, oneLine(lines, i, indent, value));
  }
  return doc;
}

/**
 * The text of a `pnpm-lock.yaml` → `{ version, importers: [{ dir, deps: [{ name, pkg, version, dev }] }], deprecated: Map<"<pkg>@<version>", message> }`.
 * The file may hold several YAML documents; one with no dependency group of the project (pnpm's own) is ignored whole. Throws `UnsupportedLock`.
 */
export function parsePnpmLock(text) {
  const docs = text
    .replace(/\r\n/g, "\n")
    .split(/^---.*$/m)
    .filter((part) => part.trim() !== "")
    .map((part) => parseDocument(part.split("\n")));
  const versions = docs.map((doc) => doc.version).filter((version) => version !== null);
  if (versions.length === 0) throw new UnsupportedLock("no lockfileVersion");
  const unsupported = versions.find((version) => !/^9(\.\d+)*$/.test(version));
  if (unsupported !== undefined) throw new UnsupportedLock(unsupported);

  const project = docs.filter((doc) => doc.hasGroup);
  return {
    version: versions.at(-1),
    importers: project.flatMap((doc) => doc.importers),
    deprecated: new Map(project.flatMap((doc) => [...doc.deprecated])),
  };
}
