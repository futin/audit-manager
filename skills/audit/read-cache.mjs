// The one stat-keyed read cache, for a process that reads the same files again and again: launch records and loops (`launch-record.mjs`) and the board's run
// records (`server/src/records/reader.ts`, through the Skill bridge). Zero-dependency on purpose.

/**
 * What tells two versions of a file apart. Every writer renames a temp file into place, so `ino` catches one of the same size and mtime; `ctimeMs` catches
 * a file whose permissions were fixed.
 */
const identityOf = ({ ino, size, mtimeMs, ctimeMs }) => ({ ino, size, mtimeMs, ctimeMs });
const sameFile = (a, b) => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/**
 * `read(file)`, or the result `map` holds for it while the file is still the one that was read. `st` is the caller's own stat, taken before this call: a write
 * between the two leaves an older identity in the map, and the next call reads again. A result marked `transient: true` (the file could not be read: EACCES,
 * EMFILE, an I/O error) is returned and never kept: it says nothing about the bytes and may pass by itself, with the file unchanged on disk. What the content
 * says, good or bad, is kept.
 */
export function cachedRead(map, file, st, read) {
  const held = map.get(file);
  if (held && sameFile(held.identity, st)) return held.result;
  const result = read(file);
  if (result.transient !== true) map.set(file, { identity: identityOf(st), result });
  return result;
}
