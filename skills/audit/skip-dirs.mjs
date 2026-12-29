// skip-dirs.mjs — which folders hold no hand-written source, by their name and by the place they stand in. Shared by the census and /fe-arch's
// fe-metrics.mjs. A leaf: it imports nothing (module-graph.test.mjs pins it).

/** Folders that never hold hand-written source, wherever they stand. */
export const NEVER_SOURCE_DIRS = new Set([".git", "node_modules", ".next", ".venv"]);

/** Ordinary words that name build output or vendored code only where a tool writes it: beside a package's manifest. */
export const OUTPUT_DIRS = new Set(["dist", "build", "coverage", "target", "vendor"]);

/** The manifests of the tools that write such a folder beside them. */
export const MANIFEST_NAMES = new Set([
  "package.json", "pyproject.toml", "setup.py", "go.mod", "Cargo.toml", "composer.json", "Gemfile", "pom.xml", "build.gradle", "build.gradle.kts",
]);

/**
 * The first folder of `relPath`, from the top down, that has one of `names` and stands directly beside a manifest, or null. The last segment is the file's
 * own name and never a folder; a path that ends in `/` therefore asks about the folder itself.
 * @param {string} relPath  relative to the scanned directory, POSIX separators
 * @param {(relPath: string) => boolean} isFile  whether a path, relative to the same directory, is a file
 * @param {Set<string>} [names]
 * @returns {string | null}
 */
export function skippedDir(relPath, isFile, names = OUTPUT_DIRS) {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    if (!names.has(segments[i])) continue;
    const beside = segments.slice(0, i).map((segment) => `${segment}/`).join("");
    for (const manifest of MANIFEST_NAMES) if (isFile(beside + manifest)) return beside + segments[i];
  }
  return null;
}
