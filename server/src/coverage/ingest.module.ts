import { Module } from '@nestjs/common';

import { IngestService } from './ingest';

/** The evidence ingester: starts with the server and scans `coverage/pending/` in the background (see IngestService). */
@Module({
  providers: [IngestService],
  exports: [IngestService]
})
export class IngestModule {}
