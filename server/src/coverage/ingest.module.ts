import { Module } from '@nestjs/common';

import { RegistryModule } from '../registry/registry.module';
import { IngestService } from './ingest';
import { SummaryMemo } from './memo';

/** The evidence ingester: starts with the server and scans `coverage/pending/` in the background, and removes old evidence after a scan (see IngestService). */
@Module({
  imports: [RegistryModule],
  providers: [IngestService, SummaryMemo],
  exports: [IngestService, SummaryMemo]
})
export class IngestModule {}
