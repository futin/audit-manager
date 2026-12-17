import { Module } from '@nestjs/common';

import { AgentsModule } from '../agents/agents.module';
import { RegistryModule } from '../registry/registry.module';
import { SettingsModule } from '../settings/settings.module';
import { LaunchesController } from './launches.controller';
import { LaunchesService } from './launches.service';

@Module({ imports: [AgentsModule, RegistryModule, SettingsModule], controllers: [LaunchesController], providers: [LaunchesService] })
export class LaunchesModule {}
