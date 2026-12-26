// repo-json.mjs — how the skills read the text of an audited repo's own manifests. An editor may save such a file with a leading byte order mark; npm, pnpm
// and TypeScript drop it, and `JSON.parse` throws on it. A leaf with no imports: the census and /fe-arch's fe-metrics.mjs both load it.

/** `text` without a leading byte order mark. */
export const stripBom = (text) => text.replace(/^\uFEFF/, "");

/**
 * The value of a repo's JSON manifest, read as npm reads it: a leading byte order mark is dropped. Throws, as `JSON.parse` does, on text that is not JSON.
 * @param {string} text
 * @returns {unknown}
 */
export const parseManifest = (text) => JSON.parse(stripBom(text));
