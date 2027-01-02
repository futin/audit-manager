import { InternalServerErrorException } from '@nestjs/common';

import { ERROR_CODES } from '../../../shared/errors';
import type { RowData } from './reader';

/**
 * The 500 for a question about a repo's records that they could not be read to answer. Never a 4xx: the client takes one as "what you asked for is gone" and
 * drops the run on screen, and asks again after a 5xx.
 */
export const recordsUnreadable = ({ file, cause }: NonNullable<RowData['failedRead']>): InternalServerErrorException =>
  new InternalServerErrorException({ message: `This repo's run records could not be read (${file}: ${cause}).`, code: ERROR_CODES.recordsUnreadable });

/** The row, unless its state is `unreadable`: its empty `runs` then says nothing about the repo, and must not be answered from. */
export function readable(row: RowData): RowData {
  // The failed read, not the first entry of the list: that one can be a record that was read and is not valid.
  if (row.state === 'unreadable') throw recordsUnreadable(row.failedRead!);
  return row;
}

/** The row, unless any of its records could not be read: for an answer that one missing record can turn wrong. A record that was read and is not valid passes. */
export function whole(row: RowData): RowData {
  if (row.failedRead) throw recordsUnreadable(row.failedRead);
  return row;
}
