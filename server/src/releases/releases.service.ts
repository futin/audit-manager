import { Injectable } from '@nestjs/common';
import { createReleasesReader, findRepoRoot, type ReleasesResponse } from 'release-kit';

/**
 * `GET /api/releases`: this app's own release history, read from its own checkout's annotated `vX.Y.Z` tags, which the nightly release workflow cuts
 * (docs/workflows/ci.md, docs/superpowers/specs/2026-12-01-ci-release-design.md). The whole read — tag filters, ordering, `describe`, the memo keyed on
 * HEAD and the tag refs, the 10 s bound on every git call — is release-kit's `createReleasesReader`; this server only says which checkout to read.
 *
 * Failure never becomes an error status: a missing checkout or a failed read is the empty shape, which the client shows as no version chip.
 */

/**
 * The checkout whose tags are read: `AM_RELEASES_ROOT` when set (the test seam, read on every request), else this server's own checkout found from its own
 * files by release-kit's `findRepoRoot` — which keys on a `.git` entry, directory or file, so a server started in a linked worktree still finds it. Not the
 * private finder in `server/src/skill/skill.ts`, which keys on `pnpm-workspace.yaml` and throws. In the compose stack this is `/app`, the bind-mounted
 * checkout with its `.git`.
 */
export function releasesRoot(): string | null {
  return process.env.AM_RELEASES_ROOT || findRepoRoot(__dirname);
}

@Injectable()
export class ReleasesService {
  private readonly reader = createReleasesReader({ root: releasesRoot });

  read(): Promise<ReleasesResponse> {
    return this.reader.read();
  }
}
