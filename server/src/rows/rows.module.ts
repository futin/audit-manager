import { Module } from '@nestjs/common';

import { AGGREGATOR } from '../coverage/aggregator';
import { CoverageService } from '../coverage/coverage.service';
import { ReadGate } from '../coverage/gate';
import { IngestModule } from '../coverage/ingest.module';
import { createAggregator } from '../coverage/pool';
import { RegistryModule } from '../registry/registry.module';
import { RowsController } from './rows.controller';
import { RowsService } from './rows.service';

@Module({
  imports: [RegistryModule, IngestModule],
  controllers: [RowsController],
  providers: [RowsService, CoverageService, ReadGate, { provide: AGGREGATOR, useFactory: () => createAggregator() }],
  exports: [RowsService]
})
export class RowsModule {}
