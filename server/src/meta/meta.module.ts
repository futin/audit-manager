import { Module } from '@nestjs/common';

import { AgentsModule } from '../agents/agents.module';
import { RegistryModule } from '../registry/registry.module';
import { MetaController } from './meta.controller';

@Module({ imports: [AgentsModule, RegistryModule], controllers: [MetaController] })
export class MetaModule {}
