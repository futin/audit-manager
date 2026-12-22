import { Injectable } from '@nestjs/common';

import type { CoverageSummary } from '../../../shared/coverage';
import type { Applied } from './ingest';
import type { Held } from './reader';

/** `held` lets a hit read the queue's state again without the database. */
export type Kept = { summary: CoverageSummary; held: Held };

export const MEMO_SIZE = 32;

/**
 * Default-filter single-run summaries, in memory only, by evidence id, least recently used dropped first. The ingester, the database's only writer,
 * evicts. `ticket` is taken before the read and `set` refuses it once something was applied since: that read may predate the change.
 */
@Injectable()
export class SummaryMemo {
  private readonly entries = new Map<string, { inputs: string; kept: Kept }>();
  private readonly versions = new Map<string, number>();
  private rounds = 0;

  ticket(e: string): string {
    return `${this.versions.get(e) ?? 0}:${this.rounds}`;
  }

  /** `inputs` is everything outside the database the summary came from; a different one is a miss. */
  get(e: string, inputs: string): Kept | null {
    const found = this.entries.get(e);
    if (found?.inputs !== inputs) return null;
    this.entries.delete(e);
    this.entries.set(e, found);
    return found.kept;
  }

  set(e: string, inputs: string, ticket: string, kept: Kept): void {
    if (ticket !== this.ticket(e)) return;
    this.entries.delete(e);
    this.entries.set(e, { inputs, kept });
    if (this.entries.size > MEMO_SIZE) this.entries.delete(this.entries.keys().next().value!);
  }

  /** A round link changes the loop counts of every run of its loop, so it empties the memo. */
  applied({ e, kind }: Applied): void {
    if (kind === 'round') {
      this.rounds += 1;
      this.entries.clear();
      return;
    }
    this.versions.set(e, (this.versions.get(e) ?? 0) + 1);
    this.entries.delete(e);
  }
}
