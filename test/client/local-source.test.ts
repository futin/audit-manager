import { createHash, randomUUID } from 'node:crypto';
import { cleanSegments, matchSource, MAX_SOURCE_BYTES, readFromFolder } from '../../client/src/views/Coverage/local-source';
import { MAX_SOURCE_BYTES as SERVER_LIMIT } from '../../server/src/coverage/source';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const file = (content: Uint8Array | string) => new File([content as BlobPart], `${randomUUID()}.ts`);
const match = (content: Uint8Array | string, sha256 = sha(content)) => matchSource(file(content), { sha256 });

describe('matchSource', () => {
  it('gives the text of bytes whose digest is the version’s', async () => {
    await expect(match('const a = 1;\r\nconst š = 2;\n')).resolves.toEqual({ text: 'const a = 1;\r\nconst š = 2;\n' });
  });

  it('digests the original bytes, byte order mark included, and leaves the mark out of the text', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]);
    await expect(match(bytes)).resolves.toEqual({ text: 'a\n' });
    await expect(match(bytes, sha('a\n'))).resolves.toEqual({ state: 'mismatch', sha256: sha(bytes) });
  });

  it('gives no text of other bytes, only their digest', async () => {
    await expect(match('mine\n', sha('theirs\n'))).resolves.toEqual({ state: 'mismatch', sha256: sha('mine\n') });
  });

  it('refuses a file over the server’s limit by its size, without reading it', async () => {
    expect(MAX_SOURCE_BYTES).toBe(SERVER_LIMIT);
    const arrayBuffer = jest.fn();
    const big = { size: MAX_SOURCE_BYTES + 1, arrayBuffer } as unknown as File;
    await expect(matchSource(big, { sha256: sha('') })).resolves.toEqual({ state: 'too-large' });
    expect(arrayBuffer).not.toHaveBeenCalled();
    const full = new Uint8Array(MAX_SOURCE_BYTES).fill(0x61);
    await expect(match(full)).resolves.toHaveProperty('text');
  });

  it.each([
    ['a NUL byte', new Uint8Array([0x61, 0x00, 0x62])],
    ['bytes that are not UTF-8', new Uint8Array([0x61, 0xff, 0xfe])]
  ])('refuses %s as binary', async (_, bytes) => {
    await expect(match(bytes)).resolves.toEqual({ state: 'binary' });
  });
});

/** A folder handle of which `entries` names the files by their path; every call is recorded. */
function folder(entries: Record<string, File>) {
  const calls: string[] = [];
  const missing = () => Object.assign(new Error('missing'), { name: 'NotFoundError' });
  const at = (prefix: string): FileSystemDirectoryHandle =>
    ({
      getDirectoryHandle: async (name: string, ...more: unknown[]) => {
        calls.push(`dir ${prefix}${name}`);
        expect(more).toEqual([]);
        if (!Object.keys(entries).some((p) => p.startsWith(`${prefix}${name}/`))) throw missing();
        return at(`${prefix}${name}/`);
      },
      getFileHandle: async (name: string, ...more: unknown[]) => {
        calls.push(`file ${prefix}${name}`);
        // No `create`: the folder is only ever read.
        expect(more).toEqual([]);
        const found = entries[`${prefix}${name}`];
        if (!found) throw missing();
        return { getFile: async () => found };
      }
    }) as unknown as FileSystemDirectoryHandle;
  return { dir: at(''), calls };
}

describe('the folder walk', () => {
  it('walks one segment at a time to the file', async () => {
    const wanted = file('x');
    const { dir, calls } = folder({ 'server/src/ledger.ts': wanted });
    await expect(readFromFolder(dir, 'server/src/ledger.ts')).resolves.toBe(wanted);
    expect(calls).toEqual(['dir server', 'dir server/src', 'file server/src/ledger.ts']);
  });

  it.each(['', '/etc/passwd', 'a//b', 'a/', './a', 'a/./b', '../a', 'a/../b', 'a/..', 'a\\b', 'a/b\\..\\c', 'a\0b', 'a/b\0'])(
    'refuses %j before touching the folder',
    async (path) => {
      expect(cleanSegments(path)).toBeNull();
      const { dir, calls } = folder({ a: file('x') });
      await expect(readFromFolder(dir, path)).rejects.toMatchObject({ name: 'NotFoundError' });
      expect(calls).toEqual([]);
    }
  );

  it('takes names that only start with dots', () => {
    expect(cleanSegments('.github/..a/b..')).toEqual(['.github', '..a', 'b..']);
  });
});
