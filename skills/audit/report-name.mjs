// The audit report file-name grammar, in one place — a leaf module (no imports at all) the board loads through the skill bridge.
//   canonical  <date>-audit.<ext>, <date>-audit-<n>.<ext>   what the skill writes (n 1 has no suffix)
//   legacy     <date>-<n>-audit.<ext>                       still read, never written by the skill
// <date> is YYYY-MM-DD and <ext> is md or json. A name with a number in both positions (<date>-N-audit-M) is neither, and is rejected.
// The canonical suffix is only ever one formatReportName writes — 2 or more, no leading zero: `-audit-1`, `-audit-0` or `-audit-02` would parse to the
// same report as another name (or to n 0), so merge-ledger would rewrite it to a different file.

const REPORT_NAME = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?-audit(?:-([2-9]|[1-9]\d+))?\.(md|json)$/;

/** A bare file name → `{ date, n, spelling, ext }`, n 1 when no number is written; null for anything else, a path with a directory included. */
export function parseReportName(name) {
  const m = typeof name === "string" ? REPORT_NAME.exec(name) : null;
  if (!m || (m[2] !== undefined && m[3] !== undefined)) return null;
  const legacy = m[2] !== undefined;
  return { date: m[1], n: Number(legacy ? m[2] : (m[3] ?? 1)), spelling: legacy ? "legacy" : "canonical", ext: m[4] };
}

/** The bare file name of report `n` of `date`: canonical by default (no suffix for n 1), or the legacy `<date>-<n>-audit` spelling. */
export function formatReportName({ date, n, ext, spelling = "canonical" }) {
  if (spelling === "legacy") return `${date}-${n}-audit.${ext}`;
  return `${date}-audit${n > 1 ? `-${n}` : ""}.${ext}`;
}
