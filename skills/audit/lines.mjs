// lines.mjs — the one line counter the census, the ledger tools and checkpoint share. A leaf with no imports.

/** Line count that doesn't over-count a trailing newline. */
export function countLines(content) {
  if (content.length === 0) return 0;
  const matches = content.match(/\n/g);
  const newlines = matches ? matches.length : 0;
  return content.endsWith("\n") ? newlines : newlines + 1;
}
