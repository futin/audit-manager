import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';

import type { SourceState } from '../../../shared/coverage';
import { loadSkill, type Skill } from '../skill/skill';

/**
 * One stored file version read out of git for `/file/source`: the blob at the report's commit, never the working tree, and only when its bytes are the
 * ones the evidence was recorded from. Synchronous git, so the server runs it in the coverage worker. Nothing is written, kept or logged.
 */

/** Everything here comes from the registry, a report or the evidence database; none of it from the client. */
export type SourceRequest = {
  repoRoot: string;
  commit: string;
  /** Relative to `repoRoot`, the audited folder, which may lie below the repository's top. */
  relPath: string;
  /** The evidence database keeps no byte length, and an equal digest already means equal bytes; `length` is checked when a caller has one. */
  expected: { sha256: string; length?: number };
};
/** `busy`: git did not answer in time. */
export type SourceResult = { bytes: Buffer } | { state: SourceState | 'busy' };

export const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
/**
 * How long one source read may take from the moment it is handed to the worker pool: the wait for a worker and every git command together. The board's
 * `SOURCE_TIMEOUT_MS` (`client/src/lib/api.ts`) is longer than the database read and this, so the reader gets the typed answer.
 */
export const SOURCE_DEADLINE_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const cleanRelative = (path: string) => !path.includes('\0') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const isFolder = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

class TimedOut extends Error {}

// The one transport allowed is a name no repository config can know; an empty list would still allow a remote helper with an empty name.
const NO_PROTOCOL = randomBytes(16).toString('hex');

/** The output of one git command, or null when git answered with a failure. Only its exit status is read: its words are localized. */
function ask(git: Skill['git'], repoRoot: string, args: string[]): Buffer | null {
  try {
    return git.gitSafe(repoRoot, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_SOURCE_BYTES,
      // gitSafe's GIT_NO_LAZY_FETCH is the main guard against a promisor remote running its command. This is the second, for a git that lacks it.
      env: { ...process.env, GIT_ALLOW_PROTOCOL: NO_PROTOCOL }
    });
  } catch (err) {
    const { code, status } = err as { code?: string; status?: number | null };
    if (code === 'ETIMEDOUT') throw new TimedOut();
    if (typeof status === 'number') return null;
    // Without the error: it carries the command's output, which may be source.
    throw new Error(`git could not be run (${code ?? 'no status'})`);
  }
}

function blob(git: Skill['git'], { repoRoot, commit, relPath, expected }: SourceRequest): SourceResult {
  if (!isFolder(repoRoot) || ask(git, repoRoot, ['rev-parse', '--git-dir']) === null) return { state: 'not-mounted' };
  if (!COMMIT_ID.test(commit) || ask(git, repoRoot, ['cat-file', '-e', `${commit}^{commit}`]) === null) return { state: 'commit-missing' };
  if (!cleanRelative(relPath)) return { state: 'mismatch' };
  // `./` resolves against `repoRoot` rather than the repository's top.
  const object = `${commit}:./${relPath}`;
  if (ask(git, repoRoot, ['cat-file', '-t', object])?.toString().trim() !== 'blob') return { state: 'mismatch' };
  const size = ask(git, repoRoot, ['cat-file', '-s', object]);
  if (size === null) return { state: 'mismatch' };
  if (Number(size.toString()) > MAX_SOURCE_BYTES) return { state: 'too-large' };
  const bytes = ask(git, repoRoot, ['cat-file', 'blob', object]);
  if (bytes === null || (expected.length !== undefined && bytes.length !== expected.length)) return { state: 'mismatch' };
  if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256) return { state: 'mismatch' };
  return bytes.includes(0) || !isUtf8(bytes) ? { state: 'binary' } : { bytes };
}

export async function readSource(repoRoot: string, commit: string, relPath: string, expected: SourceRequest['expected']): Promise<SourceResult> {
  const { git } = await loadSkill();
  try {
    return blob(git, { repoRoot, commit, relPath, expected });
  } catch (err) {
    if (err instanceof TimedOut) return { state: 'busy' };
    throw err;
  }
}
