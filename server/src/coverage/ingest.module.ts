import { Module } from '@nestjs/common';

import { IngestService } from './ingest';
import { SummaryMemo } from './memo';

/** The evidence ingester: starts with the server and scans `coverage/pending/` in the background (see IngestService). */
@Module({
  providers: [IngestService, SummaryMemo],
  exports: [IngestService, SummaryMemo]
})
export class IngestModule {}
