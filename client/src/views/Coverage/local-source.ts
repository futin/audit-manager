/**
 * A reader's own copy of a file version, read in the browser when the server has no code to give. The bytes stay here: nothing in this module sends,
 * stores or logs them, and no text comes out of it unless their digest is the version's.
 */

/** The limit of the server's `/file/source`. */
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

/** `mismatch` carries the picked bytes' digest, to be compared with the other versions' here in the browser. */
export type SourceResult = { text: string } | { state: 'too-large' | 'binary' } | { state: 'mismatch'; sha256: string };

export async function matchSource(file: File, expected: { sha256: string }): Promise<SourceResult> {
  if (file.size > MAX_SOURCE_BYTES) return { state: 'too-large' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  if (sha256 !== expected.sha256) return { state: 'mismatch', sha256 };
  if (bytes.includes(0)) return { state: 'binary' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { state: 'binary' };
  }
}

/** A repo-relative path's segments, or null when one could name something outside the folder it is walked from. */
export function cleanSegments(path: string): string[] | null {
  const segments = path.split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..' && !s.includes('\\') && !s.includes('\0')) ? segments : null;
}

/** The one file at `path` under `dir`. No handle outlives the call. */
export async function readFromFolder(dir: FileSystemDirectoryHandle, path: string): Promise<File> {
  const segments = cleanSegments(path);
  if (!segments) throw new DOMException('Not a path inside the folder.', 'NotFoundError');
  const name = segments.pop()!;
  let at = dir;
  for (const segment of segments) at = await at.getDirectoryHandle(segment);
  return (await at.getFileHandle(name)).getFile();
}
