import { Module } from '@nestjs/common';

import { RegistryModule } from '../registry/registry.module';
import { RowsController } from './rows.controller';
import { RowsService } from './rows.service';

@Module({ imports: [RegistryModule], controllers: [RowsController], providers: [RowsService], exports: [RowsService] })
export class RowsModule {}
