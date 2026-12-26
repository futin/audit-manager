/** What a failed file-system call says went wrong: the error's code (`EACCES`), else its message. */
export const errorCode = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? (err instanceof Error ? err.message : String(err));

/**
 * Whether the error says nothing is at the path. Every other one (EACCES, EMFILE, an I/O error) says only that the path could not be read, and is reported as
 * that, never as missing (`test/server/fs-absent.test.ts`).
 */
export const isAbsent = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(errorCode(err));
