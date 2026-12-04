import { Module } from '@nestjs/common';

import { AgentsModule } from '../agents/agents.module';
import { RegistryModule } from '../registry/registry.module';
import { RowsModule } from '../rows/rows.module';
import { LaunchesController } from './launches.controller';
import { LaunchesService } from './launches.service';

@Module({ imports: [AgentsModule, RegistryModule, RowsModule], controllers: [LaunchesController], providers: [LaunchesService] })
export class LaunchesModule {}
