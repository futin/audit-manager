import { Module } from '@nestjs/common';

import { AGGREGATOR, inProcess } from '../coverage/aggregator';
import { CoverageService } from '../coverage/coverage.service';
import { ReadGate } from '../coverage/gate';
import { IngestModule } from '../coverage/ingest.module';
import { RegistryModule } from '../registry/registry.module';
import { RowsController } from './rows.controller';
import { RowsService } from './rows.service';

@Module({
  imports: [RegistryModule, IngestModule],
  controllers: [RowsController],
  providers: [RowsService, CoverageService, ReadGate, { provide: AGGREGATOR, useValue: inProcess }],
  exports: [RowsService]
})
export class RowsModule {}
