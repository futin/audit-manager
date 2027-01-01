// template-section.mjs — the one reader of a `## ` section of references/dimensions.md. The dispatch sends the text to an auditor and the ledger hashes it, so
// both must cut it the same way. Imports nothing (module-graph.test.mjs pins it).

/**
 * The text of the `## <name>` section of `md`, heading included, up to the next `## ` line, with CRLF turned into LF and trailing blank lines kept; "" when
 * there is none. `templateHash` hashes this text as it is: for an LF document any other result makes every ledger entry of every audited repo stop counting.
 */
export function templateSection(md, name) {
  const lines = md.replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === `## ${name}`);
  if (start === -1) return "";
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  return lines.slice(start, end).join("\n");
}
